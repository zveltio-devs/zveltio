/**
 * `?expand=`: the records a record is linked to, in the same answer
 * (ADR 0099). A name is a relation field, or a collection that points here;
 * `customer.region` expands the expanded record once more.
 *
 * It is a request to read another collection, and every one is read through its
 * own gate, at both levels: `checkAccess`, row policies, extension alters,
 * entity access and column permissions. What the caller may not read is absent.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { readableColumns, readSource } from '../../db/dynamic.js';
import { problem } from '../problem.js';
import { TOO_COSTLY, underCeiling } from '../statement-ceiling.js';
import { getColumnAccess, type ColumnAccess } from '../tenancy/index.js';
import { checkAccess } from './auth.js';
import { DDLManager } from './ddl-manager.js';
import type { AnyLink } from './m2a.js';
import { attachLinks, m2mFields } from './m2m-read.js';
import { type ReadScope, readScope } from './read-scope.js';
import { normalizeFields, serializeRecord } from './shape.js';
import type { CollectionDef, DynamicRow, ExpandTarget, RequestUser } from './types.js';
import { selectReadable } from './write-pipeline.js';

type AuthType = 'session' | 'api_key' | 'anonymous';

/** Who asks. A null user is an internal caller: no gate but the role's columns. */
interface Reader {
  role: string;
  user: RequestUser | null;
  authType: AuthType;
}

const MAX_LEVELS = 2;
/** Records pointing at one record that come along; `<name>_more` says when there are others. */
export const EXPAND_BACK_LIMIT = 100;
/** Records one answer brings backwards and at the second level. */
export const EXPAND_MAX_RECORDS = 5000;

/**
 * Kysely's typed builder cannot name a table resolved at runtime, and the
 * expand target is one. This is the narrow slice used below — enough to build
 * the query and hand it to the read gate, and no wider.
 */
interface RuntimeQuery {
  where(lhs: string, op: string, rhs: unknown): RuntimeQuery;
  modifyEnd(modifier: unknown): RuntimeQuery;
  execute(): Promise<DynamicRow[]>;
}
interface RuntimeDb {
  selectFrom(table: string): { selectAll(): RuntimeQuery; select(cols: string[]): RuntimeQuery };
}

/** `a,b.c,b.d` as `a: []`, `b: [c, d]`. */
function byFirstName(param: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const path of param.split(',').map((s) => s.trim())) {
    if (!path) continue;
    const [first, ...rest] = path.split('.');
    if (rest.length >= MAX_LEVELS) {
      throw problem('expand_too_deep', 400, `'${path}': expand goes ${MAX_LEVELS} levels deep`);
    }
    const inner = out.get(first!) ?? [];
    if (rest.length > 0) inner.push(rest.join('.'));
    out.set(first!, inner);
  }
  return out;
}

/**
 * The plan of `?expand=` on a collection. A name that is no relation is passed
 * over, as is a collection the caller may not read: the two answer alike.
 */
export async function resolveExpand(
  db: Database,
  collectionDef: CollectionDef | null | undefined,
  expandParam: string | undefined,
  user: RequestUser | null = null,
  authType: AuthType = 'session',
): Promise<ExpandTarget[]> {
  const fields = normalizeFields(collectionDef);
  if (!expandParam || fields.length === 0) return [];
  const want = byFirstName(expandParam);
  if (want.size === 0) return [];
  const source = collectionDef?.name ?? '';
  const table = (name: string) => DDLManager.getTableName(name);

  const out: ExpandTarget[] = [];
  const wanted = fields.filter((f) => want.has(f.name));
  // An m2m field: its target comes from the relation, and only an engine
  // junction is served (ADR 0079 d1/d2).
  for (const m of await m2mFields(db, source, wanted)) {
    out.push({
      field: m.field,
      targetCollection: m.targetCollection,
      targetTable: table(m.targetCollection),
      m2m: true,
    });
  }
  if (wanted.some((f) => f.type === 'o2m')) {
    const relations = await db
      .selectFrom('zvd_relations')
      .select(['source_field', 'target_collection', 'target_field'])
      .where('type', '=', 'o2m')
      .where('source_collection', '=', source)
      .where('source_field', 'in', [...want.keys()])
      .execute();
    for (const r of relations) {
      out.push({
        field: r.source_field,
        targetCollection: r.target_collection,
        targetTable: table(r.target_collection),
        back: { key: r.target_field || `${source}_id`, source, declared: true },
      });
    }
  }
  for (const f of wanted) {
    if (f.type === 'm2a') {
      out.push({ field: f.name, targetCollection: '', targetTable: '', m2a: true });
      continue;
    }
    if ((f.type !== 'm2o' && f.type !== 'reference') || !f.options?.related_collection) continue;
    out.push({
      field: f.name,
      targetCollection: f.options.related_collection,
      targetTable: table(f.options.related_collection),
    });
  }
  const own = new Set(fields.map((f) => f.name));
  for (const name of want.keys()) {
    if (own.has(name)) continue;
    const key = await keyPointingHere(db, source, name, user, authType);
    if (!key) continue;
    out.push({
      field: name,
      targetCollection: name,
      targetTable: table(name),
      back: { key, source, declared: false },
    });
  }

  for (const target of out) {
    const inner = want.get(target.field) ?? [];
    if (inner.length === 0) continue;
    if (target.m2a) {
      throw problem(
        'expand_too_deep',
        400,
        `'${target.field}.${inner[0]}': '${target.field}' holds records of several collections; use ${target.field}`,
      );
    }
    const def = (await DDLManager.getCollection(
      db,
      target.targetCollection,
    )) as CollectionDef | null;
    target.nested = await resolveExpand(db, def, inner.join(','), user, authType);
  }
  return out;
}

/** The one field of `collection` that points at `source`, as far as the caller may read. */
async function keyPointingHere(
  db: Database,
  source: string,
  collection: string,
  user: RequestUser | null,
  authType: AuthType,
): Promise<string | null> {
  // From the list: `getCollection` remembers each name asked, and this one is the caller's.
  const all = (await DDLManager.getCollections(db)) as CollectionDef[];
  const def = all.find((c) => c.name === collection);
  if (!def || def.source_type === 'virtual') return null;
  let keys = normalizeFields(def)
    .filter(
      (f) =>
        (f.type === 'm2o' || f.type === 'reference') && f.options?.related_collection === source,
    )
    .map((f) => f.name);
  if (keys.length === 0) return null;
  if (user) {
    if (!(await checkAccess(db, user, collection, 'read'))) return null;
    const scope = await readScope(db, collection, user, authType);
    keys = keys.filter((k) => scope.readable(k));
  }
  if (keys.length > 1) {
    throw problem(
      'expand_ambiguous',
      400,
      `'${collection}' points at '${source}' through ${keys.join(' and ')}: add an o2m field for the one you mean, and expand that`,
    );
  }
  return keys[0] ?? null;
}

/**
 * Sets `<field>_expanded` on each record, one read per relation and level.
 *
 * `user` null (an internal caller with no request identity) skips the gates,
 * which is why the caller has to decide it.
 */
export async function applyExpand(
  db: Database,
  records: DynamicRow[],
  expandPlan: ExpandTarget[],
  role = 'public',
  user: RequestUser | null = null,
  authType: AuthType = 'session',
): Promise<void> {
  if (expandPlan.length === 0 || records.length === 0) return;
  const reader: Reader = { role, user, authType };
  const budget = { left: EXPAND_MAX_RECORDS };
  const run = () => expandLevel(db, records, expandPlan, reader, budget, 1);
  // One level forwards reads by id what the page names. The rest is as dear as
  // what others wrote, so it runs under the ceiling.
  if (!expandPlan.some((e) => e.back || e.nested?.length)) return run();
  if ((await underCeiling(db, run)) === TOO_COSTLY) {
    throw problem('expand_too_costly', 422, 'expand took too long: ask for fewer records');
  }
}

/** Takes `n` records off what one answer may still bring. */
function spend(budget: { left: number }, n: number): void {
  budget.left -= n;
  if (budget.left < 0) {
    throw problem(
      'expand_too_large',
      422,
      `expand would bring more than ${EXPAND_MAX_RECORDS} records: lower limit, or list them on their own`,
    );
  }
}

async function expandLevel(
  db: Database,
  records: DynamicRow[],
  plan: ExpandTarget[],
  reader: Reader,
  budget: { left: number },
  level: number,
): Promise<void> {
  for (const exp of plan) {
    if (exp.m2a) {
      await expandAnyLinks(db, records, exp.field, reader, level > 1 ? budget : null);
      continue;
    }
    const back = exp.back ? await recordsPointingAt(db, records, exp, reader) : null;
    if (exp.back && !back) continue;
    const ids = back
      ? [...back.values()].flatMap((l) => l.slice(0, EXPAND_BACK_LIMIT))
      : [
          ...new Set(
            records.flatMap((r) => {
              const v = r[exp.field];
              return exp.m2m ? (Array.isArray(v) ? v : []) : [v];
            }),
          ),
        ].filter((v): v is string => typeof v === 'string');
    if (back || level > 1) spend(budget, ids.length);
    const many = exp.m2m || back;
    if (ids.length === 0 && !many) continue;
    const found = ids.length > 0 ? await readTargets(db, exp, ids, reader) : null;
    if (!found && !many) continue;
    const byId = found?.byId ?? new Map<string, DynamicRow>();
    if (found && exp.nested?.length) {
      const rows = [...byId.values()];
      const links = new Set(exp.nested.filter((n) => n.m2m).map((n) => n.field));
      if (links.size > 0) {
        const fields = normalizeFields(found.def).filter((f) => links.has(f.name));
        await attachLinks(db, rows, { ...found.def, fields }, found.columns);
      }
      await expandLevel(db, rows, exp.nested, reader, budget, level + 1);
    }
    const rowsOf = (list: unknown[]) =>
      list.flatMap((id) => {
        const row = typeof id === 'string' ? byId.get(id) : undefined;
        return row ? [row] : [];
      });
    for (const rec of records) {
      const v = rec[exp.field];
      if (back) {
        const list = back.get(String(rec.id)) ?? [];
        rec[`${exp.field}_expanded`] = rowsOf(list.slice(0, EXPAND_BACK_LIMIT));
        if (list.length > EXPAND_BACK_LIMIT) rec[`${exp.field}_more`] = true;
      } else if (exp.m2m) {
        // Only where the field was served (a hidden column has no ids). Link
        // order; a target the caller cannot read is left out, its id stays.
        if (Array.isArray(v)) rec[`${exp.field}_expanded`] = rowsOf(v);
      } else if (typeof v === 'string' && byId.has(v)) {
        rec[`${exp.field}_expanded`] = byId.get(v) ?? null;
      }
    }
  }
}

/**
 * For each record, the ids of those that point at it and that the caller may
 * read, newest first, one past the limit. Null: the caller may not follow the
 * relation, for want of read on the collection, on its key, or on the o2m field.
 */
async function recordsPointingAt(
  db: Database,
  records: DynamicRow[],
  exp: ExpandTarget,
  { user, authType }: Reader,
): Promise<Map<string, string[]> | null> {
  const { key, source, declared } = exp.back!;
  const def = (await DDLManager.getCollection(db, exp.targetCollection)) as CollectionDef | null;
  if (!def || def.source_type === 'virtual') return null;
  const parents = records.map((r) => r.id).filter((v): v is string => typeof v === 'string');
  if (parents.length === 0) return null;

  let query = (await selectReadable(db, exp.targetTable))
    .clearSelect()
    .select('id')
    .where(key, '=', sql`zv_parent.id`)
    .limit(EXPAND_BACK_LIMIT + 1);
  let dated = true;
  let scope: ReadScope | null = null;
  if (user) {
    if (!(await checkAccess(db, user, exp.targetCollection, 'read'))) return null;
    if (declared && !(await readScope(db, source, user, authType)).readable(exp.field)) return null;
    scope = await readScope(db, exp.targetCollection, user, authType);
    if (!scope.readable(key)) return null;
    dated = scope.readable('created_at');
    query = scope.query(query);
  }
  if (dated) query = query.orderBy('created_at', 'desc');
  query = query.orderBy('id', 'desc');

  const page = async (of: string[], offset: number) => {
    const res = await sql<{ parent: string; ids: string[] }>`
      SELECT zv_parent.id::text AS parent, ARRAY(${query.offset(offset)})::text[] AS ids
        FROM (SELECT DISTINCT unnest(ARRAY[${sql.join(of)}]::uuid[]) AS id) zv_parent
    `.execute(db);
    return new Map(res.rows.map((r) => [r.parent, r.ids]));
  };
  if (!scope?.entityChecks) return page(parents, 0);

  // An extension judges these rows one by one, in code: read on past the ones it
  // hides, so they neither take a place among the 100 nor count as others.
  const kept = new Map<string, Set<string>>(parents.map((p) => [p, new Set()]));
  const judged = { left: EXPAND_MAX_RECORDS };
  let open = parents;
  for (let offset = 0; open.length > 0; offset += EXPAND_BACK_LIMIT + 1) {
    const found = await page(open, offset);
    const ids = [...found.values()].flat();
    if (ids.length === 0) break;
    spend(judged, ids.length);
    const rows = await selectReadable(db, exp.targetTable);
    const seen = new Set(
      (await scope.keep((await rows.where('id', 'in', ids).execute()) as DynamicRow[])).map((r) =>
        String(r.id),
      ),
    );
    for (const [parent, list] of found) {
      for (const id of list) if (seen.has(id)) kept.get(parent)!.add(id);
    }
    open = open.filter(
      (p) =>
        (found.get(p)?.length ?? 0) > EXPAND_BACK_LIMIT && kept.get(p)!.size <= EXPAND_BACK_LIMIT,
    );
  }
  return new Map([...kept].map(([parent, ids]) => [parent, [...ids]]));
}

/**
 * An m2a field's links with their records (ADR 0090): `<field>_expanded`, each
 * `{collection, id, record}`, in the order of the links. One read per linked
 * collection, each through that collection's own gate; a link to a record the
 * caller may not read, or that is gone, is left out, and stays in the field.
 */
async function expandAnyLinks(
  db: Database,
  records: DynamicRow[],
  field: string,
  reader: Reader,
  budget: { left: number } | null,
): Promise<void> {
  const linksOf = (r: DynamicRow) =>
    Array.isArray(r[field]) ? (r[field] as unknown as AnyLink[]) : [];
  const byCollection = new Map<string, Set<string>>();
  for (const l of records.flatMap(linksOf)) {
    byCollection.set(l.collection, (byCollection.get(l.collection) ?? new Set()).add(l.id));
  }
  const found = new Map<string, Map<string, DynamicRow>>();
  for (const [collection, ids] of byCollection) {
    const def = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
    if (!def || def.source_type === 'virtual') continue;
    const target = {
      field,
      targetCollection: collection,
      targetTable: DDLManager.getTableName(collection),
    };
    if (budget) spend(budget, ids.size);
    const read = await readTargets(db, target, [...ids], reader);
    if (read) found.set(collection, read.byId);
  }
  for (const r of records) {
    if (!(field in r)) continue;
    r[`${field}_expanded`] = linksOf(r).flatMap(({ collection, id }) => {
      const record = found.get(collection)?.get(id);
      return record ? [{ collection, id, record }] : [];
    });
  }
}

/** The target's rows by id as the caller may read them (`null`: no read on the target). */
async function readTargets(
  db: Database,
  exp: ExpandTarget,
  ids: string[],
  { role, user, authType }: Reader,
): Promise<{ byId: Map<string, DynamicRow>; def: CollectionDef; columns: ColumnAccess } | null> {
  // Read on the TARGET collection, the same check the caller would face if
  // they asked for it directly. Silently skipping (rather than failing the
  // whole request) keeps `?expand=` usable across a mixed set of relations:
  // the caller gets what they may see and no hint of what they may not.
  // `checkAccess`, not `checkPermission`: a key's read is its scopes AND its
  // issuer's (`apikey:<uuid>` is no Casbin subject), so asking Casbin refused
  // every key's expansion, scoped or not.
  if (user && !(await checkAccess(db, user, exp.targetCollection, 'read').catch(() => false))) {
    return null;
  }

  // The target's read gate: row policies, extension alters, entity access and
  // column permissions, as a direct read of the target applies them. Expand
  // once applied row policies and columns only, so a row an extension's alter
  // or ownership rule hides came back nested in its referrer. Not caught: a
  // failed lookup read as "nothing to filter" expanded every hidden row.
  let rows: DynamicRow[];
  let columns: ColumnAccess;
  // Through the target's masking view (L37 layer 3); a sealed target without
  // one (layer 2) refuses `SELECT *`.
  const source = await readSource(db, exp.targetTable);
  const readable = source.view ? null : await readableColumns(db, exp.targetTable);
  if (user) {
    const scope = await readScope(db, exp.targetCollection, user, authType);
    const from = (db as unknown as RuntimeDb).selectFrom(source.from);
    const base = (readable ? from.select(readable) : from.selectAll())
      .where('id', 'in', ids)
      .modifyEnd(source.version);
    rows = await scope.keep(await scope.query(base).execute());
    columns = scope.columns;
  } else {
    // An internal caller with no request identity: columns by role only.
    rows = (
      await sql<DynamicRow>`
          SELECT ${readable ? sql.join(readable.map((c) => sql.id(c))) : sql`*`} FROM ${sql.table(source.view ?? exp.targetTable)}
          WHERE id = ANY(${ids}) ${source.version}
        `.execute(db)
    ).rows;
    columns = await getColumnAccess(db, exp.targetCollection, role);
  }

  const targetDef = (await DDLManager.getCollection(db, exp.targetCollection)) as CollectionDef;
  const byId = new Map<string, DynamicRow>();
  for (const r of rows) {
    const visible = await serializeRecord(r, targetDef, columns);
    // Add a default `_label`, in the order of the SDK's `recordLabel` as far as names go,
    // derived only from VISIBLE fields so a hidden column can't leak via _label.
    const idVal = visible.id;
    const person = [visible.first_name, visible.last_name]
      .filter((v) => typeof v === 'string' && v)
      .join(' ');
    const label =
      visible.name ??
      visible.full_name ??
      visible.display_name ??
      (person || undefined) ??
      visible.title ??
      visible.label ??
      visible.email ??
      (typeof idVal === 'string' ? idVal.slice(0, 8) : undefined) ??
      '—';
    byId.set(r.id as string, { ...visible, _label: label });
  }
  return { byId, def: targetDef, columns };
}
