/**
 * A write that names its record by a unique key (ADR 0086 d8 to d13):
 *   POST /:collection?on=code        one record
 *   POST /:collection/bulk?on=code   up to 500
 *
 * It is a create or an update, never a third kind of write: the record is
 * looked for as the caller, then the create or the update handler runs whole,
 * so permissions, rules, hooks, revisions and events are theirs. PostgreSQL's
 * `ON CONFLICT DO UPDATE` would decide after the hooks and transitions, which
 * must know beforehand which of the two it is.
 */

import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { sql } from 'kysely';
import type { Database } from '../../../db/index.js';
import { type FieldError, fieldError, problem, ProblemException } from '../../problem.js';
import { withSavepoint } from '../../savepoint.js';
import { insertUnitOf } from '../../tenancy/index.js';
import { checkAccess } from '../auth.js';
import { DDLManager } from '../ddl-manager.js';
import { fieldTypeRegistry } from '../field-type-registry.js';
import { readScope } from '../read-scope.js';
import { normalizeFields } from '../shape.js';
import type { CollectionDef } from '../types.js';
import {
  bulkOnVirtual,
  handlePgErrors,
  selectReadable,
  writeTransaction,
} from '../write-pipeline.js';
import { bulkCreate, bulkUpdate } from './bulk.js';
import { createRecord, patchRecord, routeWrite, type WriteRequest } from './single.js';

type Finder = (records: Record<string, unknown>[]) => Promise<(string | undefined)[] | Response>;

/** `?on=code` or `?on=order,line`. */
const onParam = (c: Context): string[] => (c.req.query('on') ?? '').split(',').map((s) => s.trim());

/** Ends the request with the refusal a handler returned: thrown, so all is undone. */
export function throwAnswer(
  status: number,
  answer: Record<string, unknown>,
  errors: unknown,
): never {
  throw new HTTPException(status as ConstructorParameters<typeof HTTPException>[0], {
    res: Response.json({ ...answer, errors }, { status }),
  });
}

/**
 * What looks for the record each of `records` names by its key, or the refusal.
 * `at` places an error of the nth record in the body.
 */
async function finder(
  c: Context,
  db: Database,
  w: Pick<WriteRequest, 'collection' | 'user' | 'authType' | 'trx' | 'tenantId'>,
  on: readonly string[],
  at: (n: number) => PropertyKey[],
): Promise<Finder | Response> {
  const { collection, user } = w;
  const trx = writeTransaction(w.trx);
  // One rule whichever of the two it turns out to be, so a refusal does not say
  // whether the record exists.
  for (const action of ['read', 'create', 'update']) {
    if (!(await checkAccess(db, user, collection, action))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
  }
  const def = (await DDLManager.getCollection(db, collection)) as CollectionDef | null;
  if (!def) return c.json({ error: 'Collection not found' }, 404);
  if (bulkOnVirtual(def)) {
    return c.json({ error: 'A virtual collection has no unique key to name a record by' }, 400);
  }

  const scope = await readScope(db, collection, user, w.authType);
  const fields = on.map((name) => normalizeFields(def).find((f) => f.name === name));
  if (fields.some((f) => f && !scope.readable(f.name))) return c.json({ error: 'Forbidden' }, 403);
  // The database's own keys, whatever the order of their columns. An encrypted
  // value differs at every write, so its key tells no two records apart.
  const sealed = fields.some((f) => !f || f.encrypted || ['secret', 'password'].includes(f.type));
  const key = sealed
    ? []
    : (
        await sql<{ name: string; type: string }>`
          SELECT a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type
            FROM pg_attribute a
           WHERE a.attrelid = to_regclass(quote_ident(${scope.table}))
             AND a.attname::text = ANY(${on}::text[])
             AND EXISTS (
               SELECT 1 FROM pg_index i
                CROSS JOIN LATERAL (
                  SELECT array_agg(k.attname::text) AS cols FROM pg_attribute k
                   WHERE k.attrelid = i.indrelid AND k.attnum = ANY(i.indkey::int2[])
                     AND k.attname <> 'tenant_id') u
                WHERE i.indrelid = a.attrelid AND i.indisunique AND i.indisvalid
                  AND i.indexprs IS NULL AND i.indpred IS NULL
                  AND u.cols @> ${on}::text[] AND u.cols <@ ${on}::text[])`.execute(trx)
      ).rows;
  if (key.length === 0 || key.length !== on.length) {
    throw problem(
      'not_a_unique_key',
      400,
      `'on' names a unique field of ${collection}, or all the fields of one of its unique indexes`,
    );
  }

  return async (records) => {
    const errors: FieldError[] = [];
    const wanted: ReturnType<typeof sql>[] = [];
    for (const [n, record] of records.entries()) {
      const unset = on.filter((name) => record[name] === undefined || record[name] === null);
      errors.push(
        ...unset.map((f) => fieldError([...at(n), f], "is named by 'on' and needs a value")),
      );
      const unit = insertUnitOf(w.tenantId, record.tenant_id, collection) ?? w.tenantId;
      // A value or a unit the create refuses: not looked for, so it says why.
      const invalid = fields.some(
        (f) => f && fieldTypeRegistry.validate(f.type, record[f.name], f),
      );
      if (unset.length > 0 || invalid || unit === false) continue;
      const cells = await Promise.all(
        key.map(async ({ name, type }) => {
          const field = fields.find((f) => f?.name === name);
          const value = await fieldTypeRegistry.deserialize(field?.type ?? '', record[name]);
          // As the column stores it: 1.005 is 1.01 in a numeric(10,2).
          return sql`CAST(${value} AS ${sql.raw(type)})`;
        }),
      );
      wanted.push(sql`(${n}::int, ${unit}::uuid, ${sql.join(cells)})`);
    }
    if (errors.length > 0) {
      throw problem(
        'key_value_missing',
        400,
        "A record names its key: set every field of 'on'",
        errors,
      );
    }
    const ids: (string | undefined)[] = records.map(() => undefined);
    if (wanted.length === 0) return ids;

    const names = key.map((k) => sql.ref(k.name));
    const seen = scope
      .query(await selectReadable(trx, scope.table))
      .clearSelect()
      .select(['id', 'tenant_id', ...key.map((k) => k.name)]);
    const match = key.map((k) => sql`t.${sql.ref(k.name)} = v.${sql.ref(k.name)}`);
    const found = await handlePgErrors(c, () =>
      sql<{ n: number; id: string | null; twice: boolean }>`
        SELECT v.n, t.id::text AS id,
               count(*) OVER (PARTITION BY v.unit, ${sql.join(names.map((n) => sql`v.${n}`))}) > 1 AS twice
          FROM (VALUES ${sql.join(wanted)}) AS v(n, unit, ${sql.join(names)})
          LEFT JOIN (${seen}) t ON t.tenant_id = v.unit AND ${sql.join(match, sql` AND `)}
         ORDER BY v.n`.execute(trx),
    );
    if (found instanceof Response) return found;
    const twice = found.rows.filter((r) => r.twice);
    if (twice.length > 0) {
      throw problem(
        'key_repeated',
        400,
        'Two records of one request name the same key',
        twice.map((r) =>
          fieldError([...at(r.n), on[0] as string], 'is named twice', 'key_repeated'),
        ),
      );
    }
    for (const r of found.rows) if (r.id) ids[r.n] = r.id;
    if (!scope.entityChecks) return ids;
    // An extension's check judges whole rows: one it hides is not found.
    const visible = new Set(
      (
        await scope.keep<{ id: string }>(
          await scope
            .query(await selectReadable(trx, scope.table))
            .where('id', 'in', [...ids.filter((id) => id !== undefined), null])
            .execute(),
        )
      ).map((r) => r.id),
    );
    return ids.map((id) => (id && visible.has(id) ? id : undefined));
  };
}

/** A create's refusal, its savepoint undone; `taken` when a unique key refused it. */
class Refused extends Error {
  constructor(
    readonly answer: Response,
    readonly taken: boolean,
  ) {
    super('refused');
  }
}

/**
 * Run a create that may lose a race for its key. Its refusal undoes the create
 * alone, so the key can be looked for again on a transaction that still runs.
 */
function attempt(trx: Database, create: () => Promise<Response>): Promise<Response | Refused> {
  return withSavepoint<Response | Refused>(
    trx,
    'zv_upsert',
    async () => {
      const res = await create();
      if (res.ok) return res;
      const { code } = (await res.clone().json()) as { code?: string };
      throw new Refused(res, code === 'unique_violation');
    },
    (err) => {
      if (err instanceof Refused) return err;
      throw err;
    },
  );
}

/** `POST /:collection?on=…`, and the `upsert` operation of a batch. */
export async function upsertRecord(
  c: Context,
  db: Database,
  w: WriteRequest = { ...routeWrite(c), on: onParam(c) },
): Promise<Response> {
  const find = await finder(c, db, w, w.on ?? [], () => []);
  if (find instanceof Response) return find;
  const body = await w.body();
  const look = async () => {
    const ids = await find([body]);
    return ids instanceof Response ? ids : ids[0];
  };
  const update = (id: string) => patchRecord(c, db, { ...w, id, body: async () => body });

  const id = await look();
  if (id instanceof Response) return id;
  if (id) return update(id);
  const made = await attempt(writeTransaction(w.trx), () =>
    createRecord(c, db, { ...w, body: async () => body }),
  );
  if (made instanceof Response) return made;
  if (!made.taken) return made.answer;
  // Another request committed this key first: its record is there now, or it
  // stays hidden from the caller and the refusal is the one a create gets.
  const now = await look();
  if (now instanceof Response) return now;
  return now ? update(now) : made.answer;
}

/** `POST /:collection/bulk?on=…`: all or nothing, like the other bulk writes. */
export async function bulkUpsert(c: Context, db: Database): Promise<Response> {
  const w = routeWrite(c);
  const at = (n: number) => ['records', n];
  const find = await finder(c, db, w, onParam(c), at);
  if (find instanceof Response) return find;
  const body = (await c.req.json().catch(() => null)) as { records?: unknown } | null;
  const records = body?.records;
  // What is no list of records is refused as the bulk create refuses it.
  if (
    !Array.isArray(records) ||
    records.length === 0 ||
    records.length > 500 ||
    records.some((r) => !r || typeof r !== 'object' || Array.isArray(r))
  ) {
    return bulkCreate(c, db);
  }

  const errors: FieldError[] = [];
  /** The records `rows` names, through `write`; its errors moved to where they stand. */
  const part = async (rows: number[], write: () => Promise<Response>) => {
    const placed = (own: unknown) =>
      Array.isArray(own)
        ? (own as FieldError[]).map((e) => ({
            ...e,
            pointer: e.pointer.replace(
              /^\/records\/(\d+)/,
              (_, n) => `/records/${rows[Number(n)]}`,
            ),
          }))
        : own;
    try {
      const res = await write();
      const answer = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throwAnswer(res.status, answer, placed(answer.errors));
      return answer.records as unknown[];
    } catch (err) {
      if (!(err instanceof ProblemException) || err.code !== 'bulk_refused') throw err;
      errors.push(...(placed(err.errors) as FieldError[]));
      return [];
    }
  };

  const written: unknown[] = [];
  const put = (rows: number[], answers: unknown[]) => {
    for (const [i, n] of rows.entries()) written[n] = answers[i];
  };
  const split = async () => {
    const ids = await find(records);
    if (ids instanceof Response) return ids;
    const rows = [...records.keys()];
    return { ids, fresh: rows.filter((n) => !ids[n]), known: rows.filter((n) => ids[n]) };
  };

  let work = await split();
  if (work instanceof Response) return work;
  // The creates go first: a key lost to another request is met before anything
  // else is written, and the whole split is made again, once.
  for (let again = true; work.fresh.length > 0; again = false) {
    const rows: number[] = work.fresh;
    const create = () =>
      bulkCreate(
        c,
        db,
        rows.map((n) => records[n]),
      );
    let retry = false;
    const answers = await part(rows, async () => {
      const made = await attempt(writeTransaction(w.trx), create);
      if (made instanceof Response) return made;
      retry = again && made.taken;
      return retry ? c.json({ records: [] }) : made.answer;
    });
    if (!retry) {
      put(rows, answers);
      break;
    }
    work = await split();
    if (work instanceof Response) return work;
  }
  const { ids, known, fresh } = work;
  if (known.length > 0) {
    const patches = known.map((n) => ({ ...records[n], id: ids[n] }));
    put(known, await part(known, () => bulkUpdate(c, db, patches)));
  }
  if (errors.length > 0) {
    throw problem(
      'bulk_refused',
      422,
      'A refused row refuses the whole batch; nothing was written',
      errors,
    );
  }
  return c.json({ created: fresh.length, updated: known.length, records: written, errors: [] });
}
