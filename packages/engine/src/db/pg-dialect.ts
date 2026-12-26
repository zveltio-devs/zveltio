/**
 * A second Kysely dialect over node-postgres (`pg`), selected with
 * `ZVELTIO_DB_DRIVER=pg`. Bun stays the runtime; this hedges the DRIVER.
 *
 * `Bun.SQL` is young, and the engine carries workarounds for it (a C++ throw
 * that escapes `await`, `connection must be a PostgresSQLConnection`, plans
 * that go stale after an ALTER). `pg` is already installed — pg-boss runs on it
 * — and runs on Bun, so an operator who meets a driver defect can switch
 * without waiting for upstream, and CI runs the harness on both.
 *
 * Switching must not change what lands in the database, so this answers like
 * `BunSqlDialect` wherever a caller or a stored byte could tell them apart:
 *
 *   - **Parameters bound to `json`/`jsonb` are JSON-encoded** — a string
 *     becomes a JSON string — as `BunSqlDialect` binds them. `pg` sends a
 *     string as it is, so the same statement stored a different value, or
 *     failed to parse it. The types are asked once per statement text
 *     (`paramTypes`, shared with `BunSqlDialect`), cached, and only for
 *     statements that bind a string or an object.
 *   - **Arrays are bound as `BunSqlDialect` binds them**: a Postgres array
 *     literal, built the same way.
 *   - **A failed statement carries its SQLSTATE on `errno`**, as `Bun.SQL`
 *     reports it; the engine reads `errno` first.
 *   - **Waiting for a connection is bounded** (`DB_ACQUIRE_TIMEOUT_MS`) and
 *     answers `PoolBusyError`.
 *   - **The primary database registers a raw pool** for the worker-extension
 *     SQL bridge, which reserves a connection and runs `unsafe(sql, params)`.
 *
 * `recycleActivePool` replaces the pool, as it does `Bun.SQL`'s. Not for plans:
 * `pg` sends unnamed statements, so none goes stale after a migration. For what
 * a connection reads once, when it opens: the database's settings. The boot
 * resets a stored `zveltio.fail_closed_tenant = 'off'` and then recycles; a
 * connection opened before that kept 'off', and served contextless queries the
 * default tenant's rows (DR-03). The parameter-type cache goes with it.
 */
import pg from 'pg';
import {
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
  type TransactionSettings,
} from 'kysely';
import {
  PoolBusyError,
  type RawPool,
  clearParamTypeCache,
  encodeArrayParams,
  encodeJsonParams,
  paramTypes,
  registerActivePool,
} from './bun-sql-dialect.js';

export interface PgDialectConfig {
  connectionString: string;
  primary?: boolean;
  max?: number;
  idleTimeoutMs?: number;
}

const ACQUIRE_TIMEOUT_MS = Number(process.env.DB_ACQUIRE_TIMEOUT_MS ?? 5_000);

/** Which driver the engine's pool runs on: `bun` (default) or `pg`. */
export function databaseDriver(): 'bun' | 'pg' {
  const v = (process.env.ZVELTIO_DB_DRIVER ?? 'bun').trim().toLowerCase();
  if (v === 'bun' || v === '') return 'bun';
  if (v === 'pg') return 'pg';
  throw new Error(`ZVELTIO_DB_DRIVER must be "bun" or "pg", not "${v}"`);
}

/** SQLSTATE on `errno` as well as `code`, the way `Bun.SQL` reports it. */
export function normalizePgError(err: unknown): unknown {
  const e = err as { code?: unknown; errno?: unknown } | null;
  if (e && typeof e === 'object' && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) {
    if (e.errno === undefined) e.errno = e.code;
  }
  if (e instanceof Error && /timeout exceeded when trying to connect/i.test(e.message)) {
    return new PoolBusyError(ACQUIRE_TIMEOUT_MS);
  }
  return err;
}

/** Whether binding `v` can depend on the parameter's declared type. */
const typeSensitive = (v: unknown) =>
  typeof v === 'string' || (v !== null && typeof v === 'object');

/** The parameters as `Bun.SQL` would send them for this statement. */
async function bindLikeBun(
  client: pg.PoolClient,
  text: string,
  params: readonly unknown[],
): Promise<unknown[]> {
  // An array parameter as `BunSqlDialect` binds it: one encoder for both.
  const out = encodeArrayParams(params);
  if (!params.some(typeSensitive)) return out;
  const types = await paramTypes(text, async (q) =>
    ((await client.query(q)) as unknown as pg.QueryResult[]).map((r) => r.rows),
  );
  return encodeJsonParams(out, types);
}

async function run(
  client: pg.PoolClient,
  text: string,
  params: readonly unknown[],
): Promise<pg.QueryResult> {
  try {
    if (params.length === 0) return await client.query(text);
    return await client.query(text, await bindLikeBun(client, text, params));
  } catch (err) {
    throw normalizePgError(err);
  }
}

class PgConnection implements DatabaseConnection {
  constructor(readonly client: pg.PoolClient) {}

  async executeQuery<R>(q: CompiledQuery): Promise<QueryResult<R>> {
    const r = await run(this.client, q.sql, q.parameters);
    // A multi-statement simple query answers one result per statement.
    const last = (Array.isArray(r) ? r[r.length - 1] : r) as pg.QueryResult | undefined;
    const counted = ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(last?.command ?? '');
    return {
      rows: (last?.rows ?? []) as R[],
      ...(counted && last?.rowCount != null ? { numAffectedRows: BigInt(last.rowCount) } : {}),
    };
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('[PgConnection] streamQuery is not supported');
  }
}

/** The pool in use; `recycle` swaps it. */
interface PoolSlot {
  current: pg.Pool;
}

class PgDriver implements Driver {
  constructor(
    readonly slot: PoolSlot,
    readonly primary: boolean,
  ) {}

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    try {
      return new PgConnection(await this.slot.current.connect());
    } catch (err) {
      throw normalizePgError(err);
    }
  }

  async beginTransaction(conn: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    let text = 'BEGIN';
    if (settings.isolationLevel || settings.accessMode) {
      text = 'START TRANSACTION';
      if (settings.isolationLevel) text += ` ISOLATION LEVEL ${settings.isolationLevel}`;
      if (settings.accessMode) text += ` ${settings.accessMode}`;
    }
    await conn.executeQuery(CompiledQuery.raw(text));
  }

  async commitTransaction(conn: DatabaseConnection): Promise<void> {
    await conn.executeQuery(CompiledQuery.raw('COMMIT'));
  }

  async rollbackTransaction(conn: DatabaseConnection): Promise<void> {
    await conn.executeQuery(CompiledQuery.raw('ROLLBACK'));
  }

  async releaseConnection(conn: DatabaseConnection): Promise<void> {
    (conn as PgConnection).client.release();
  }

  async destroy(): Promise<void> {
    if (this.primary) registerActivePool(null);
    await this.slot.current.end();
  }
}

/** The worker bridge's view of a `pg` pool. */
function rawPool(slot: PoolSlot, newPool: () => pg.Pool): RawPool {
  // Bun's result array carries the affected-row count as `.count`; the bridge
  // forwards it, so this view carries `rowCount` the same way.
  const rows = <T>(r: pg.QueryResult): T[] => {
    const last = (Array.isArray(r) ? r[r.length - 1] : r) as pg.QueryResult | undefined;
    const out = (last?.rows ?? []) as T[];
    return last?.rowCount == null ? out : Object.assign(out, { count: last.rowCount });
  };
  const once = async <T>(text: string, params?: unknown[]): Promise<T[]> => {
    const client = await slot.current.connect().catch((err) => {
      throw normalizePgError(err);
    });
    try {
      return rows<T>(await run(client, text, params ?? []));
    } finally {
      client.release();
    }
  };
  return {
    unsafe: once,
    reserve: async () => {
      const client = await slot.current.connect().catch((err) => {
        throw normalizePgError(err);
      });
      return {
        unsafe: async <T>(text: string, params?: unknown[]) =>
          rows<T>(await run(client, text, params ?? [])),
        release: () => client.release(),
      };
    },
    // New pool first, so a query arriving meanwhile finds one.
    recycle: async () => {
      clearParamTypeCache();
      const old = slot.current;
      slot.current = newPool();
      retire(old);
    },
  };
}

/**
 * End a pool nobody will ask again, once no caller waits on it. `pg.Pool.end()`
 * stops serving its queue: a `connect()` already queued — the pool was full, or
 * it holds idle clients and serves them on the next tick — would wait out
 * `connectionTimeoutMillis` and answer PoolBusyError. Measured: a schema change
 * recycles the pool (`announceSchemaChange`) while a request is queued on it.
 * Once ended, it closes its idle clients now and each checked-out one on release.
 */
function retire(pool: pg.Pool): void {
  const end = () => {
    if (pool.waitingCount > 0) return;
    pool.off('acquire', end);
    void pool.end().catch(() => {});
  };
  pool.on('acquire', end);
  end();
}

/**
 * A `date` as midnight UTC. `pg` builds a local-midnight Date, so on a server
 * whose TZ is east of UTC the ISO day came out one earlier ("2026-10-20" read
 * as 2026-10-19T21:00Z in Bucharest).
 */
function readDate(v: string): Date | number {
  const m = /^(\d+)-(\d\d)-(\d\d)( BC)?$/.exec(v);
  // `infinity`, `-infinity`.
  if (!m) return v.startsWith('-') ? -Infinity : Infinity;
  // 1 BC is the year 0.
  const year = m[4] ? 1 - Number(m[1]) : Number(m[1]);
  const day = new Date(0);
  day.setUTCFullYear(year, Number(m[2]) - 1, Number(m[3]));
  return day;
}

const asText = (v: string) => v;
const TEXT_ARRAY: number = 1009;
const asTextArray = pg.types.getTypeParser(TEXT_ARRAY, 'text');

/** The types `pg` reads another way than `Bun.SQL` does, by OID. */
const READ_LIKE_BUN: Readonly<Record<number, (v: string) => unknown>> = {
  1082: readDate,
  // An object, `{ days: 1 }`, where the field is documented and typed as text.
  1186: asText, // interval
  1187: asTextArray, // interval[]
  600: asText, // point
  718: asText, // circle
  // As floats: digits past a double's were lost.
  1231: asTextArray, // numeric[]
};

export function createPgDialect(config: PgDialectConfig): Dialect {
  // `localhost` resolves to ::1 first on some hosts, where Postgres in a
  // container listens on IPv4 only — the rewrite `BunSqlDialect` makes too.
  const connectionString = config.connectionString.replace(
    /^(postgres(?:ql)?:\/\/[^@]*@)localhost([:/])/i,
    '$1127.0.0.1$2',
  );
  const newPool = () => {
    const pool = new pg.Pool({
      connectionString,
      max: config.max ?? 20,
      idleTimeoutMillis: config.idleTimeoutMs ?? 300_000,
      connectionTimeoutMillis: ACQUIRE_TIMEOUT_MS,
      // Per pool, not `pg.types`: that is process-wide and pg-boss shares it.
      types: {
        getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
          (format !== 'binary' && READ_LIKE_BUN[oid]) ||
          pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser,
      },
    });
    // A client whose backend dies (terminated, idle-in-transaction timeout) emits
    // `error`. With no listener, a checked-out client's event is thrown out of
    // the socket handler instead of failing the query that waits on it.
    pool.on('error', (err) => {
      console.warn('[pg] idle client error:', err.message);
    });
    pool.on('connect', (client) => {
      client.on('error', (err) => {
        console.warn('[pg] client error:', err.message);
      });
    });
    return pool;
  };
  const slot: PoolSlot = { current: newPool() };
  if (config.primary) registerActivePool(rawPool(slot, newPool));
  return {
    createAdapter: () => new PostgresAdapter(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createDriver: () => new PgDriver(slot, config.primary === true),
  };
}
