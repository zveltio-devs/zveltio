/**
 * One host for testing actions and jobs, in memory. It answers what the engine
 * answers from the extension's own files: the collections an action's manifest
 * entry lists, its input schema, a field's default, a page of 20. It does not
 * answer who may do what, row rules, or what the database works out: those need
 * the engine.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type {
  ActionHost,
  DataApiReadQuery,
  ExtensionAction,
  ExtensionJob,
  HostCollections,
  HostFile,
  JobHost,
  JobMailMessage,
  UpdateExpect,
} from '../extension/index.js';

export type TestRow = Record<string, unknown>;
type Schema = Record<string, unknown>;

interface Entry {
  name: string;
  input?: Schema;
  reads?: string[];
  writes?: string[];
  enqueues?: string[];
  calls?: string[];
  mail?: boolean;
  egress?: string[];
  egressSlots?: unknown[];
}
interface Field {
  name: string;
  type?: string;
  required?: boolean;
  unique?: boolean;
  defaultValue?: unknown;
}

/** An extension: its folder, and the functions its `actions.ts` and `jobs.ts` export. */
export interface TestExtension {
  /** Where `manifest.json` is: a path, or `new URL('..', import.meta.url)`. */
  dir: string | URL;
  actions?: Record<string, ExtensionAction>;
  jobs?: Record<string, ExtensionJob>;
}

export interface TestHostOptions extends TestExtension {
  /** The records there are before the test, by collection. */
  rows?: Record<string, TestRow[]>;
  /** The extensions whose actions it runs with `host.actions.run`, on the same records. */
  with?: TestExtension[];
  /** The tenant's zone; `UTC` without it. */
  timezone?: string;
  /** What `host.fetch` of a job with `egress` answers. */
  fetch?: JobHost['fetch'];
  /** Slot name → the authorities an operator bound to it, for `host.egress.slot`. */
  slots?: Record<string, string[]>;
  /** What `host.pdf.render` answers; the HTML's own bytes without it. */
  pdf?: (html: string) => Uint8Array | Promise<Uint8Array>;
  /** Runs before each write, where another request's write would land: change `rows` in it to test a race. */
  beforeWrite?: (write: {
    op: 'insert' | 'update' | 'delete';
    collection: string;
    id?: string;
    rows: (collection: string) => TestRow[];
  }) => void | Promise<void>;
}

export interface TestHost {
  /** Runs an action as its route does: the input is checked first, and a throw undoes what it wrote. */
  action(name: string, input?: unknown, options?: { files?: TestFiles }): Promise<unknown>;
  /** Runs a job, the same way. One with egress keeps what it wrote before it threw, as in the engine. */
  job(name: string, input?: unknown): Promise<void>;
  /** The records of a collection, as they are kept. */
  rows(collection: string): TestRow[];
  /** What was queued and has not run, oldest first. */
  readonly queued: { id: string; job: string; input: unknown }[];
  /** Runs what is queued, and what that queues. */
  runQueued(): Promise<void>;
  /** What jobs sent through `host.mail`. */
  readonly mail: JobMailMessage[];
  /** What was stored through `host.files.put`. */
  readonly stored: (HostFile & { bytes: Uint8Array })[];
  /** The ids of the files opened to the tenant through `host.files.share`. */
  readonly shared: string[];
}

/** `$files`: the stored files the caller hands an action. */
export interface TestFiles {
  read?: { id: string; name: string; contentType: string; bytes: Uint8Array }[];
  write?: { name: string; maxBytes: number };
}

/** One field's refusal; `pointer` is its place in what was sent, `/lines/0/price`. */
interface FieldError {
  pointer: string;
  detail: string;
  code: string;
}

/** What the data API refuses, as an action catches it: `status`, `code` and `errors`. */
export class TestDataRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly errors?: FieldError[],
  ) {
    super(message);
    this.name = 'TestDataRefusal';
  }
}

const SYSTEM = new Set(['id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'tenant_id']);
const NUMERIC = new Set(['number', 'decimal', 'money', 'integer', 'float']);
/** As the data API answers a stored number: a JSON number, or its digits as text where a double would lose one. */
const exactNumber = (v: string): number | string => {
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n)) return v;
  const plain = v.includes('.') ? v.replace(/\.?0+$/, '') : v;
  return plain.replace(/\D/g, '').replace(/^0+/, '').length <= 15 || String(n) === plain ? n : v;
};
const refuse = (status: number, code: string, message: string): never => {
  throw new TestDataRefusal(status, code, message);
};

/** As Postgres orders and compares: numbers by value, everything else as text. */
function compare(a: unknown, b: unknown): number {
  const text = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
  const [x, y] = [text(a), text(b)];
  const numbers =
    (typeof a === 'number' || typeof b === 'number') &&
    x.trim() !== '' &&
    y.trim() !== '' &&
    !Number.isNaN(Number(x)) &&
    !Number.isNaN(Number(y));
  if (numbers) return Number(x) - Number(y);
  return x < y ? -1 : x > y ? 1 : 0;
}

const like = (cell: unknown, v: unknown, how: 'includes' | 'startsWith' | 'endsWith') =>
  String(cell).toLowerCase()[how](String(v).toLowerCase());

/** The data API's operators. Each but `null` finds nothing where the cell is empty, `neq` too. */
const OPS: Record<string, (cell: unknown, value: unknown) => boolean> = {
  eq: (c, v) => compare(c, v) === 0,
  neq: (c, v) => compare(c, v) !== 0,
  lt: (c, v) => compare(c, v) < 0,
  lte: (c, v) => compare(c, v) <= 0,
  gt: (c, v) => compare(c, v) > 0,
  gte: (c, v) => compare(c, v) >= 0,
  like: (c, v) => like(c, v, 'includes'),
  ilike: (c, v) => like(c, v, 'includes'),
  contains: (c, v) => like(c, v, 'includes'),
  not_contains: (c, v) => !like(c, v, 'includes'),
  starts_with: (c, v) => like(c, v, 'startsWith'),
  ends_with: (c, v) => like(c, v, 'endsWith'),
  in: (c, v) => (Array.isArray(v) ? v : [v]).some((x) => compare(c, x) === 0),
  not_in: (c, v) => !(Array.isArray(v) ? v : [v]).some((x) => compare(c, x) === 0),
};
const EMPTY = new Set(['null', 'is_null']);
const FILLED = new Set(['not_null', 'is_not_null']);

function loadExtension({ dir, actions = {}, jobs = {} }: TestExtension) {
  const root = dir instanceof URL ? fileURLToPath(dir) : dir;
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as {
    name: string;
    actions?: Entry[];
    jobs?: Entry[];
  };
  const folder = join(root, 'schema/collections');
  const collections = (existsSync(folder) ? readdirSync(folder) : [])
    .filter((f) => f.endsWith('.json'))
    .map(
      (f) => JSON.parse(readFileSync(join(folder, f), 'utf8')) as { name: string; fields: Field[] },
    );
  const entries = (kind: 'actions' | 'jobs') =>
    new Map((manifest[kind] ?? []).map((e) => [e.name, e]));
  return {
    name: manifest.name,
    actions,
    jobs,
    collections,
    declared: { actions: entries('actions'), jobs: entries('jobs') },
  };
}
type Loaded = ReturnType<typeof loadExtension>;

/**
 * ```ts
 * const t = testHost({ dir: new URL('..', import.meta.url), actions, jobs });
 * const invoice = await t.action('createInvoice', { client_name: 'Ana', lines: [] });
 * expect(t.rows('invoices')).toHaveLength(1);
 * ```
 */
export function testHost(options: TestHostOptions): TestHost {
  const own = loadExtension(options);
  const others = new Map((options.with ?? []).map((e) => loadExtension(e)).map((e) => [e.name, e]));
  const fields = new Map(
    [own, ...others.values()].flatMap((e) => e.collections.map((c) => [c.name, c.fields] as const)),
  );
  let tables: Record<string, TestRow[]> = {};
  let queued: TestHost['queued'] = [];
  const mail: JobMailMessage[] = [];
  const stored: TestHost['stored'] = [];
  const shared: string[] = [];
  let made = 0;
  const newId = () => `00000000-0000-4000-8000-${String(++made).padStart(12, '0')}`;
  const table = (c: string): TestRow[] => {
    tables[c] ??= [];
    return tables[c];
  };

  /** Each new record a second after the last, so an order by date is one. */
  const now = () => new Date(Date.UTC(2026, 0, 1) + made * 1000).toISOString();
  const withDefaults = (collection: string, data: TestRow): TestRow => {
    const id = newId();
    const row: TestRow = { id, created_at: now(), updated_at: now() };
    for (const f of fields.get(collection) ?? []) row[f.name] = f.defaultValue ?? null;
    for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
    return structuredClone(row);
  };
  for (const [collection, rows] of Object.entries(options.rows ?? {}))
    for (const row of rows) table(collection).push(withDefaults(collection, row));

  /** A record as the data API answers it: a number given as text is a number. */
  const served = <T extends TestRow | null>(collection: string, row: T): T => {
    const out = structuredClone(row);
    if (out)
      for (const f of fields.get(collection) ?? [])
        if (NUMERIC.has(f.type ?? '') && typeof out[f.name] === 'string')
          (out as TestRow)[f.name] = exactNumber(out[f.name] as string);
    return out;
  };

  const known = (collection: string, field: string) => {
    const declared = fields.get(collection);
    return !declared || SYSTEM.has(field) || declared.some((f) => f.name === field);
  };

  function matches(collection: string, row: TestRow, filter: unknown): boolean {
    if (typeof filter !== 'object' || filter === null || Array.isArray(filter))
      return refuse(400, 'action_data_refused', "Malformed filter: 'filter' must be a JSON object");
    return Object.entries(filter).every(([field, condition]) => {
      if (field === '_and')
        return (condition as unknown[]).every((f) => matches(collection, row, f));
      if (field === '_or') return (condition as unknown[]).some((f) => matches(collection, row, f));
      if (field.includes('.'))
        throw new Error(
          `testHost does not follow a relation in a filter ("${field}"): test it on the engine`,
        );
      if (!known(collection, field))
        return refuse(400, 'action_data_refused', `Unknown filter field: '${field}'`);
      const plain = typeof condition !== 'object' || condition === null || Array.isArray(condition);
      const asked = plain ? { [Array.isArray(condition) ? 'in' : 'eq']: condition } : condition;
      return Object.entries(asked as TestRow).every(([op, value]) => {
        const empty = row[field] === null || row[field] === undefined;
        if (EMPTY.has(op)) return empty;
        if (FILLED.has(op)) return !empty;
        const test = Object.hasOwn(OPS, op) ? OPS[op] : undefined;
        if (!test)
          return refuse(
            400,
            'action_data_refused',
            `Unknown filter operator: '${op}' on '${field}'`,
          );
        if (value === null)
          return refuse(
            400,
            'action_data_refused',
            `Filter '${op}' on '${field}' is null; use {"null": true}`,
          );
        return !empty && test(row[field], value);
      });
    });
  }

  function list(collection: string, query: DataApiReadQuery = {}) {
    for (const part of ['search', 'cursor', 'expand'] as const)
      if (query[part]) throw new Error(`testHost does not answer '${part}': test it on the engine`);
    const {
      page = 1,
      limit = 20,
      sort = 'created_at',
      order = 'desc',
      count,
      fields: only,
    } = query;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      refuse(400, 'action_data_refused', `limit must be 1 to 500, not ${limit}`);
    if (!known(collection, sort))
      refuse(400, 'action_data_refused', `Unknown sort field: '${sort}'`);
    const filter =
      typeof query.filter === 'string' ? JSON.parse(query.filter) : (query.filter ?? {});
    // Even with no record to try it on, a filter the engine refuses is refused.
    matches(collection, {}, filter);
    const up = order === 'asc' ? 1 : -1;
    const found = table(collection)
      .filter((r) => matches(collection, r, filter))
      .sort((a, b) => {
        const [x, y] = [a[sort] ?? null, b[sort] ?? null];
        // An empty value is the greatest, as in Postgres.
        const by =
          x === null || y === null ? Number(x === null) - Number(y === null) : compare(x, y);
        return up * (by || compare(a.id, b.id));
      });
    const from = (page - 1) * limit;
    const more = found.length > from + limit;
    const names = only?.split(',').map((n) => n.trim());
    const records = found
      .slice(from, from + limit)
      .map((r) => served(collection, r))
      .map((r) => (names ? Object.fromEntries(['id', ...names].map((n) => [n, r[n]])) : r));
    return {
      records,
      pagination: {
        total: count === 'none' && more ? undefined : found.length,
        page,
        limit,
        pages: count === 'none' && more ? undefined : Math.ceil(found.length / limit),
      },
      // Present as in the engine; following it is the engine's.
      next_cursor: more ? 'more' : null,
    };
  }

  function check(collection: string, row: TestRow, sent: TestRow) {
    const errors: FieldError[] = [];
    for (const k of Object.keys(sent))
      if (sent[k] !== undefined && !known(collection, k))
        errors.push({ pointer: `/${k}`, detail: 'unknown field', code: 'unknown_field' });
    for (const f of fields.get(collection) ?? [])
      if (f.required && (row[f.name] === null || row[f.name] === undefined))
        errors.push({ pointer: `/${f.name}`, detail: 'required', code: 'required' });
    if (errors.length)
      throw new TestDataRefusal(
        422,
        'action_data_refused',
        `${collection}: ${errors.map((e) => `${e.pointer} ${e.detail}`).join(', ')}`,
        errors,
      );
    for (const f of fields.get(collection) ?? []) {
      const taken = (r: TestRow) => r.id !== row.id && compare(r[f.name], row[f.name]) === 0;
      if (
        f.unique &&
        row[f.name] !== null &&
        row[f.name] !== undefined &&
        table(collection).some(taken)
      )
        refuse(409, 'unique_violation', `A record with this ${f.name} already exists.`);
    }
  }

  function collections(what: string, def: Entry): HostCollections {
    const declared = (kind: 'reads' | 'writes', collection: string) => {
      if (def[kind]?.includes(collection) || def[kind]?.includes('*')) return;
      throw new Error(
        `${what} reached collection "${collection}", which its manifest does not list in ${kind}`,
      );
    };
    const before = (op: 'insert' | 'update' | 'delete', collection: string, id?: string) =>
      options.beforeWrite?.({ op, collection, id, rows: table });
    const find = (collection: string, id: string): TestRow =>
      table(collection).find((r) => r.id === id) ?? refuse(404, 'not_found', 'Record not found');
    return {
      read: async (c, id) => {
        declared('reads', c);
        return served(c, table(c).find((r) => r.id === id) ?? null) as never;
      },
      list: async (c, query) => {
        declared('reads', c);
        return list(c, query) as never;
      },
      insert: async (c, data) => {
        declared('writes', c);
        await before('insert', c);
        const row = withDefaults(c, data);
        check(c, row, data);
        table(c).push(row);
        return served(c, row);
      },
      update: async (c, id, data, o) => {
        declared('writes', c);
        await before('update', c, id);
        const row = find(c, id);
        for (const [field, allowed] of Object.entries((o?.expect ?? {}) as UpdateExpect)) {
          const held = (v: unknown) =>
            v === null ? (row[field] ?? null) === null : String(row[field]) === String(v);
          if (!allowed.some(held))
            refuse(
              409,
              'precondition_failed',
              `The record's "${field}" is not what the update expects`,
            );
        }
        const sent = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
        const next = structuredClone({ ...row, ...sent, updated_at: now() });
        check(c, next, data);
        Object.assign(row, next);
        return served(c, row);
      },
      delete: async (c, id) => {
        declared('writes', c);
        await before('delete', c, id);
        const row = find(c, id);
        tables[c] = table(c).filter((r) => r !== row);
      },
    };
  }

  /** The input as its schema lets it through, defaults filled in. */
  function parsed(what: string, def: Entry, input: unknown): unknown {
    if (!def.input) return input;
    const r = z
      .fromJSONSchema(def.input as Parameters<typeof z.fromJSONSchema>[0])
      .safeParse(input);
    if (r.success) return r.data;
    const errors = r.error.issues.map((i) => ({
      pointer: i.path.map((k) => `/${String(k)}`).join(''),
      detail: i.message,
      code: String(i.code),
    }));
    throw new TestDataRefusal(
      400,
      'invalid_input',
      `${what}: ${errors.map((e) => `${e.pointer} ${e.detail}`).join(', ')}`,
      errors,
    );
  }

  const pdf = {
    render: async (html: string) => (await options.pdf?.(html)) ?? new TextEncoder().encode(html),
  };
  const timezone = options.timezone ?? 'UTC';
  const notGranted = () => refuse(403, 'file_not_granted', 'The request handed no such file');

  function files(granted?: TestFiles): NonNullable<ActionHost['files']> {
    let put = false;
    return {
      read: async (id) => {
        const f = granted?.read?.find((x) => x.id === id) ?? notGranted();
        return { ...f, size: f.bytes.length };
      },
      share: async (id) => {
        const { bytes, ...f } = granted?.read?.find((x) => x.id === id) ?? notGranted();
        shared.push(id);
        return { ...f, size: bytes.length };
      },
      put: async (bytes, o) => {
        const grant = granted?.write ?? notGranted();
        if (put) refuse(409, 'file_already_put', 'One file a request');
        if (bytes.length > grant.maxBytes)
          refuse(413, 'file_too_large', `Over ${grant.maxBytes} bytes`);
        put = true;
        const file = {
          id: newId(),
          name: grant.name,
          contentType: o?.contentType ?? 'application/octet-stream',
          size: bytes.length,
        };
        stored.push({ ...file, bytes });
        return file;
      },
    };
  }

  function pair<T>(ext: Loaded, kind: 'actions' | 'jobs', name: string): { def: Entry; run: T } {
    const def = ext.declared[kind].get(name);
    if (!def)
      throw new Error(`${ext.name}: the manifest declares no ${kind.slice(0, -1)} "${name}"`);
    const run = ext[kind][name] as T | undefined;
    if (!run) throw new Error(`${ext.name}: testHost was given no function for "${name}"`);
    return { def, run };
  }

  /** `host.enqueue` of an action or a job, held to its manifest entry. */
  const enqueue =
    (ext: Loaded, what: string, def: Entry) =>
    async (job: string, jobInput: unknown): Promise<string> => {
      if (!def.enqueues?.includes(job))
        throw new Error(
          `${what} could not enqueue job "${job}": its manifest does not list it in enqueues`,
        );
      const target = ext.declared.jobs.get(job);
      if (!target)
        throw new Error(
          `${what} could not enqueue job "${job}": the manifest declares no such job`,
        );
      const id = newId();
      queued.push({ id, job, input: structuredClone(parsed(`job "${job}"`, target, jobInput)) });
      return id;
    };

  async function runAction(
    ext: Loaded,
    name: string,
    input: unknown,
    called: boolean,
    handed?: TestFiles,
  ) {
    const { def, run } = pair<ExtensionAction>(ext, 'actions', name);
    const what = `action "${name}"`;
    const host: ActionHost = {
      timezone,
      pdf,
      collections: collections(what, def),
      files: files(handed),
      enqueue: enqueue(ext, what, def),
      actions: {
        run: async (extension, action, otherInput) => {
          const call = `${extension}.${action}`;
          if (called)
            throw new Error(`${what} was itself run by another action, and cannot run "${call}"`);
          if (!def.calls?.includes(call))
            throw new Error(`${what} ran "${call}", which its manifest does not list in calls`);
          const target = others.get(extension);
          if (!target) return refuse(404, 'not_found', `No action "${call}" is available.`);
          return runAction(target, action, otherInput, true);
        },
      },
    };
    return run(parsed(what, def, input), host);
  }

  async function runJob(name: string, input: unknown): Promise<void> {
    const { def, run } = pair<ExtensionJob>(own, 'jobs', name);
    const what = `job "${name}"`;
    const outward = !!(def.egress?.length || def.egressSlots?.length);
    const host: JobHost = {
      timezone,
      pdf,
      collections: collections(what, def),
      mail: {
        send: async (message) => {
          if (!def.mail) throw new Error('this job does not declare "mail"');
          mail.push(message);
        },
      },
      enqueue: enqueue(own, what, def),
      ...(outward && {
        fetch:
          options.fetch ??
          (async (to) => {
            throw new Error(`testHost was given no fetch, and ${what} asked for ${String(to)}`);
          }),
        egress: { slot: async (slot: string) => options.slots?.[slot] ?? [] },
      }),
    };
    await run(parsed(what, def, input), host);
  }

  /** What a throw undoes: the records and the queue, as the transaction's end does. */
  async function undone<T>(work: () => Promise<T>): Promise<T> {
    const before = structuredClone(tables);
    const queue = [...queued];
    const files = stored.length;
    const opened = shared.length;
    try {
      return await work();
    } catch (err) {
      tables = before;
      queued = queue;
      stored.length = files;
      shared.length = opened;
      throw err;
    }
  }

  const job = (name: string, input: unknown = {}) => {
    const def = own.declared.jobs.get(name);
    // No transaction of its own, as in the engine: what it did before a throw stays.
    const outward = !!(def?.egress?.length || def?.egressSlots?.length || def?.mail);
    return outward ? runJob(name, input) : undone(() => runJob(name, input));
  };

  return {
    action: (name, input = {}, o) => undone(() => runAction(own, name, input, false, o?.files)),
    job,
    rows: table,
    get queued() {
      return queued;
    },
    async runQueued() {
      for (let next = queued.shift(); next; next = queued.shift()) await job(next.job, next.input);
    },
    mail,
    stored,
    shared,
  };
}
