/**
 * Many-to-many links on write (ADR 0079 d3, d4): an m2m field is written with
 * its row, as an m2o's key is.
 *
 * - `["<id>", …]` replaces the set (`[]` or `null` clears it);
 * - `{ "add": [...], "remove": [...] }` changes it;
 * - a key left out leaves the links as they are.
 *
 * `processInput` validates the value (`parseLinks`) and hands it on in the
 * payload, so column write permissions, `writtenBy` and the `record.before*`
 * hooks see the field like any other; the handler takes it out of the row
 * (`splitLinks`) and, after the row's own statement passed, writes the batch's
 * links with two statements per field (`writeLinks`). A link change is an update
 * of the row: the handler stamps it, and `afterWrite` records one revision and
 * one change event holding the resulting set.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { sqlState } from '../../db/bun-sql-quirks.js';
import { type FieldError, fieldError, problem } from '../problem.js';
import { withSavepoint } from '../savepoint.js';
import { inRowUnit, withCollectionGrant, withCollectionRead } from '../tenancy/index.js';
import { type LinkTargets, noRecord, recordId } from './link-targets.js';
import { attachLinks, m2mFields, type M2mField } from './m2m-read.js';
import { normalizeFields } from './shape.js';
import type { CollectionDef, CollectionField } from './types.js';

/** An m2m field's write: the set it becomes, or what is added and removed. */
export type LinkValue = string[] | { add: string[]; remove: string[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHAPE = 'expects an array of ids, or { "add": [...], "remove": [...] } to change the links';

/** The ids of `list`, lower case, duplicates collapsed; or the errors at `path`. */
function ids(list: unknown, path: PropertyKey[]): string[] | FieldError[] {
  if (!Array.isArray(list)) return [fieldError(path, SHAPE)];
  const errors = list.flatMap((v, i) =>
    typeof v === 'string' && UUID_RE.test(v) ? [] : [fieldError([...path, i], 'not a record id')],
  );
  return errors.length > 0 ? errors : [...new Set(list.map((v: string) => v.toLowerCase()))];
}

/** A caller's value for the m2m field `name`, validated; errors point into it. */
export function parseLinks(name: string, value: unknown): LinkValue | FieldError[] {
  if (value === null) return [];
  if (Array.isArray(value)) return ids(value, [name]);
  if (typeof value !== 'object' || Object.keys(value).some((k) => k !== 'add' && k !== 'remove')) {
    return [fieldError([name], SHAPE)];
  }
  const v = value as { add?: unknown; remove?: unknown };
  const add = v.add === undefined ? [] : ids(v.add, [name, 'add']);
  const remove = v.remove === undefined ? [] : ids(v.remove, [name, 'remove']);
  const bad = [add, remove].flatMap((l) => (typeof l[0] === 'object' ? (l as FieldError[]) : []));
  if (bad.length > 0) return bad;
  const added = new Set(add as string[]);
  const both = (remove as string[]).flatMap((id, i) =>
    added.has(id) ? [fieldError([name, 'remove', i], 'is also in "add"')] : [],
  );
  return both.length > 0 ? both : { add: add as string[], remove: remove as string[] };
}

/** Whether a parsed value is errors. */
export const linkErrors = (v: LinkValue | FieldError[]): v is FieldError[] =>
  Array.isArray(v) && typeof v[0] === 'object';

/** The ids a write of `v` leaves linked on a row that had none. */
const added = (v: LinkValue) => (Array.isArray(v) ? v : v.add);

/** `required` on an m2m field: what a value can be known to break before the write. */
export function requiredRefusal(v: LinkValue, created: boolean): boolean {
  return Array.isArray(v) ? v.length === 0 : created && v.add.length === 0;
}

/** The m2m fields of a collection, by name. */
function linkFieldNames(def: CollectionDef | null | undefined): Set<string> {
  return new Set(
    normalizeFields(def)
      .filter((f) => f.type === 'm2m')
      .map((f) => f.name),
  );
}

/**
 * `payload` without its m2m fields, and those fields' values. Taken after the
 * `record.before*` hooks, so what a hook left in the field is what is written —
 * validated again here, since a hook is not the caller `processInput` judged.
 */
export function splitLinks(
  def: CollectionDef | null | undefined,
  payload: Record<string, unknown>,
): { row: Record<string, unknown>; links: Record<string, LinkValue> } {
  const names = linkFieldNames(def);
  if (names.size === 0) return { row: payload, links: {} };
  const row: Record<string, unknown> = {};
  const links: Record<string, LinkValue> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!names.has(k)) {
      row[k] = v;
      continue;
    }
    if (v === undefined) continue;
    const parsed = parseLinks(k, v);
    if (linkErrors(parsed)) throw problem('validation_failed', 422, 'Invalid links', parsed);
    links[k] = parsed;
  }
  return { row, links };
}

/** One row of a write: its id, its unit, its links, where it sits in the body. */
export interface LinkRow {
  id: string;
  /** The row's `tenant_id`. */
  unit: unknown;
  links: Record<string, LinkValue>;
  /** The stored row an update found, which says whether its links may be told. */
  before?: Record<string, unknown>;
  /** The row's path in the request body (`['records', 3]`); `[]` for a single write. */
  at?: PropertyKey[];
}

/**
 * Write the links of `rows`, rows the request has just inserted (`created`) or
 * updated — after their own statement passed, which proved the caller may write
 * each row (collection permission, row rules, entity access, its unit).
 *
 * Per field, at most four statements for the whole batch: on an update, the read
 * of the links held already; the delete of what a set or a `remove` drops; the
 * insert of what is new (`ON CONFLICT DO NOTHING`); and, for a required field a
 * `remove` may have emptied, the check.
 *
 * - In the row's unit window (`inRowUnit`, ADR 0075 d3/d9) when it is not the
 *   request's: a link lives in its row's unit (d4).
 * - In the collection's read window for a caller without `read`: the junction's
 *   SELECT policy is the source's `read` (d5), and a DELETE reads the rows it
 *   deletes, as the row's own UPDATE does in `engineRead`.
 * - On rows the request created: under `update` too. The junction's INSERT
 *   policy asks `update` on the source (a link is written by updating its row),
 *   and a caller who may create but not update sets the links of what they
 *   create; that grant covers only these rows' ids, never the junction at large.
 *
 * A new link needs a target its writer can read (ADR 0102): asked of `targets`
 * before anything is written, outside the windows above, and only for links that
 * are not there. An unreadable target and a missing one are refused at the same
 * point, as the same 422 at its pointer (`/tags/1`), so neither the answer nor
 * its time tells them apart. Where nobody is asked, a missing one is found
 * by probing each id after the insert failed: the database names no key under
 * RLS. Every refusal is thrown, so the row written before it rolls back.
 */
export async function writeLinks(
  db: Database,
  opts: {
    collection: string;
    def: CollectionDef | null | undefined;
    requestUnit: string | null | undefined;
    targets: LinkTargets;
    created: boolean;
    rows: LinkRow[];
  },
): Promise<void> {
  const rows = opts.rows.filter((r) => Object.keys(r.links).length > 0);
  if (rows.length === 0) return;
  const declared = normalizeFields(opts.def) as CollectionField[];
  const served = new Map((await m2mFields(db, opts.collection, declared)).map((f) => [f.field, f]));
  const refused = rows.flatMap((r) =>
    Object.keys(r.links)
      .filter((k) => !served.has(k))
      .map((k) =>
        fieldError(
          [...(r.at ?? []), k],
          'its relation joins through a table the engine does not manage, so its links are not written here',
          'relation_not_served',
        ),
      ),
  );
  if (refused.length > 0) {
    throw problem('relation_not_served', 422, 'A relation field cannot be written', refused);
  }
  const required = new Set(declared.filter((f) => f.required).map((f) => f.name));
  // A row this request made, or the one it changes, needs no asking.
  const made = new Set(opts.created ? opts.rows.map((r) => recordId(r.id)) : []);

  const byUnit = new Map<string, LinkRow[]>();
  for (const r of rows) {
    const u = typeof r.unit === 'string' ? r.unit : '';
    const group = byUnit.get(u);
    if (group) group.push(r);
    else byUnit.set(u, [r]);
  }
  for (const [unit, group] of byUnit) {
    const inWindow = <T>(run: () => Promise<T>): Promise<T> => {
      const read = () =>
        opts.targets.canRead ? run() : withCollectionRead(db, opts.collection, run);
      return inRowUnit(db, opts.requestUnit, unit || null, () =>
        opts.created ? withCollectionGrant(db, opts.collection, 'update', read) : read(),
      );
    };
    for (const [name, f] of served) {
      const these = group.filter((r) => r.links[name] !== undefined);
      if (these.length === 0) continue;
      const self = f.targetCollection === opts.collection;
      const ask = async (fresh: ReadonlySet<string>): Promise<void> => {
        const refused = await refusedLinks(
          opts.targets,
          f,
          these,
          name,
          fresh,
          ([row, target]) => self && (made.has(target) || recordId(row) === target),
        );
        if (refused.size > 0) refuseTargets(f, these, name, refused);
      };
      const fresh = new Set(pairsOf(these, name).map(pairKey));
      if (!opts.created && fresh.size > 0) {
        for (const held of await inWindow(() => heldLinks(db, f, these, name))) fresh.delete(held);
      }
      await ask(fresh);
      const inserted = await inWindow(() => writeField(db, f, these, name, opts.created));
      if (!inserted) await inWindow(() => refuseMissingTargets(db, f, these, name));
      // A link held when it was read, and dropped by another request before the
      // insert, is a new one after all.
      else if (inserted.some((k) => !fresh.has(k))) await ask(new Set(inserted));
      if (opts.created || !required.has(name)) continue;
      // A `remove` may have taken the field's last link.
      const cut = these.filter((r) => (r.links[name] as { remove?: string[] }).remove?.length);
      if (cut.length > 0) await inWindow(() => refuseEmptied(db, f, cut, name));
    }
  }
}

type Pair = readonly [row: string, target: string];
/** One link, whichever way its row's id was spelled. */
const pairKey = ([row, target]: Pair) => `${recordId(row)}:${target}`;

/** Every link the rows' values name, in the order sent. */
const pairsOf = (rows: LinkRow[], name: string): Pair[] =>
  rows.flatMap((r) => added(r.links[name]!).map((t) => [r.id, t] as const));

const insertLinks = (f: M2mField, p: Pair[]) => {
  const [j, src, tgt] = [sql.table(f.junction), sql.id(f.sourceColumn), sql.id(f.targetColumn)];
  // In the order sent: one statement's rows share `now()`, and link order is
  // `created_at, id` — so each takes a microsecond more than the one before.
  return sql<{ s: string; t: string }>`
      INSERT INTO ${j} (${src}, ${tgt}, created_at)
      SELECT p.s, p.t, now() + p.o * interval '1 microsecond'
        FROM unnest(${p.map((x) => x[0])}::uuid[], ${p.map((x) => x[1])}::uuid[])
             WITH ORDINALITY AS p(s, t, o)
      ON CONFLICT (${src}, ${tgt}) DO NOTHING
      RETURNING ${src}::text AS s, ${tgt}::text AS t`;
};

/** Which of the links `rows` name are there already, as `pairKey`s. */
async function heldLinks(
  db: Database,
  f: M2mField,
  rows: LinkRow[],
  name: string,
): Promise<string[]> {
  const src = sql.id(f.sourceColumn);
  const tgt = sql.id(f.targetColumn);
  const held = await sql<{ s: string; t: string }>`
    SELECT ${src}::text AS s, ${tgt}::text AS t FROM ${sql.table(f.junction)}
     WHERE ${src} = ANY(${rows.map((r) => r.id)}::uuid[])
       AND ${tgt} = ANY(${pairsOf(rows, name).map((p) => p[1])}::uuid[])`.execute(db);
  return held.rows.map((r) => pairKey([r.s, r.t]));
}

/**
 * One field's deletes and its insert: the links it made, as `pairKey`s. `null`:
 * some target does not exist, so none was inserted.
 */
async function writeField(
  db: Database,
  f: M2mField,
  rows: LinkRow[],
  name: string,
  created: boolean,
): Promise<string[] | null> {
  const j = sql.table(f.junction);
  const src = sql.id(f.sourceColumn);
  const tgt = sql.id(f.targetColumn);
  const value = (r: LinkRow) => r.links[name]!;

  if (!created) {
    // A set drops every link it does not name; a `remove` the ones it names.
    const sets = rows.filter((r) => Array.isArray(value(r)));
    if (sets.length > 0) {
      const keep = sets.flatMap((r) => (value(r) as string[]).map((t) => [r.id, t] as const));
      await sql`
        DELETE FROM ${j} AS l
         WHERE l.${src} = ANY(${sets.map((r) => r.id)}::uuid[])
           AND NOT EXISTS (
             SELECT 1 FROM unnest(${keep.map((p) => p[0])}::uuid[], ${keep.map((p) => p[1])}::uuid[]) AS k(s, t)
              WHERE k.s = l.${src} AND k.t = l.${tgt})`.execute(db);
    }
    const drop = rows.flatMap((r) => {
      const v = value(r);
      return Array.isArray(v) ? [] : v.remove.map((t) => [r.id, t] as const);
    });
    if (drop.length > 0) {
      await sql`
        DELETE FROM ${j} AS l
         USING unnest(${drop.map((p) => p[0])}::uuid[], ${drop.map((p) => p[1])}::uuid[]) AS d(s, t)
         WHERE l.${src} = d.s AND l.${tgt} = d.t`.execute(db);
    }
  }

  const pairs = pairsOf(rows, name);
  if (pairs.length === 0) return [];
  return withSavepoint(
    db,
    'zv_links_insert',
    async () => (await insertLinks(f, pairs).execute(db)).rows.map((r) => pairKey([r.s, r.t])),
    (err) => {
      if (sqlState(err) !== '23503') throw err;
      return null;
    },
  );
}

/** The links of `rows` whose target the writer may not link to, as `pairKey`s. */
async function refusedLinks(
  targets: LinkTargets,
  f: M2mField,
  rows: LinkRow[],
  name: string,
  fresh: ReadonlySet<string>,
  isOwn: (p: Pair) => boolean,
): Promise<Set<string>> {
  const asked: Pair[] = [];
  for (const r of rows) {
    const all = pairsOf([r], name);
    const news = all.filter((p) => fresh.has(pairKey(p)));
    // Only one who may see the row is told which links it holds already.
    const told = news.length === all.length || (await targets.shows(r.before));
    asked.push(...(told ? news : all).filter((p) => !isOwn(p)));
  }
  if (asked.length === 0) return new Set();
  const no = new Set(
    await targets.unlinkable(name, f.targetCollection, [...new Set(asked.map((p) => p[1]))]),
  );
  return new Set(asked.filter((p) => no.has(p[1])).map(pairKey));
}

/** Refuse those of `rows` that a `remove` left with no link, in a required field. */
async function refuseEmptied(
  db: Database,
  f: M2mField,
  rows: LinkRow[],
  name: string,
): Promise<void> {
  const src = sql.id(f.sourceColumn);
  const left = await sql<{ s: string }>`
      SELECT DISTINCT ${src}::text AS s FROM ${sql.table(f.junction)}
       WHERE ${src} = ANY(${rows.map((r) => r.id)}::uuid[])`.execute(db);
  const still = new Set(left.rows.map((r) => r.s));
  const errors = rows
    .filter((r) => !still.has(recordId(r.id)!))
    .map((r) => fieldError([...(r.at ?? []), name], 'needs at least one link', 'required'));
  if (errors.length > 0) {
    throw problem('validation_failed', 422, 'A required relation would have no link', errors);
  }
}

/** The 422 of links whose target does not exist, or is not the writer's to read. */
function refuseTargets(
  f: M2mField,
  rows: LinkRow[],
  name: string,
  refused: ReadonlySet<string>,
): never {
  const errors = rows.flatMap((r) => {
    const path = [...(r.at ?? []), name, ...(Array.isArray(r.links[name]) ? [] : ['add'])];
    return pairsOf([r], name).flatMap((p, i) =>
      refused.has(pairKey(p)) ? [noRecord([...path, i], f.targetCollection)] : [],
    );
  });
  throw problem(
    'foreign_key_violation',
    422,
    `A linked record does not exist in "${f.targetCollection}"`,
    errors.length > 0 ? errors : [fieldError([name], 'a linked record does not exist')],
  );
}

/** Which target ids do not exist, each probed alone; thrown as 422 at their pointers. */
async function refuseMissingTargets(
  db: Database,
  f: M2mField,
  rows: LinkRow[],
  name: string,
): Promise<never> {
  const pairs = pairsOf(rows, name);
  const missing = new Set<string>();
  const firstPair = new Map<string, Pair>();
  for (const p of pairs) if (!firstPair.has(p[1])) firstPair.set(p[1], p);
  for (const [t, p] of firstPair) {
    await withSavepoint(
      db,
      'zv_links_probe',
      async () => {
        await insertLinks(f, [p]).execute(db);
      },
      (err) => {
        if (sqlState(err) !== '23503') throw err;
        missing.add(t);
      },
    );
  }
  refuseTargets(f, rows, name, new Set(pairs.filter((p) => missing.has(p[1])).map(pairKey)));
}

/**
 * Put each row's links on it as the engine's copy — a revision, a change event,
 * the row a delete is about to remove: in the row's unit, under the collection's
 * read window, whatever the caller may read. A row already carrying a field's
 * set is not read again (`attachLinks`).
 */
export async function engineLinks(
  db: Database,
  def: CollectionDef | null | undefined,
  records: Record<string, unknown>[],
  requestUnit: string | null | undefined,
): Promise<void> {
  const name = def?.name;
  const fields = [...linkFieldNames(def)];
  // A batch read its rows' links once; each row's own `afterWrite` asks nothing.
  const pending = records.filter((r) => fields.some((f) => !Array.isArray(r[f])));
  if (!name || pending.length === 0) return;
  const byUnit = new Map<string, Record<string, unknown>[]>();
  for (const r of pending) {
    const u = typeof r.tenant_id === 'string' ? r.tenant_id : '';
    const group = byUnit.get(u);
    if (group) group.push(r);
    else byUnit.set(u, [r]);
  }
  for (const [unit, group] of byUnit) {
    await inRowUnit(db, requestUnit, unit || null, () =>
      withCollectionRead(db, name, () => attachLinks(db, group, def)),
    );
  }
}
