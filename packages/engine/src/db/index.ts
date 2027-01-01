import { Kysely, sql } from 'kysely';
import { noteConnectionAcquired } from './connection-trace.js';
import { autosizePool } from './pool-autosize.js';
import { BunSqlDialect } from './bun-sql-dialect.js';
import { createPgDialect, databaseDriver } from './pg-dialect.js';
import { assertSupportedPostgres } from './postgres-version.js';
import { sequenceTransactions } from './trx-sequencer.js';

// Re-exported so boot code reaches it through this module rather than the
// dialect file: `db/index.ts` is what the rest of the engine imports.
export { recycleActivePool } from './bun-sql-dialect.js';
import type { DbSchema } from './schema.js';

export type Database = Kysely<DbSchema>;

/**
 * The pool size when nobody set one — and the single place that decides it.
 *
 * This used to be spelled twice. `initDatabase` built the pool with `?? 25`
 * while `startup-guards.ts` reasoned about it with `?? 10`, so a boot with the
 * variable unset printed *"DB_POOL_MAX=10 in-flight requests per instance
 * (server max_connections=200, so ~19 instance(s) fit)"* — while the pool it had
 * just created was 25, and about 7 instances fit. An operator sizing a
 * deployment from that line provisions more than twice the instances the
 * database can carry, and finds out at the worst possible moment.
 *
 * Advice about a number has to come from the number.
 *
 * ── Why 40 and not 25 ─────────────────────────────────────────
 *
 * The concurrency ceiling of an instance is exactly this number, and it is not a
 * slope: at `c = pool` the service does not get slower, it stops. Measured at
 * pool 10 and again at 25 — every connection `idle in transaction`, one active,
 * because a request holds its transaction for its whole duration (RLS lives in
 * that transaction). At 25 the p95 at c=30 is seconds; at 40 it is 214 ms.
 *
 * Raising it does not remove the ceiling, it moves it, and it is spent from a
 * shared budget: `max_connections` divided by this number is how many instances
 * fit on one Postgres. At 200 that is 5 instances, down from 8.
 *
 * An owner decision, taken 2026-08-30, together with the decision to shorten the
 * transactions themselves — the two compose, and neither replaces the other.
 * `startup-guards.ts` prints the arithmetic at boot, so an operator sizing a
 * deployment sees the trade rather than inferring it.
 */
export const DEFAULT_DB_POOL_MAX = 40;

/**
 * The effective pool ceiling: an explicit `DB_POOL_MAX`, or the default above.
 * Never below 2: an advisory-lock holder pins one connection while its work
 * needs another (`advisory-lock.ts`), and at 1 the boot migration waited for a
 * connection forever.
 */
export function resolvePoolMax(): number {
  const raw = process.env.DB_POOL_MAX;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DB_POOL_MAX;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DB_POOL_MAX;
  if (parsed < 2 && !warnedPoolFloor) {
    // Said once: the operator budgets connections from the number they set.
    warnedPoolFloor = true;
    console.warn(`⚠️  DB_POOL_MAX=${raw} raised to 2: a lock holder and its work need one each.`);
  }
  return Math.max(2, parsed);
}

let warnedPoolFloor = false;

let poolMaxInUse: number | undefined;

/**
 * The ceiling `initDatabase` built the pool with. Unset, `DB_POOL_MAX` is
 * autosized from the server, so `resolvePoolMax()` is only the fallback: the
 * boot advice read it and announced 40 over a pool of 60.
 */
export function activePoolMax(): number {
  return poolMaxInUse ?? resolvePoolMax();
}

/**
 * Creates a standalone Kysely instance for a given connection string.
 * Used primarily in integration tests to get an isolated db connection.
 */
export function createDb(connectionString: string, max = resolvePoolMax()): Database {
  // The same budget as the engine's pool. Without it the dialect's default of
  // 20 applied, and Bun.SQL opens a pool's whole `max` on its first query: every
  // handle a test or a one-off admin run opened took 20 backends, outside the
  // `DB_POOL_MAX` arithmetic, and a full harness run reached the CI server's
  // `max_connections` (measured 2026-10-27). A one-off probe passes 1.
  return sequenceTransactions(
    new Kysely({
      dialect:
        databaseDriver() === 'pg'
          ? createPgDialect({ connectionString, max })
          : new BunSqlDialect({ connectionString, max }),
    }),
  );
}

/** The URL of the engine's own database, once `initDatabase` has opened it. */
let engineUrl: string | null = null;

/**
 * Cancel what backend `pid` runs now, while it is still in the transaction that
 * began at `started`. On a connection of its own, opened for this and closed
 * after it: a pool whose connections all wait has none to lend, and that is when
 * a cancel is needed most. (The protocol's own cancel request needs a key that
 * neither driver shows.)
 */
export async function cancelBackend(at: { pid: number; started: string }): Promise<void> {
  if (!engineUrl) return;
  const own = createDb(engineUrl, 1);
  try {
    await sql`SELECT pg_cancel_backend(pid) FROM pg_stat_activity
               WHERE pid = ${at.pid}::int AND xact_start = ${at.started}::timestamptz`.execute(own);
  } finally {
    await own.destroy();
  }
}

/**
 * Ask Postgres to end a transaction nobody is going to finish.
 *
 * Bun's server abandons a handler after its idle timeout, and if that happens
 * while a tenant transaction is open the connection is neither committed nor
 * rolled back: it leaves the pool and never comes back. The pool holds ten
 * connections, so the loss compounds — fewer connections make more requests
 * slow, and more slowness abandons more handlers. Measured under load: nine of
 * ten gone, no recovery after a minute of total silence, and the process still
 * listening, so a TCP healthcheck reports a healthy instance.
 *
 * Set on the CONNECTION, not per transaction. The obvious version — a
 * `SET LOCAL` beside the tenant GUC — was written first and does not work: the
 * abandonment happens between `BEGIN` and the first statement, so the timeout
 * is never installed on exactly the transactions that need it. Verified by
 * reproducing the leak with it in place; seven connections stayed stuck.
 *
 * Sixty seconds by default, deliberately far above any legitimate request. This
 * must never fire on a query that is merely slow — a report over a large
 * collection can take tens of seconds, and killing one would trade a leak for a
 * wrong answer. It fires only when nothing is left to finish the transaction.
 *
 * An operator who already sets the option in DATABASE_URL keeps theirs;
 * `DB_IDLE_IN_TXN_TIMEOUT_MS=0` disables it entirely.
 */
export function withIdleInTransactionTimeout(url: string): string {
  const ms = Number(process.env.DB_IDLE_IN_TXN_TIMEOUT_MS ?? 60_000);
  if (!Number.isFinite(ms) || ms <= 0) return url;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not a URL we can safely rewrite (a libpq keyword string, say). Leaving it
    // alone is right: a mangled connection string is worse than a leak.
    return url;
  }

  const existing = parsed.searchParams.get('options') ?? '';
  if (existing.includes('idle_in_transaction_session_timeout')) return url;

  const option = `-c idle_in_transaction_session_timeout=${Math.floor(ms)}`;
  parsed.searchParams.set('options', existing ? `${existing} ${option}` : option);
  return parsed.toString();
}

let _db: Database | null = null;

/**
 * The pool ceiling `initDatabase` builds with, logged and remembered for
 * `activePoolMax`. Separate so the boot advice can be tested without opening a
 * second primary pool, whose `destroy()` clears the module-level pool handles.
 */
export async function sizeBootPool(databaseUrl: string): Promise<number> {
  let poolMax = resolvePoolMax();
  if (!process.env.DB_POOL_MAX && process.env.DB_POOL_AUTOSIZE !== '0') {
    const sized = await autosizePool(databaseUrl);
    if (sized) {
      poolMax = sized.max;
      console.log(`   Pool sized from the server: DB_POOL_MAX=${sized.max} (${sized.reason})`);
    } else {
      console.log(
        `   Pool sizing could not read the server's limits — keeping the default ${poolMax}.`,
      );
    }
  }
  poolMaxInUse = poolMax;
  return poolMax;
}

export async function initDatabase(): Promise<Database> {
  const rawDatabaseUrl = process.env.DATABASE_URL;
  if (!rawDatabaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }
  const databaseUrl = withIdleInTransactionTimeout(rawDatabaseUrl);

  // Idle timeout default raised to 5min in alpha.128 to close the
  // Bun.SQL transaction race during studio rebuild (`bun run build`
  // can hold 5–15s of subprocess work, the previous 30s window made
  // it likely the connection got evicted mid-transaction and the C++
  // binding threw `connection must be a PostgresSQLConnection`).
  // BUN_SQL_IDLE_TIMEOUT_MS is the documented knob in the dialect;
  // DB_IDLE_TIMEOUT_MS stays accepted for backward compat with
  // operators who already set it. Either env var wins over the
  // default; if both are set, BUN_SQL_IDLE_TIMEOUT_MS wins because
  // it's the one documented in EXTENSION-DEVELOPER-GUIDE.
  const idleEnv = process.env.BUN_SQL_IDLE_TIMEOUT_MS ?? process.env.DB_IDLE_TIMEOUT_MS;
  // Stays 10. It was raised to 25 here and reverted the same day, because the
  // reasoning for raising it was wrong in a way worth writing down.
  //
  // The argument was: overflow used to kill the engine, `reserveWithTimeout` now
  // makes it refuse instead, so a larger pool is safe. The deadline does make
  // overflow GRACEFUL — it does nothing about how many connections an instance
  // opens. Those are different quantities and the comment above already said so:
  // 25 apiece had been measured to exhaust one Postgres when CI runs several
  // engines against it. It did exactly that again — 498 "sorry, too many clients
  // already" and three failure-injection tests down, on the first CI run.
  //
  // The reasoning above was half wrong, and it is worth correcting rather than
  // deleting. What exhausted that Postgres was not "several engines" in any
  // deployment — it was the TEST HARNESS running against one container. That
  // multiplicity now declares itself in testing/app-harness.ts, which is where
  // it is true.
  //
  // The count that used to be written here — "255 files, each booting an engine
  // with its own pool" — was wrong, and worth correcting because a later fix was
  // reasoned from it. `getTestApp()` caches process-wide, so the whole harness
  // boots ONE app: measured on a 281-file run, `DDL queue started` appears once.
  // What multiplies pools is several JOBS against one Postgres, not files.
  //
  // So the default can serve the case it is actually for: one engine, one
  // database. 25 measured comfortably on a 200-connection server
  // (scripts/bench-concurrency.ts) and leaves room for several instances; the
  // reference deployment in docker-compose.yml, which knows it starts exactly
  // one, sets 60.
  //
  // Still not a throughput knob, and no default fixes the real problem: a
  // connection is pinned for the whole request. See report-slow-in-transaction.
  // An explicit `DB_POOL_MAX` always wins. Without one, ask the database what
  // it allows rather than shipping one number to every server — see
  // `pool-autosize.ts` for why the engine host's own memory is the wrong thing
  // to measure, and for the one input it cannot derive.
  const poolMax = await sizeBootPool(databaseUrl);
  // TEMP DIAGNOSTIC (ZVELTIO_TRACE_SQL_ERRORS=1): print every failed statement.
  // 25P02 only says "an earlier statement failed"; this says WHICH.
  const traceSqlErrors = process.env.ZVELTIO_TRACE_SQL_ERRORS === '1';
  engineUrl = databaseUrl;
  const dialectConfig = {
    connectionString: databaseUrl,
    // The engine's own database. It owns the module-level pool handles that
    // `recycleActivePool()` and the worker-extension host read; `createDb()`
    // does not, so an isolated connection can no longer take them and then die
    // still holding them. See `primary` in BunSqlDialectConfig.
    primary: true,
    // Not a throughput knob — a ceiling on concurrent requests.
    //
    // Every `/api/*` request outside TXN_SKIP_PREFIXES pins one connection for
    // its whole life, because that is how the tenant transaction enforces RLS.
    // Several routes then query the pool AGAIN while holding it, so a request
    // can want two. Ten was below what the admin dashboard asks for on a
    // single load: it fires fourteen requests, and measured against a cold
    // engine the first bursts took 10.6s, 12.0s and 12.0s before settling to
    // ~70ms. Twelve seconds is Bun.serve abandoning the handler at its 10s
    // idleTimeout, which leaves the tenant transaction open and the connection
    // leaked — see `withIdleInTransactionTimeout`, which mitigates the leak
    // from the Postgres side.
    //
    // The second checkout is gone: `createRequestScopedDb` hands core routes a
    // proxy that resolves the current tenant transaction through
    // AsyncLocalStorage and only reaches for the pool when there is none, so a
    // request pins one connection rather than two. The routes that genuinely
    // must escape RLS — tenant provisioning, invitation accept, the SQL editor,
    // backup, saved queries — take `poolDb` explicitly and are the only ones
    // that do.
    //
    // Ten was briefly raised to 25 while that defect stood. It is back down,
    // because a ceiling sized around a bug outlives the bug and then quietly
    // becomes a connection budget nobody agreed to: CI runs several engines
    // against one Postgres and 25 apiece exhausted it, which is exactly what a
    // multi-replica deployment would hit. With one connection per request the
    // same dashboard burst settles at ~425ms; 25 buys ~76ms, which is a real
    // gain and the reason this is an env var rather than a constant. Raise it
    // deliberately, against a `max_connections` you have checked.
    max: poolMax,
    idleTimeoutMs: idleEnv ? Number(idleEnv) : 300_000,
  };
  // `ZVELTIO_DB_DRIVER=pg` runs the pool on node-postgres instead (pg-dialect.ts).
  const baseDialect =
    databaseDriver() === 'pg' ? createPgDialect(dialectConfig) : new BunSqlDialect(dialectConfig);

  // Connection tracing. See db/connection-trace.ts for what it counts and why
  // the obvious probe — run with DB_POOL_MAX=1 and see what hangs — names the
  // wrong routes. The counter itself is off unless asked for; the wrapper is
  // always installed, because deciding at pool-construction time made every
  // measurement depend on when the pool happened to be built.
  const dialect = {
    createAdapter: () => baseDialect.createAdapter(),
    createIntrospector: (d: never) => baseDialect.createIntrospector(d),
    createQueryCompiler: () => baseDialect.createQueryCompiler(),
    createDriver: () => {
      const driver = baseDialect.createDriver();
      const acquire = driver.acquireConnection.bind(driver);
      driver.acquireConnection = async () => {
        noteConnectionAcquired();
        return acquire();
      };
      return driver;
    },
  };

  _db = sequenceTransactions(
    new Kysely<DbSchema>({
      dialect: dialect as never,
    }),
  );

  // Test connection with retry — PgDog/pooler may need up to ~60s to initialize its backend pool
  const maxAttempts = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await sql`SELECT 1`.execute(_db);
      break;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      const wait = Math.min(1000 * attempt, 5000);
      const msg = err instanceof Error ? err.message : String(err);
      console.log(
        `⏳ Database not ready (attempt ${attempt}/${maxAttempts}), retrying in ${wait / 1000}s... [${msg}]`,
      );
      await Bun.sleep(wait);
    }
  }

  // PostgreSQL 18 or nothing — before the first write. Not retried: a wrong
  // server version does not fix itself the way a pooler that is still starting does.
  await assertSupportedPostgres(_db);

  // The tracking table, not the migrations.
  //
  // This used to call the runner here, which made three things untrue at once:
  //
  //  - `MIGRATIONS_AUTO=false` did not opt out. It skips `autoMigrate`, and
  //    `autoMigrate` is the SECOND time the runner is reached on the boot path;
  //    by then this call had applied everything. Measured on a virgin database
  //    with the flag set: 72 tables.
  //  - the advisory lock in `auto-migrate.ts` protected the second pass. Its
  //    premise -- "multiple engine replicas starting simultaneously can't race
  //    the migration runner" -- was false for the pass that does the work, which
  //    ran here with no lock at all.
  //  - `assertChainCompatible` refused an incompatible chain AFTER that chain
  //    had been applied. A guard against a squashed database ran second.
  //
  // Every caller that needs a migrated schema already asks for one: `index.ts`
  // and the test harness call `autoMigrate(db)` on the next line, and the CLI
  // (`db/migrate.ts`) calls `runMigrations` directly on a `createDb()` handle,
  // which never came through here.
  await ensureMigrationsTable(_db);

  return _db;
}

export function getDb(): Database {
  if (!_db) throw new Error('Database not initialized. Call initDatabase() first.');
  return _db;
}

/** The runner writes here, so it has to exist before the runner runs. */
async function ensureMigrationsTable(db: Database): Promise<void> {
  await db.schema
    .createTable('zv_migrations')
    .ifNotExists()
    .addColumn('id', 'serial', (col) => col.primaryKey())
    .addColumn('name', 'text', (col) => col.notNull().unique())
    .addColumn('ran_at', 'timestamptz', (col) => col.notNull().defaultTo(new Date()))
    .execute();
}

/** Test-only — never import outside src/tests/. Swap the global pool back after a test replaced it. */
export const _internalForTests = {
  ensureMigrationsTable,
  swapDbForTests(db: Database | null): Database | null {
    const previous = _db;
    _db = db;
    return previous;
  },
  /** Put back the ceiling the booted engine recorded, after a test re-sized it. */
  setPoolMaxInUse(max: number | undefined): number | undefined {
    const previous = poolMaxInUse;
    poolMaxInUse = max;
    return previous;
  },
};
