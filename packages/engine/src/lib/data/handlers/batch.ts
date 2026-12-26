/**
 * `POST /api/data`: several writes, of several collections, in one transaction
 * (ADR 0086). Each operation is the single write it names, through the same
 * handler, so no rule is written twice and nothing becomes possible that single
 * requests could not do.
 */

import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Database } from '../../../db/index.js';
import {
  type FieldError,
  fieldError,
  problem,
  ProblemException,
  toFieldErrors,
  underPointer,
} from '../../problem.js';
import { checkAccess } from '../auth.js';
import { DDLManager } from '../ddl-manager.js';
import { normalizeFields } from '../shape.js';
import type { CollectionDef } from '../types.js';
import { bulkOnVirtual, getTenantId, newRecordId } from '../write-pipeline.js';
import { createRecord, deleteRecord, patchRecord } from './single.js';

export const MAX_OPERATIONS = 100;

const HANDLERS = { create: createRecord, update: patchRecord, delete: deleteRecord };
type Op = keyof typeof HANDLERS;

interface Operation {
  op: Op;
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The name in `{ "$ref": "<name>" }`, or undefined for any other value. */
const refOf = (v: unknown): string | undefined =>
  isObject(v) && typeof v.$ref === 'string' && Object.keys(v).length === 1 ? v.$ref : undefined;

/** What each operation takes beside `op` and `collection`. */
const KEYS: Record<Op, readonly string[]> = {
  create: ['data', 'as'],
  update: ['id', 'data', 'as'],
  delete: ['id'],
};

function refuse(errors: FieldError[]): never {
  throw problem('invalid_batch', 400, 'The operations cannot be run; nothing was written', errors);
}

/**
 * The operations, their shape checked and every reference replaced by the id it
 * stands for. A new record's id is chosen here, so nothing is left to resolve
 * once writing starts.
 */
async function readOperations(c: Context, db: Database, sent: unknown[]): Promise<Operation[]> {
  const errors: FieldError[] = [];
  const names = new Map<string, string>();
  const out: Operation[] = [];

  /** The id behind `v`, when it is a reference; `v` itself otherwise. */
  const resolve = (v: unknown, path: PropertyKey[]): unknown => {
    const name = refOf(v);
    if (name === undefined) return v;
    const id = names.get(name);
    if (id === undefined) {
      errors.push(fieldError(path, `no earlier operation is named '${name}'`, 'unknown_ref'));
    }
    return id;
  };

  for (const [i, raw] of sent.entries()) {
    const at = (...path: PropertyKey[]) => ['operations', i, ...path];
    if (!isObject(raw)) {
      errors.push(fieldError(at(), 'An operation is an object'));
      continue;
    }
    const { op, collection, as } = raw;
    if (typeof op !== 'string' || !Object.hasOwn(HANDLERS, op)) {
      errors.push(fieldError(at('op'), 'must be create, update or delete'));
      continue;
    }
    const kind = op as Op;
    if (typeof collection !== 'string' || collection === '') {
      errors.push(fieldError(at('collection'), 'names the collection'));
      continue;
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'op' && key !== 'collection' && !KEYS[kind].includes(key)) {
        errors.push(fieldError(at(key), `does not apply to '${kind}'`, 'unknown_field'));
      }
    }
    if (kind !== 'delete' && !isObject(raw.data)) {
      errors.push(fieldError(at('data'), 'is an object of fields'));
      continue;
    }

    let id: unknown = newRecordId();
    if (kind !== 'create') {
      id = resolve(raw.id, at('id'));
      if (typeof id !== 'string' && refOf(raw.id) === undefined) {
        errors.push(fieldError(at('id'), 'is the id of the record'));
      }
    }

    const data = { ...(raw.data as Record<string, unknown> | undefined) };
    // Asked before the fields are looked at: which of them are relations is not
    // told to a caller the write itself is about to refuse.
    const def = (await checkAccess(db, c.get('user'), collection, kind))
      ? ((await DDLManager.getCollection(db, collection)) as CollectionDef | null)
      : null;
    if (def && bulkOnVirtual(def)) {
      errors.push(
        fieldError(at('collection'), 'is virtual: its source cannot undo a write', 'virtual'),
      );
    }
    for (const { name, type } of normalizeFields(def)) {
      if (!Object.hasOwn(data, name)) continue;
      const value = data[name];
      const field = at('data', name);
      const list = (v: unknown, path: PropertyKey[]) =>
        Array.isArray(v) ? v.map((x, n) => resolve(x, [...path, n])) : v;
      if (type === 'm2o' || type === 'reference') data[name] = resolve(value, field);
      else if (type !== 'm2m') continue;
      else if (!isObject(value)) data[name] = list(value, field);
      else {
        data[name] = Object.fromEntries(
          Object.entries(value).map(([k, v]) => [k, list(v, [...field, k])]),
        );
      }
    }

    // Named last: an operation does not refer to itself.
    if (as !== undefined && kind !== 'delete') {
      if (typeof as !== 'string' || as === '') errors.push(fieldError(at('as'), 'is a name'));
      else if (names.has(as)) errors.push(fieldError(at('as'), 'is used by an earlier operation'));
      else names.set(as, String(id));
    }
    out.push({ op: kind, collection, id: String(id), data });
  }
  if (errors.length > 0) refuse(errors);
  return out;
}

/**
 * All or nothing: the first refused operation ends the request. Its refusal is
 * the answer, and it is thrown, not returned: the tenant middleware commits a
 * request whose handler returned, so only a throw undoes what the earlier
 * operations wrote and drops their events. The later ones are not tried, since
 * they may depend on it.
 */
export async function writeBatch(c: Context, db: Database): Promise<Response> {
  const trx = c.get('tenantTrx');
  if (!trx) return c.json({ error: 'Tenant not found' }, 404);
  const body: unknown = await c.req.json();
  const sent = isObject(body) ? body.operations : undefined;
  if (!Array.isArray(sent) || sent.length === 0) {
    return c.json({ error: 'Body must be { operations: [...] } with at least one item' }, 400);
  }
  if (sent.length > MAX_OPERATIONS) {
    return c.json({ error: `At most ${MAX_OPERATIONS} operations per request` }, 400);
  }

  const results: { status: number; record: unknown }[] = [];
  for (const [i, { op, collection, id, data }] of (await readOperations(c, db, sent)).entries()) {
    /** The operation's own errors, moved to where it stands; itself, when it names none. */
    const placed = (own: unknown, detail: unknown) => {
      const errors = toFieldErrors(own);
      return Array.isArray(errors) && errors.length > 0
        ? underPointer(['operations', i, 'data'], errors)
        : [fieldError(['operations', i], typeof detail === 'string' ? detail : 'refused')];
    };
    let res: Response;
    try {
      res = await HANDLERS[op](c, db, {
        collection,
        id,
        ...(op === 'create' ? { newId: id } : {}),
        body: async () => data,
        user: c.get('user'),
        authType: c.get('authType'),
        trx,
        tenantId: getTenantId(c),
      });
    } catch (err) {
      if (!(err instanceof ProblemException)) throw err;
      const { code, status, problemDetail, retryAfter } = err;
      const refusal = problem(code, status, problemDetail, placed(err.errors, problemDetail));
      refusal.retryAfter = retryAfter;
      throw refusal;
    }
    const answer = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const status = res.status as ConstructorParameters<typeof HTTPException>[0];
      const errors = placed(answer.errors, answer.detail ?? answer.error);
      throw new HTTPException(status, { res: Response.json({ ...answer, errors }, { status }) });
    }
    results.push({ status: res.status, record: answer });
  }
  return c.json({ results });
}
