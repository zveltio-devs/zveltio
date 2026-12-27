/**
 * `POST /api/data`: several writes, of several collections, in one transaction
 * (ADR 0086). Each operation is the single write it names, through the same
 * handler, so no rule is written twice and nothing becomes possible that single
 * requests could not do.
 */

import type { Context } from 'hono';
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
import type { FieldConfig } from '../field-type-registry.js';
import { normalizeFields } from '../shape.js';
import type { CollectionDef } from '../types.js';
import { bulkOnVirtual, getTenantId } from '../write-pipeline.js';
import { createRecord, deleteRecord, patchRecord } from './single.js';
import { throwAnswer, upsertRecord } from './upsert.js';

export const MAX_OPERATIONS = 100;

const HANDLERS = {
  create: createRecord,
  update: patchRecord,
  upsert: upsertRecord,
  delete: deleteRecord,
};
type Op = keyof typeof HANDLERS;

interface Operation {
  op: Op;
  collection: string;
  /** As sent: the id of an update or a delete, or a reference. */
  id: unknown;
  on?: string[];
  as?: string;
  data: Record<string, unknown>;
  /** The fields of `data` that hold record ids, where a reference is read. */
  relations: FieldConfig[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The name in `{ "$ref": "<name>" }`, or undefined for any other value. */
const refOf = (v: unknown): string | undefined =>
  isObject(v) && typeof v.$ref === 'string' && Object.keys(v).length === 1 ? v.$ref : undefined;

/**
 * `data` with `read` applied to every value that names a record: the whole value
 * of an m2o or `reference` field, each entry of an m2m list. A `$ref` anywhere
 * else is data.
 */
function eachId(
  { data, relations }: Operation,
  read: (v: unknown, path: PropertyKey[]) => unknown,
): Record<string, unknown> {
  const out = { ...data };
  for (const { name, type } of relations) {
    if (!Object.hasOwn(out, name)) continue;
    const value = out[name];
    const list = (v: unknown, path: PropertyKey[]) =>
      Array.isArray(v) ? v.map((x, n) => read(x, [...path, n])) : v;
    if (type !== 'm2m') out[name] = read(value, [name]);
    else if (!isObject(value)) out[name] = list(value, [name]);
    else {
      out[name] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, list(v, [name, k])]),
      );
    }
  }
  return out;
}

/** What each operation takes beside `op` and `collection`. */
const KEYS: Record<Op, readonly string[]> = {
  create: ['data', 'as'],
  update: ['id', 'data', 'as'],
  upsert: ['on', 'data', 'as'],
  delete: ['id'],
};

function refuse(errors: FieldError[]): never {
  throw problem('invalid_batch', 400, 'The operations cannot be run; nothing was written', errors);
}

/** The operations, their shape and every reference checked before anything runs. */
async function readOperations(c: Context, db: Database, sent: unknown[]): Promise<Operation[]> {
  const errors: FieldError[] = [];
  const names = new Set<string>();
  const out: Operation[] = [];

  const check = (v: unknown, path: PropertyKey[]): void => {
    const name = refOf(v);
    if (name !== undefined && !names.has(name)) {
      errors.push(fieldError(path, `no earlier operation is named '${name}'`, 'unknown_ref'));
    }
  };

  for (const [i, raw] of sent.entries()) {
    const at = (...path: PropertyKey[]) => ['operations', i, ...path];
    if (!isObject(raw)) {
      errors.push(fieldError(at(), 'An operation is an object'));
      continue;
    }
    const { op, collection, as } = raw;
    if (typeof op !== 'string' || !Object.hasOwn(HANDLERS, op)) {
      errors.push(fieldError(at('op'), 'must be create, update, upsert or delete'));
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

    if (kind === 'update' || kind === 'delete') {
      if (typeof raw.id !== 'string' && refOf(raw.id) === undefined) {
        errors.push(fieldError(at('id'), 'is the id of the record'));
      }
      check(raw.id, at('id'));
    }
    const { on } = raw;
    if (
      kind === 'upsert' &&
      !(Array.isArray(on) && on.length > 0 && on.every((f) => typeof f === 'string'))
    ) {
      errors.push(fieldError(at('on'), 'lists the fields of a unique key'));
      continue;
    }

    // Asked before the fields are looked at: which of them are relations is not
    // told to a caller the write itself is about to refuse.
    const right = kind === 'upsert' ? 'create' : kind;
    const def = (await checkAccess(db, c.get('user'), collection, right))
      ? ((await DDLManager.getCollection(db, collection)) as CollectionDef | null)
      : null;
    if (def && bulkOnVirtual(def)) {
      errors.push(
        fieldError(at('collection'), 'is virtual: its source cannot undo a write', 'virtual'),
      );
    }
    const operation: Operation = {
      op: kind,
      collection,
      id: raw.id,
      ...(kind === 'upsert' ? { on: on as string[] } : {}),
      data: { ...(raw.data as Record<string, unknown> | undefined) },
      relations: normalizeFields(def).filter((f) => ['m2o', 'reference', 'm2m'].includes(f.type)),
    };
    eachId(operation, (v, path) => check(v, at('data', ...path)));

    // Named last: an operation does not refer to itself.
    if (as !== undefined && kind !== 'delete') {
      if (typeof as !== 'string' || as === '') errors.push(fieldError(at('as'), 'is a name'));
      else if (names.has(as)) errors.push(fieldError(at('as'), 'is used by an earlier operation'));
      else {
        names.add(as);
        operation.as = as;
      }
    }
    out.push(operation);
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
  /** The id each `as` stands for, known once its operation has written. */
  const ids = new Map<string, unknown>();
  const resolve = (v: unknown) => {
    const name = refOf(v);
    return name === undefined ? v : ids.get(name);
  };
  for (const [i, operation] of (await readOperations(c, db, sent)).entries()) {
    const { op, collection, on, as } = operation;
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
        id: String(resolve(operation.id) ?? ''),
        ...(on ? { on } : {}),
        body: async () => eachId(operation, resolve),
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
      throwAnswer(res.status, answer, placed(answer.errors, answer.detail ?? answer.error));
    }
    if (as) ids.set(as, answer.id ?? resolve(operation.id));
    results.push({ status: res.status, record: answer });
  }
  return c.json({ results });
}
