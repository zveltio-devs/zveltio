import { afterRequestSettles } from './tenant.js';
import type { MiddlewareHandler } from 'hono';
import { logger } from 'hono/logger';
import { type Insertable, sql } from 'kysely';
import type { Database } from '../db/index.js';
import type { DbSchema } from '../db/schema.js';
import { clientIpForAudit, loggablePath, loggableUrl } from '../lib/security/index.js';
import { nodeEnv } from '../lib/operational-modes.js';
import { requestId } from '../lib/request-id.js';
import { tuning } from '../lib/tuning.js';

// Log /api/* requests to zv_request_logs (fire-and-forget, non-fatal).
// Skips health, metrics, and auth endpoints to reduce noise.
const SKIP_PREFIXES = ['/api/health', '/api/metrics', '/api/auth'];

// Sampling bounds write amplification on high-traffic installs: the
// `request_log_sample_rate` setting (lib/tuning.ts), default 1 (log everything);
// 0.1 keeps ~10%, 0 disables success logging entirely. Non-2xx responses are
// ALWAYS logged regardless of the rate, so errors are never sampled away.

type RequestLogRow = Insertable<DbSchema['zv_request_logs']>;

/**
 * Rows wait here and go to the database together (DR-41). One INSERT per
 * request took a pool connection per request, reads included: under saturation
 * each competed with the requests themselves and failed by the hundred, and
 * each was its own WAL record. Now one multi-row INSERT per FLUSH_MS (or per
 * FLUSH_ROWS, whichever comes first) per replica. Best-effort as before: a
 * failed flush drops its rows with one warning; past MAX_PENDING (the database
 * is not keeping up) new rows are dropped and counted, never queued without
 * bound; rows still waiting when the process exits are lost (at most FLUSH_MS).
 */
const FLUSH_MS = 250;
const FLUSH_ROWS = 500;
const MAX_PENDING = 10_000;
let pending: RequestLogRow[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let dropped = 0;

function enqueue(poolDb: Database, row: RequestLogRow): void {
  if (pending.length >= MAX_PENDING) {
    dropped++;
    return;
  }
  // A NUL and half a surrogate pair are what jsonb refuses, and one rejects the
  // whole INSERT: `/api/a%00b` decodes to a NUL, so a request sent every FLUSH_MS
  // would drop every other request's row.
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'string' && (v.includes('\0') || !v.isWellFormed()))
      Object.assign(row, { [k]: v.replaceAll('\0', '\uFFFD').toWellFormed() });
  }
  pending.push(row);
  if (pending.length >= FLUSH_ROWS) flush(poolDb);
  else timer ??= setTimeout(() => flush(poolDb), FLUSH_MS);
}

function flush(poolDb: Database): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const rows = pending;
  pending = [];
  if (dropped > 0) {
    console.warn(`[request-log] ${dropped} rows dropped: more than ${MAX_PENDING} were waiting`);
    dropped = 0;
  }
  if (rows.length === 0) return;
  // One statement text whatever the number of rows: a multi-row VALUES is a new
  // one, with eight parameters a row, for every size of batch.
  sql`
    INSERT INTO zv_request_logs
      (method, path, status, duration_ms, user_id, ip, user_agent, request_id)
    SELECT method, path, status, duration_ms, user_id, ip, user_agent, request_id
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
        AS r(method text, path text, status int, duration_ms int, user_id text, ip text,
             user_agent text, request_id text)`
    .execute(poolDb)
    .catch((err: Error) => {
      // Request log is best-effort — log loudly so a wedged audit
      // pipeline doesn't go unnoticed (every request loses traceability).
      console.warn(`[request-log] write of ${rows.length} rows failed:`, err.message);
    });
}

/**
 * @param poolDb a PLAIN pool handle, never the request-scoped proxy.
 *
 * This write happens after `next()` and is deliberately not awaited, which puts
 * it outside the request's tenant transaction in both directions. Handed the
 * scoped proxy it resolved that transaction anyway, and then:
 *
 *   - a request that failed on a database error left the transaction aborted,
 *     so the INSERT came back "current transaction is aborted, commands ignored"
 *     and the log line was dropped. Exactly inverting the intent above — errors
 *     are never sampled away — because the requests that fail hardest are the
 *     ones that fail this way;
 *   - a request that succeeded raced the COMMIT. The statement is issued as the
 *     middleware unwinds and the transaction closes right behind it, so the
 *     INSERT can land on a connection already back in the pool.
 *
 * `zv_request_logs` carries no `tenant_id`, so nothing is lost by leaving the
 * tenant transaction — the row was never scoped by it.
 */
export function requestLogMiddleware(poolDb: Database): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const skip = SKIP_PREFIXES.some((p) => path.startsWith(p));

    const start = performance.now();
    await next();

    if (skip) return;

    const duration = Math.round(performance.now() - start);
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;

    // Deferred until the request has settled, not merely un-awaited.
    //
    // This write goes to the POOL while the request's tenant transaction is
    // still open: the middleware sits inside it, so "after next()" is still
    // "before commit". Not awaiting the promise does not help — the connection
    // is taken the moment the statement is issued. That is a second connection
    // per logged request, and at `c = DB_POOL_MAX` the second can never arrive,
    // because every connection is held by a transaction whose owner is waiting
    // for exactly that. Measured: with DB_POOL_MAX=1 a single request to a
    // logged route never answers at all.
    //
    // An audit showed a later TICK does not: the timer fires with the transaction
    // still open. And not `onAfterCommit`: a handler that throws rolls the
    // transaction back, which drops that queue — and failures are the rows this
    // log exists for.
    afterRequestSettles(c, () => {
      // Always record failures; sample successes to bound table growth. Decided
      // here, once the status is final: a COMMIT that fails after `next()` turns
      // the handler's 2xx into a 500, and that failure must not be sampled away.
      const isError = c.res.status >= 400;
      const rate = tuning('request_log_sample_rate');
      if (!isError && rate < 1 && (rate === 0 || Math.random() >= rate)) {
        return;
      }
      enqueue(poolDb, {
        method: c.req.method,
        // Never the raw path: some carry a credential (GET /api/invitations/:token).
        path: loggablePath(c),
        status: c.res.status,
        duration_ms: duration,
        // An anonymous read runs as the `public` role (ADR 0017): no user.
        user_id: c.get('authType') === 'anonymous' ? null : (user?.id ?? null),
        // Resolved rather than copied: the whole X-Forwarded-For chain used
        // to be stored verbatim, unvalidated, from any caller.
        ip: clientIpForAudit(c),
        user_agent: c.req.header('user-agent') ?? null,
        request_id: requestId(c),
      });
    });
  };
}

/** Every request on the console: by choice, and in development and tests. */
function logsEveryRequest(): boolean {
  const env = nodeEnv();
  return process.env.ZVELTIO_LOG_REQUESTS === '1' || env === 'development' || env === 'test';
}

/**
 * Hono's request lines on the console, without the credentials an address may carry.
 *
 * In production only the answers of 400 and up: two lines per request cost about a
 * tenth of the requests a second, and `zv_request_logs` has the same facts.
 */
export function consoleLog(
  print: (line: string) => void = console.log,
  all = logsEveryRequest(),
): MiddlewareHandler {
  const address = (url: string) => url.slice(url.indexOf('/', 8));
  if (all) {
    return (c, next) => {
      const sent = address(c.req.url);
      return logger((line) => print(line.replace(sent, () => address(loggableUrl(c)))))(c, next);
    };
  }
  return async (c, next) => {
    const start = performance.now();
    await next();
    if (c.res.status < 400) return;
    const ms = Math.round(performance.now() - start);
    print(`--> ${c.req.method} ${address(loggableUrl(c))} ${c.res.status} ${ms}ms`);
  };
}
