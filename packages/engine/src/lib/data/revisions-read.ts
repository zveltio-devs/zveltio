/**
 * Which revisions one caller may read, and what of them.
 *
 * A revision is a copy of a record, so it answers to the record's read gate —
 * the same rule as the record's comments, with no tenant-admin exception:
 * collection `read`, the row through `readScope` (row rules, extension alters,
 * entity access), and the copy shaped by the caller's column permissions.
 *
 * The rule, per collection:
 *   - nothing narrows what the caller reads (no row rule applies to them, no
 *     alter restricts them): every revision of the collection, the history of
 *     deleted records included — there is no row they could not have read;
 *   - otherwise: only revisions of a record they can read NOW. A delete
 *     revision, or any revision of a record since deleted, has no live row to
 *     judge, so it is not theirs.
 *   - a virtual collection's record is judged at its source, one at a time: what
 *     narrows its reader then shows the history of a named record only.
 *
 * Both `/api/revisions` and `/api/admin/revisions` read through here. The list
 * used to show `r.*` for every row of a readable collection (`?record_id=` of a
 * hidden row gave its data back), judged a delete by the collection alone,
 * never applied column permissions, and found collections by `SELECT DISTINCT`
 * over the whole table — which also surfaced dropped collections through an
 * orphan grant. Collections now come from the registry.
 *
 * Session callers only: both routes refuse API keys.
 */

import { type RawBuilder, sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { checkPermission, entityAccessRegistry } from '../tenancy/index.js';
import { DDLManager, SYSTEM_COLUMNS } from './ddl-manager.js';
import { collectionScopeId, readScope, type ReadScope } from './read-scope.js';
import {
  dynamicDb,
  engineRead,
  getVirtualConfig,
  isUuid,
  selectReadable,
} from './write-pipeline.js';
import { attachLinks } from './m2m-read.js';
import { normalizeFields, serializeSnapshot, withBytesAsBase64 } from './shape.js';
import type { CollectionDef } from './types.js';
import { virtualGetOne } from '../virtual-collection-adapter.js';

/** Records a field named in a revision that are deleted since. */
export interface SkippedLink {
  field: string;
  ids: string[];
}

export interface RevisionQuery {
  id?: string;
  collection?: string;
  record_id?: string;
  user_id?: string;
  action?: string;
  limit: number;
  offset: number;
  /** Also count every visible revision matching the filter. */
  total?: boolean;
}

export interface RevisionRow {
  id: string;
  collection: string;
  record_id: string;
  action: string;
  data: Record<string, unknown>;
  delta: Record<string, unknown> | null;
  [column: string]: unknown;
}

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/**
 * A revision written since `collection` was created. Revisions outlive a drop,
 * so a collection dropped and created again under its name served its
 * predecessor's records to whoever may read the new one (`?as_of=`); a dropped
 * collection has no row here, and none of its revisions pass.
 */
export function sinceCreated(createdAt: string, collection: string): RawBuilder<boolean> {
  return sql<boolean>`${sql.ref(createdAt)} >= (SELECT zc.created_at FROM zvd_collections zc WHERE zc.name = ${collection})`;
}

function asObject(v: unknown): Record<string, unknown> {
  let value = v;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : {};
}

/**
 * The row a revision's copies are sealed to (ADR 0059): the `id` and
 * `tenant_id` of its full copy (`data`), or null when it names either not.
 * The one answer for the reader below and for `rotate-keys`, so a value is
 * never resealed to a row its reader would not open it under.
 */
export function revisionRowOf(data: unknown): { id: string; tenant_id: string } | null {
  const whole = asObject(data);
  if (whole.id == null || whole.tenant_id == null) return null;
  return { id: String(whole.id), tenant_id: String(whole.tenant_id) };
}

/**
 * A stored copy as this caller reads the record: serialized as `GET
 * /api/data/:collection/:id` serializes the live row — their column
 * permissions, a `password` field left out, an encrypted one decrypted, the
 * FTS columns stripped. Shaped by column permissions alone, the list served the
 * argon2 hash and the `enc:v1:` ciphertext; decrypted, a revert restores the
 * encrypted value (the PATCH re-encrypts it).
 */
export async function shapeRevisionData(
  db: Database,
  scope: ReadScope,
  collection: string,
  v: unknown,
  row?: unknown,
): Promise<Record<string, unknown>> {
  const copy = asObject(v);
  // A delta names no row, and an `enc:v2:` value opens only with the row it is
  // sealed to (ADR 0059): it borrows the `id` and `tenant_id` of the revision's
  // full copy, and gives them back after.
  const who = row === undefined ? null : revisionRowOf(row);
  const borrowed = who ? (['id', 'tenant_id'] as const).filter((k) => copy[k] == null) : [];
  for (const k of borrowed) copy[k] = who![k];
  const shaped = await serializeSnapshot(
    copy,
    await DDLManager.getCollection(db, collection),
    scope.columns,
  );
  for (const k of borrowed) delete shaped[k];
  return shaped;
}

const isVirtual = async (db: Database, collection: string): Promise<boolean> =>
  ((await DDLManager.getCollection(db, collection)) as CollectionDef | null)?.source_type ===
  'virtual';

/** A virtual collection's record as its source holds it now; null when it has none or fails. */
async function sourceRecord(
  db: Database,
  collection: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  try {
    const config = await getVirtualConfig(db, collection);
    return config && (await virtualGetOne(config, id));
  } catch {
    return null;
  }
}

export async function readableRevisions(
  db: Database,
  effectiveDb: Database,
  user: { id: string },
  q: RevisionQuery,
): Promise<{ rows: RevisionRow[]; total: number; scopes: Map<string, ReadScope> }> {
  const scopes = new Map<string, ReadScope>();
  const none = { rows: [], total: 0, scopes };
  if (q.id !== undefined && !isUuid(q.id)) return none;

  // ponytail: one readScope per collection the caller may read when no
  // `?collection=` is given — bounded by the registry, not by zv_revisions.
  const names = q.collection
    ? [q.collection]
    : (await DDLManager.getCollections(db)).map((c: { name: string }) => c.name);
  for (const name of names) {
    if (q.collection && !(await DDLManager.getCollection(db, name))) continue;
    if (!(await checkPermission(user.id, name, 'read'))) continue;
    scopes.set(name, await readScope(db, name, user, 'session'));
  }
  if (scopes.size === 0) return none;

  // Each collection's read set, as its live read asks it (ADR 0075 decision 2):
  // the `tenant_id =` equality only where it is one unit, else the policy
  // decides. Hoisted when every collection names the same unit, as before.
  const units = new Map<string, string | null>();
  for (const name of scopes.keys()) units.set(name, await collectionScopeId(effectiveDb, name));
  const distinct = new Set(units.values());
  const shared = distinct.size === 1 ? [...distinct][0] : null;

  /** The record the query names, by its own id or by one of its revisions. */
  const namedRecord = async (name: string): Promise<string | undefined> => {
    if (q.record_id || !q.id) return q.record_id;
    const r = await sql<{ record_id: string }>`
      SELECT record_id FROM zvv__revisions WHERE id = ${q.id}::uuid AND collection = ${name}
    `.execute(effectiveDb);
    return r.rows[0]?.record_id;
  };
  const visible: RawBuilder<unknown>[] = [];
  for (const [name, scope] of scopes) {
    const unit = shared ? null : units.get(name);
    const own = sql`r.collection = ${name} AND ${unit ? sql`r.tenant_id = ${unit}::uuid AND ` : sql``}${sinceCreated('r.created_at', name)}`;
    const narrowed = scope.rls.length > 0 || scope.altersRestrict;
    if (await isVirtual(db, name)) {
      if (!narrowed && !entityAccessRegistry.hasChecksFor(scope.table)) {
        visible.push(sql`(${own})`);
        continue;
      }
      const id = await namedRecord(name);
      const live = id === undefined ? null : await sourceRecord(effectiveDb, name, id);
      if (live && (await scope.admits(live))) visible.push(sql`(${own} AND r.record_id = ${id})`);
      continue;
    }
    if (!narrowed) {
      visible.push(sql`(${own})`);
      continue;
    }
    // The live row, through the caller's row rules and alters. `record_id` is
    // text; the guarded cast keeps the probe on the primary key.
    const live = scope.query(
      dynamicDb(effectiveDb)
        .selectFrom(scope.table)
        .select(sql`1`.as('one'))
        .where(
          sql.ref(`${scope.table}.id`),
          '=',
          sql`CASE WHEN r.record_id ~* ${UUID_PATTERN} THEN r.record_id::uuid END`,
        ),
    );
    visible.push(sql`(${own} AND EXISTS ${live})`);
  }
  if (visible.length === 0) return none;

  const where = sql`${shared ? sql`r.tenant_id = ${shared}::uuid AND ` : sql``}(${sql.join(visible, sql` OR `)})
    ${q.id ? sql`AND r.id = ${q.id}::uuid` : sql``}
    ${q.record_id ? sql`AND r.record_id = ${q.record_id}` : sql``}
    ${q.user_id ? sql`AND r.user_id = ${q.user_id}` : sql``}
    ${q.action ? sql`AND r.action = ${q.action}` : sql``}`;

  // Through `zvv__revisions` (migration 077): the request role holds no SELECT
  // on `data`/`delta`, and the view drops what a rule hides from the actor.
  const found = await sql<RevisionRow>`
    SELECT r.*, u.name AS user_name, u.email AS user_email
      FROM zvv__revisions r
      LEFT JOIN "user" u ON u.id = r.user_id
     WHERE ${where}
     ORDER BY r.created_at DESC
     LIMIT ${q.limit} OFFSET ${q.offset}`.execute(effectiveDb);

  const rows: RevisionRow[] = [];
  for (const row of found.rows) {
    const scope = scopes.get(row.collection)!;
    // Entity access is a callback, not SQL: asked per row on this page.
    // ponytail: one lookup per row, and `total` does not subtract the refusals;
    // batch per collection if an entity check ever sits on a hot audit list.
    if (entityAccessRegistry.hasChecksFor(scope.table) && !(await isVirtual(db, row.collection))) {
      const live = isUuid(row.record_id)
        ? await scope
            .query((await selectReadable(effectiveDb, scope.table)).where('id', '=', row.record_id))
            .executeTakeFirst()
        : undefined;
      if ((await scope.keep([live ?? asObject(row.data)])).length === 0) continue;
    }
    rows.push({
      ...row,
      data: await shapeRevisionData(db, scope, row.collection, row.data),
      delta:
        row.delta == null
          ? null
          : await shapeRevisionData(db, scope, row.collection, row.delta, row.data),
    });
  }

  let total = rows.length;
  if (q.total) {
    const counted = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM zv_revisions r WHERE ${where}`.execute(effectiveDb);
    total = Number(counted.rows[0]?.count ?? 0);
  }
  return { rows, total, scopes };
}

/**
 * The PATCH body that takes a record back to a revision: the revision as the
 * caller reads it (`row.data` from `readableRevisions`, hidden columns already
 * shaped out), minus the system columns and the fields that already hold that
 * value — so a read-only column that did not move does not refuse the revert.
 * The write itself is the data API's PATCH, which checks the rest.
 *
 * A record that was linked then and is deleted since cannot be linked again:
 * it is left out and named in `skipped`, and the rest is put back. So is one
 * that a row rule or the unit hides from the caller, who could not link it
 * either and is not told which of the two it is. A caller without `read` on the
 * target's collection is judged by the write, as ever.
 */
export async function revertPatch(
  effectiveDb: Database,
  scope: ReadScope,
  revision: RevisionRow,
): Promise<{ patch: Record<string, unknown>; skipped: SkippedLink[] }> {
  const def = (await DDLManager.getCollection(effectiveDb, revision.collection)) as CollectionDef;
  const live: Record<string, unknown> = (await isVirtual(effectiveDb, revision.collection))
    ? ((await sourceRecord(effectiveDb, revision.collection, revision.record_id)) ?? {})
    : isUuid(revision.record_id)
      ? withBytesAsBase64(
          (await (
            await selectReadable(effectiveDb, scope.table)
          )
            .where('id', '=', revision.record_id)
            .executeTakeFirst()) ?? {},
        )
      : {};
  if (live.id) await attachLinks(effectiveDb, [live], def);
  const json = (v: unknown) =>
    JSON.stringify(v ?? null, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  // Worked out again from the fields that are put back (ADR 0089).
  const computed = new Set(
    normalizeFields(def)
      .filter((f) => f.computed)
      .map((f) => f.name),
  );
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(revision.data)) {
    if (SYSTEM_COLUMNS.has(k) || computed.has(k)) continue;
    if (json(v) !== json(live[k])) patch[k] = v;
  }
  return { patch, skipped: await withoutGone(effectiveDb, revision.collection, patch, live) };
}

/**
 * Takes out of `patch` the links to records that are deleted, and names them. A
 * link the `live` row holds stays, seen or not: a set without it would drop it.
 */
async function withoutGone(
  db: Database,
  collection: string,
  patch: Record<string, unknown>,
  live: Record<string, unknown>,
): Promise<SkippedLink[]> {
  const names = Object.keys(patch);
  if (names.length === 0) return [];
  const relations = await db
    .selectFrom('zvd_relations')
    .select(['source_field', 'target_collection'])
    .where('source_collection', '=', collection)
    .where('source_field', 'in', names)
    .where('type', 'in', ['m2o', 'm2m'])
    .execute();
  const skipped: SkippedLink[] = [];
  for (const { source_field: field, target_collection: target } of relations) {
    const value = patch[field];
    const held = new Set([live[field]].flat());
    const ids = (Array.isArray(value) ? value : [value]).filter(
      (v): v is string => typeof v === 'string' && isUuid(v) && !held.has(v),
    );
    const def = await DDLManager.getCollection(db, target);
    if (ids.length === 0 || !def || (def as CollectionDef).source_type === 'virtual') continue;
    const rows: { id: unknown }[] = await engineRead(false, db, target, () =>
      dynamicDb(db)
        .selectFrom(DDLManager.getTableName(target))
        .select('id')
        .where('id', 'in', ids)
        .execute(),
    );
    const there = new Set(rows.map((r) => String(r.id)));
    const gone = ids.filter((id) => !there.has(id));
    if (gone.length === 0) continue;
    skipped.push({ field, ids: gone });
    if (Array.isArray(value)) patch[field] = value.filter((v) => !gone.includes(v as string));
    else delete patch[field];
  }
  return skipped;
}
