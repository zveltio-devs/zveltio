/**
 * The time ceiling of a read whose cost the caller decides: an aggregate
 * (ADR 0050 decision 6) and a vector `near` (ADR 0082).
 */

import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { sqlState } from '../db/bun-sql-quirks.js';
import { withSavepoint } from './savepoint.js';

/** Fixed, like ADR 0021's 10 rounds: no setting (ADR 0050 decision 6). */
export const CEILING_MS = 5000;
export const CEILING = `${CEILING_MS}ms`;
export const TOO_COSTLY = Symbol('too_costly');

/**
 * `run` under `statement_timeout = 5s`, in a savepoint on the request
 * transaction, with the setting put back after it. A timeout is undone by the
 * savepoint, so the request transaction stays usable for the 422.
 *
 * SQLSTATE 57014 is every `query_canceled`: the statement timeout, and also a
 * cancel for another reason (`pg_cancel_backend`, a client cancel). Only the
 * timeout is "too costly"; any other cancel is thrown like any other failure.
 * The two are told apart by time, not by the message, which the server
 * translates under `lc_messages`: the timeout cannot fire before the ceiling,
 * and the time measured here is never shorter than the server's.
 */
export function underCeiling<T>(
  trx: Database,
  run: () => Promise<T>,
): Promise<T | typeof TOO_COSTLY> {
  let timedOut = false;
  return withSavepoint<T | typeof TOO_COSTLY>(
    trx,
    'zv_ceiling',
    async () => {
      const prev = await sql<{
        t: string;
      }>`SELECT current_setting('statement_timeout') AS t`.execute(trx);
      await sql`SELECT set_config('statement_timeout', ${CEILING}, true)`.execute(trx);
      const started = performance.now();
      let out: T;
      try {
        out = await run();
      } catch (err) {
        timedOut = sqlState(err) === '57014' && performance.now() - started >= CEILING_MS;
        throw err;
      }
      await sql`SELECT set_config('statement_timeout', ${prev.rows[0]!.t}, true)`.execute(trx);
      return out;
    },
    (err) => {
      if (timedOut) return TOO_COSTLY;
      throw err;
    },
  );
}
