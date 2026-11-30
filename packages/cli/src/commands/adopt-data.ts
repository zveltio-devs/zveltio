import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  type Introspection,
  type Plan,
  type SrcColumn,
  type SrcFk,
  type SrcTable,
  readPostgres,
  readSqlite,
  unacceptedChanges,
} from './adopt.js';

/**
 * `zveltio adopt data` (ADR 0054 slice 3b1): copy the rows of the adopted
 * tables into their collections through the bulk data API, as the key's issuer.
 * A key map (`byod_key_map`, declared by developer/byod 2.1.0) holds
 * source key -> new record id, so a re-run copies nothing twice and foreign keys
 * resolve. Batches are all or nothing (ADR 0044); the source is read only.
 */

const KEY_MAP = 'byod_key_map';

// ── Pure parts ──────────────────────────────────────────────────────────────

export interface Col {
  name: string;
  ftype: string;
  sourceType: string;
  required: boolean;
  /** m2o: the target collection and the source column of the target it points at. */
  ref?: { target: string; refCol: string };
  deferred?: boolean;
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** The key of a source value in the key map (and of a foreign-key value). */
export function keyText(v: unknown): string {
  return v instanceof Uint8Array ? Buffer.from(v).toString('hex') : String(v);
}

/**
 * PostgreSQL: the SELECT expression that yields the value exactly. Everything
 * is read as text (no driver float/time-zone conversion); the cases that need
 * another form are named here.
 */
export function pgSelectExpr(col: string, ftype: string, sourceType: string): string {
  const c = q(col);
  if (ftype === 'bytea') return `replace(encode(${c}::bytea, 'base64'), E'\\n', '')`; // encode wraps at 76 chars
  if (ftype === 'json' || ftype === 'tags') return `to_json(${c})::text`;
  if (sourceType.startsWith('money')) return `${c}::numeric::text`;
  // char(n)::text drops the padding; the JSON form keeps it.
  if (sourceType.startsWith('character(') || sourceType === 'character')
    return `(to_json(${c}) #>> '{}')`;
  return `${c}::text`;
}

/** PostgreSQL text -> the value the engine's field type accepts. Throws on a value that does not fit. */
export function convertPg(raw: string | null, ftype: string, sourceType: string): unknown {
  if (raw === null || raw === undefined) return null;
  switch (ftype) {
    case 'smallint':
    case 'real':
    case 'float':
      return Number(raw);
    case 'boolean':
      return raw === 'true';
    case 'json':
    case 'tags':
      return JSON.parse(raw);
    case 'location': {
      const m = /^\(([^,]+),([^)]+)\)$/.exec(raw);
      if (!m) throw new Error(`not a point: ${raw}`);
      return { lat: Number(m[2]), lng: Number(m[1]) };
    }
    case 'datetime':
      // No zone in the source: read as UTC (stated in the report).
      return sourceType.startsWith('timestamp without') && /^\d/.test(raw) ? `${raw}+00` : raw;
    default:
      // integer (int8 stays a string until the engine proves it safe), decimal, bytea, text, ...
      return raw;
  }
}

/** SQLite value (bun:sqlite safeIntegers: integers are bigint) -> field value, checked per row. */
export function convertSqlite(v: unknown, ftype: string): unknown {
  if (v === null || v === undefined) return null;
  const bad = (why: string): never => {
    throw new Error(`${why} for a ${ftype} field: ${typeof v === 'object' ? 'blob' : String(v)}`);
  };
  const isStr = typeof v === 'string';
  switch (ftype) {
    case 'integer':
    case 'smallint': {
      let s: string | null = null;
      if (typeof v === 'bigint') s = v.toString();
      else if (typeof v === 'number' && Number.isInteger(v)) s = String(v);
      else if (isStr && /^-?\d+$/.test(v)) s = v;
      if (s === null) return bad('not an integer');
      return ftype === 'smallint' ? Number(s) : s;
    }
    case 'float':
    case 'real': {
      if (typeof v === 'number') return v;
      if (typeof v === 'bigint') return Number(v);
      if (isStr && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
      return bad('not a number');
    }
    case 'decimal':
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'number') return String(v);
      if (isStr && /^-?\d+(\.\d+)?$/.test(v)) return v;
      return bad('not a decimal');
    case 'boolean':
      if (v === 0n || v === 0) return false;
      if (v === 1n || v === 1) return true;
      return bad('not 0 or 1');
    case 'datetime':
    case 'date':
      return isStr ? v : bad('not a text date');
    case 'bytea':
      return v instanceof Uint8Array ? Buffer.from(v).toString('base64') : bad('not a blob');
    case 'json':
    case 'tags':
      if (!isStr) return bad('not JSON text');
      try {
        return JSON.parse(v);
      } catch {
        return bad('not JSON text');
      }
    default:
      if (v instanceof Uint8Array) return bad('blob');
      return isStr ? v : String(v);
  }
}

/**
 * Tables in foreign-key order (a target before its referrers). A reference to
 * itself, or one that closes a cycle, is deferred: inserted null, patched after.
 * Keys of `deferred` are `table.field`.
 */
export function copyOrder(deps: Map<string, { field: string; target: string }[]>): {
  order: string[];
  deferred: Set<string>;
} {
  const order: string[] = [];
  const deferred = new Set<string>();
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (t: string) => {
    state.set(t, 'visiting');
    for (const d of deps.get(t) ?? []) {
      if (d.target === t || state.get(d.target) === 'visiting') deferred.add(`${t}.${d.field}`);
      else if (!state.has(d.target)) visit(d.target);
    }
    state.set(t, 'done');
    order.push(t);
  };
  for (const t of [...deps.keys()].sort()) if (!state.has(t)) visit(t);
  return { order, deferred };
}

// ── Source readers (read only) ──────────────────────────────────────────────

interface SrcRow {
  key: string;
  /** The key as the keyset comparison wants it. */
  raw: unknown;
  vals: unknown[];
}
interface Src {
  page(table: SrcTable, cols: Col[], after: unknown, limit: number): Promise<SrcRow[]>;
  /** (column text, primary key text) of every row with the column set. */
  pairs(table: SrcTable, col: string): Promise<Map<string, string>>;
}

function pgSource(tx: Bun.SQL, schema: string): Src {
  const from = (t: SrcTable) => `${q(schema)}.${q(t.name)}`;
  return {
    async page(t, cols, after, limit) {
      const pk = q(t.pk[0]);
      const pkType = t.columns.find((c) => c.name === t.pk[0])!.sourceType;
      const sel = [
        `${pk}::text AS k`,
        ...cols.map((c, i) => `${pgSelectExpr(c.name, c.ftype, c.sourceType)} AS c${i}`),
      ].join(', ');
      const where = after === null ? '' : `WHERE ${pk} > $1::${pkType}`;
      const rows = (await tx.unsafe(
        `SELECT ${sel} FROM ${from(t)} ${where} ORDER BY ${pk} LIMIT ${limit}`,
        after === null ? [] : [after],
      )) as Record<string, string | null>[];
      return rows.map((r) => ({
        key: r.k as string,
        raw: r.k,
        vals: cols.map((c, i) => convertPg(r[`c${i}`], c.ftype, c.sourceType)),
      }));
    },
    async pairs(t, col) {
      const rows = (await tx.unsafe(
        `SELECT ${q(col)}::text AS a, ${q(t.pk[0])}::text AS b FROM ${from(t)} WHERE ${q(col)} IS NOT NULL`,
      )) as { a: string; b: string }[];
      return new Map(rows.map((r) => [r.a, r.b]));
    },
  };
}

function sqliteSource(db: Database): Src {
  return {
    async page(t, cols, after, limit) {
      const pk = q(t.pk[0]);
      const sql = `SELECT ${[pk, ...cols.map((c) => q(c.name))].join(', ')} FROM ${q(t.name)} ${
        after === null ? '' : `WHERE ${pk} > ?`
      } ORDER BY ${pk} LIMIT ${limit}`;
      const rows = db.query(sql).values(...(after === null ? [] : [after as never])) as unknown[][];
      return rows.map((r) => ({
        key: keyText(r[0]),
        raw: r[0],
        vals: cols.map((c, i) => (c.ref ? keyOrNull(r[i + 1]) : convertSqlite(r[i + 1], c.ftype))),
      }));
    },
    async pairs(t, col) {
      const rows = db
        .query(`SELECT ${q(col)}, ${q(t.pk[0])} FROM ${q(t.name)} WHERE ${q(col)} IS NOT NULL`)
        .values() as unknown[][];
      return new Map(rows.map((r) => [keyText(r[0]), keyText(r[1])]));
    },
  };
}
const keyOrNull = (v: unknown) => (v === null || v === undefined ? null : keyText(v));

// ── HTTP ────────────────────────────────────────────────────────────────────

/** The parts of the engine's JSON answers this command reads. */
interface Answer {
  detail?: string;
  error?: string;
  code?: string;
  records?: { id: string; source_key: string; record_id: string }[];
  errors?: { index: number; errors: string[] }[];
}
interface Reply {
  status: number;
  json: Answer | null;
  text: string;
}
type Call = (method: string, path: string, body?: unknown) => Promise<Reply>;

function makeCall(url: string, key: string, tenant?: string): Call {
  return async (method, path, body) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(tenant ? { 'x-tenant-slug': tenant } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Answer | null = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };
}
const why = (r: Reply) =>
  `${r.status} ${r.json?.detail ?? r.json?.error ?? r.text.slice(0, 200)}`.trim();

// ── The run ─────────────────────────────────────────────────────────────────

interface Job {
  table: SrcTable;
  cols: Col[];
}
interface TableReport {
  table: string;
  copied: number;
  skipped: number;
  refused: string[];
  patched: number;
  notes: string[];
  failed: boolean;
}
interface Pending {
  collection: string;
  id: string;
  field: string;
  target: string;
  targetKey: string;
  srcKey: string;
}
interface Opts {
  call: Call;
  src: Src;
  jobs: Job[];
  batch: number;
  log: (s: string) => void;
}

interface CollFile {
  name: string;
  fields: {
    name: string;
    type: string;
    required?: boolean;
    options?: { related_collection?: string };
  }[];
}

function buildJobs(
  intro: Introspection,
  files: Map<string, CollFile>,
): { jobs: Job[]; pre: TableReport[] } {
  const byName = new Map(intro.tables.map((t) => [t.name, t]));
  const pre: TableReport[] = [];
  const jobs: Job[] = [];
  for (const [name, file] of files) {
    const table = byName.get(name);
    if (!table) continue; // a file for a table the source does not have: nothing to copy
    const rep = report(name);
    if (table.pk.length !== 1) {
      rep.notes.push(
        `no single-column primary key (${table.pk.join(', ') || 'none'}): rows not copied`,
      );
      rep.failed = true;
      pre.push(rep);
      continue;
    }
    const cols: Col[] = [];
    for (const f of file.fields) {
      const sc: SrcColumn | undefined = table.columns.find((c) => c.name === f.name);
      if (!sc || sc.generated) continue;
      const col: Col = {
        name: f.name,
        ftype: f.type,
        sourceType: sc.sourceType,
        required: Boolean(f.required),
      };
      if (f.type === 'm2o') {
        const fk: SrcFk | undefined = table.fks.find(
          (k) => k.cols.length === 1 && k.cols[0] === f.name,
        );
        const target = byName.get(fk?.refTable ?? '');
        if (!fk || !target || !files.has(target.name)) {
          rep.notes.push(`${f.name}: no foreign key to an adopted table in the source: not copied`);
          continue;
        }
        col.ref = { target: target.name, refCol: fk.refCols[0] || target.pk[0] };
      }
      cols.push(col);
    }
    jobs.push({ table, cols });
    pre.push(rep);
  }
  return { jobs, pre };
}

const report = (table: string): TableReport => ({
  table,
  copied: 0,
  skipped: 0,
  refused: [],
  patched: 0,
  notes: [],
  failed: false,
});

export async function runAdoptData(o: Opts, pre: TableReport[] = []): Promise<TableReport[]> {
  const reports = new Map(pre.map((r) => [r.table, r]));
  const keymaps = new Map<string, Map<string, string>>();
  const pendings: Pending[] = [];

  const loadKeymap = async (collection: string): Promise<Map<string, string>> => {
    const have = keymaps.get(collection);
    if (have) return have;
    const m = new Map<string, string>();
    for (let page = 1; ; page++) {
      const p = new URLSearchParams({
        'collection[eq]': collection,
        limit: '500',
        page: String(page),
        sort: 'source_key',
        order: 'asc',
        count: 'none',
      });
      const r = await o.call('GET', `/api/data/${KEY_MAP}?${p}`);
      if (r.status !== 200) throw new Error(`cannot read the key map: ${why(r)}`);
      const recs = r.json?.records ?? [];
      for (const x of recs) m.set(x.source_key, x.record_id);
      if (recs.length < 500) break;
    }
    keymaps.set(collection, m);
    return m;
  };

  // Order and deferral.
  const jobBy = new Map(o.jobs.map((j) => [j.table.name, j]));
  const deps = new Map<string, { field: string; target: string }[]>();
  for (const j of o.jobs)
    deps.set(
      j.table.name,
      j.cols
        .filter((c) => c.ref && jobBy.has(c.ref.target))
        .map((c) => ({ field: c.name, target: c.ref!.target })),
    );
  const { order, deferred } = copyOrder(deps);

  for (const name of order) {
    const job = jobBy.get(name)!;
    const rep = reports.get(name) ?? report(name);
    reports.set(name, rep);
    for (const c of job.cols) c.deferred = deferred.has(`${name}.${c.name}`);
    const stuck = job.cols.find((c) => c.deferred && c.required);
    if (stuck) {
      rep.notes.push(
        `${stuck.name} is required and refers to itself or a cycle: it cannot be deferred, table not copied`,
      );
      rep.failed = true;
      continue;
    }
    const dead = job.cols.find((c) => c.ref && !c.deferred && reports.get(c.ref.target)?.failed);
    if (dead) {
      rep.notes.push(
        `depends on ${dead.ref!.target}, which was not fully copied: table not copied`,
      );
      rep.failed = true;
      continue;
    }
    try {
      await copyTable(job, rep);
    } catch (e) {
      rep.notes.push(e instanceof Error ? e.message : String(e));
      rep.failed = true;
    }
  }

  // Deferred references, now that every target is loaded.
  const byColl = new Map<string, Map<string, Record<string, unknown>>>();
  for (const p of pendings) {
    const rid = keymaps.get(p.target)?.get(p.targetKey);
    const rep = reports.get(p.collection)!;
    if (!rid) {
      rep.refused.push(
        `${p.srcKey}: ${p.field} = ${p.targetKey} has no mapping in ${p.target}; left null`,
      );
      continue;
    }
    const recs = byColl.get(p.collection) ?? new Map();
    byColl.set(p.collection, recs);
    recs.set(p.id, { ...(recs.get(p.id) ?? { id: p.id }), [p.field]: rid });
  }
  for (const [collection, recs] of byColl) {
    const rep = reports.get(collection)!;
    const all = [...recs.values()];
    for (let i = 0; i < all.length; i += o.batch) {
      const chunk = all.slice(i, i + o.batch);
      const r = await o.call('PATCH', `/api/data/${collection}/bulk`, { records: chunk });
      if (r.status === 200 || r.status === 201) rep.patched += chunk.length;
      else {
        rep.notes.push(`deferred patch refused for ${chunk.length} row(s): ${why(r)}`);
        rep.failed = true;
      }
    }
  }
  return [...reports.values()];

  async function copyTable(job: Job, rep: TableReport) {
    const { table, cols } = job;
    const coll = table.name;
    const mapped = await loadKeymap(coll);
    // A reference to a non-primary column: the source's (value -> key) of the target.
    const viaCol = new Map<string, Map<string, string>>();
    for (const c of cols) {
      if (!c.ref || c.deferred) continue;
      const t = jobBy.get(c.ref.target)!.table;
      await loadKeymap(c.ref.target);
      if (c.ref.refCol !== t.pk[0]) viaCol.set(c.name, await o.src.pairs(t, c.ref.refCol));
    }
    const targetKey = (c: Col, v: string) => (viaCol.has(c.name) ? viaCol.get(c.name)!.get(v) : v);

    let after: unknown = null;
    for (;;) {
      const rows = await o.src.page(table, cols, after, o.batch);
      if (!rows.length) break;
      after = rows[rows.length - 1].raw;
      const fresh = rows.filter((r) => !mapped.has(r.key));
      rep.skipped += rows.length - fresh.length;
      if (fresh.length && !(await writeBatch(fresh))) break;
      if (rows.length < o.batch) break;
    }
    if (rep.refused.length || rep.failed) rep.failed = true;

    async function writeBatch(rows: SrcRow[]): Promise<boolean> {
      const records: Record<string, unknown>[] = [];
      const later: Omit<Pending, 'id'>[][] = [];
      const errors: string[] = [];
      for (const r of rows) {
        const rec: Record<string, unknown> = {};
        const defer: Omit<Pending, 'id'>[] = [];
        cols.forEach((c, i) => {
          const v = r.vals[i];
          if (!c.ref || v === null) {
            rec[c.name] = v;
            return;
          }
          const tk = targetKey(c, v as string);
          if (c.deferred) {
            rec[c.name] = null;
            defer.push({
              collection: coll,
              field: c.name,
              target: c.ref.target,
              targetKey: tk ?? String(v),
              srcKey: r.key,
            });
            return;
          }
          const rid = tk === undefined ? undefined : keymaps.get(c.ref.target)?.get(tk);
          if (rid === undefined)
            errors.push(`${r.key}: ${c.name} = ${v} has no mapping in ${c.ref.target}`);
          else rec[c.name] = rid;
        });
        records.push(rec);
        later.push(defer);
      }
      if (errors.length) {
        rep.refused.push(...errors);
        return false;
      }
      const made = await o.call('POST', `/api/data/${coll}/bulk`, { records });
      if (made.status === 422 && made.json?.code === 'bulk_refused') {
        for (const e of made.json.errors ?? [])
          rep.refused.push(`${rows[e.index]?.key ?? `#${e.index}`}: ${e.errors.join('; ')}`);
        return false;
      }
      if (made.status !== 201 || made.json?.records?.length !== rows.length) {
        rep.notes.push(`batch refused: ${why(made)}`);
        rep.failed = true;
        return false;
      }
      const ids = (made.json?.records ?? []).map((x) => x.id);
      // ponytail: a crash between this write and the key map below leaves rows a
      // re-run would copy again; and a crash before the deferred patches leaves
      // their fields null (a re-run skips mapped rows). Upgrade: a per-run journal.
      const km = await o.call('POST', `/api/data/${KEY_MAP}/bulk`, {
        records: rows.map((r, i) => ({ collection: coll, source_key: r.key, record_id: ids[i] })),
      });
      if (km.status !== 201) {
        const del = await o.call('DELETE', `/api/data/${coll}/bulk`, { ids });
        rep.notes.push(
          `key map write failed (${why(km)}); ${
            del.status === 200
              ? 'the batch was removed again'
              : `the batch could NOT be removed (${why(del)}); delete these ids from ${coll}: ${ids.join(', ')}`
          }`,
        );
        rep.failed = true;
        return false;
      }
      rows.forEach((r, i) => {
        mapped.set(r.key, ids[i]);
        for (const d of later[i]) pendings.push({ ...d, id: ids[i] });
      });
      rep.copied += rows.length;
      return true;
    }
  }
}

function printReport(reports: TableReport[], usedUtc: boolean, log: (s: string) => void) {
  for (const r of reports) {
    log(
      `${r.table}: copied ${r.copied}, skipped (already mapped) ${r.skipped}, refused ${r.refused.length}, deferred patches ${r.patched}`,
    );
    for (const n of r.notes) log(`  ${n}`);
    for (const x of r.refused.slice(0, 50)) log(`  refused ${x}`);
    if (r.refused.length > 50) log(`  ... ${r.refused.length - 50} more`);
  }
  if (usedUtc) log('timestamp without time zone values were read as UTC.');
}

export async function adoptDataCommand(opts: {
  source?: string;
  schema?: string;
  out?: string;
  url?: string;
  tenant?: string;
  batch?: string | number;
}) {
  const fail = (m: string): never => {
    console.error(m);
    process.exit(1);
  };
  const out = opts.out || './adopt';
  const source = opts.source || process.env.ZVELTIO_ADOPT_SOURCE || '';
  if (!source)
    fail('adopt data needs --source <postgres://… | sqlite:<path>>, or ZVELTIO_ADOPT_SOURCE');
  const batch = Number(opts.batch ?? 100);
  if (!Number.isInteger(batch) || batch < 1 || batch > 500) fail('--batch must be 1..500');
  const planPath = join(out, 'plan.json');
  if (!existsSync(planPath))
    fail(`No ${planPath}: run \`zveltio adopt plan\` and \`adopt schema\` first.`);
  const refused = unacceptedChanges(JSON.parse(readFileSync(planPath, 'utf8')) as Plan);
  if (refused.length) {
    console.error('These columns change type and are not accepted; nothing was copied:');
    for (const r of refused) console.error(`  ${r}`);
    fail(`Set "accepted": true on each in ${planPath} to allow them.`);
  }
  const dir = join(out, 'schema', 'collections');
  if (!existsSync(dir)) fail(`No ${dir}: run \`zveltio adopt plan\` first.`);
  const files = new Map<string, CollFile>();
  for (const f of readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    files.set(j.name, j);
  }

  const url = opts.url || process.env.ZVELTIO_URL || 'http://localhost:3000';
  const call = makeCall(url, process.env.ZVELTIO_API_KEY || '', opts.tenant);
  // Before any write: the key map must exist.
  const probe = await call('GET', `/api/data/${KEY_MAP}?limit=1`);
  if (probe.status === 404)
    fail(`The ${KEY_MAP} collection does not exist: install developer/byod 2.1.0 or later.`);
  if (probe.status !== 200) fail(`Cannot read ${KEY_MAP}: ${why(probe)}`);

  const isPg = /^postgres(ql)?:\/\//i.test(source);
  const schema = opts.schema || 'public';
  let reports: TableReport[] = [];
  let usedUtc = false;
  try {
    const intro = isPg
      ? await readPostgres(source, schema)
      : readSqlite(source.replace(/^sqlite:(\/\/)?/i, ''));
    const { jobs, pre } = buildJobs(intro, files);
    usedUtc = jobs.some((j) =>
      j.cols.some(
        (c) =>
          c.ftype === 'datetime' &&
          j.table.columns
            .find((x) => x.name === c.name)
            ?.sourceType.startsWith('timestamp without'),
      ),
    );
    const run = (src: Src) => runAdoptData({ call, src, jobs, batch, log: console.log }, pre);
    if (isPg) {
      const root = new Bun.SQL(source);
      try {
        reports = await root.begin('read only', (tx) => run(pgSource(tx, schema)));
      } finally {
        await root.close();
      }
    } else {
      const db = new Database(source.replace(/^sqlite:(\/\/)?/i, ''), {
        readonly: true,
        safeIntegers: true,
      });
      try {
        reports = await run(sqliteSource(db));
      } finally {
        db.close();
      }
    }
  } catch (e) {
    // A PostgreSQL error can carry the host or the DSN: print its code only.
    const m = isPg
      ? String((e as { code?: string })?.code ?? (e as Error)?.name ?? 'error')
      : e instanceof Error
        ? e.message
        : String(e);
    fail(`adopt data failed${isPg ? ' (PostgreSQL)' : ''}: ${m}`);
  }
  printReport(reports, usedUtc, console.log);
  if (reports.some((r) => r.failed || r.refused.length)) process.exit(1);
}
