/**
 * Role windows on one transaction: a statement or two that run under a role
 * other than the transaction's, with the previous role put back after.
 *
 * A window runs alone on its transaction (`exclusive`): two interleaved windows
 * read each other's role as "previous" — two engine windows (`asEngineRole`)
 * could hand each other back the wrong role — and a plain statement sent
 * during one ran under its role.
 */
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { exclusive } from '../db/trx-sequencer.js';

/**
 * Run `run` alone on `trx`'s transaction, after every window and statement
 * already queued there.
 */
export function queueRoleWindow<T>(trx: object, run: () => Promise<T>): Promise<T> {
  return exclusive(trx as Database, run);
}

/**
 * Run the engine's own writes to `"user"` as the engine's login role, inside
 * the transaction `db` is on.
 *
 * The request role (`zveltio_rls`) reads `"user"` and writes none of it: god
 * status is its `role` column, and `email` and `banned` decide who signs in, so
 * a write there was one SQL-analyzer miss away from a god (boot revokes it,
 * `ensureRlsEnforcementRole`). The engine still writes it inside the caller's
 * transaction — atomic with its audit row, and without waiting on a row lock
 * that same transaction holds — so it steps out of the request role for the
 * statement and back in. `SET ROLE` is not a sandbox against code that may
 * `RESET ROLE`; what holds is that the analyzer refuses both, as it does for
 * extension windows. On the pool there is nothing to step out of.
 *
 * A window `run` opens on the same transaction runs inside this one.
 */
export function asEngineRole<T>(db: Database, run: () => Promise<T>): Promise<T> {
  return settingWindow(db, 'role', 'none', run);
}

/**
 * Run the engine's own read past the row rules (`row-rule-policy.ts`), for one
 * that answers whether records exist and nothing of what they hold (ADR 0102
 * d4). Still in the transaction's units, and a read exemption only.
 */
export function withoutRowRules<T>(db: Database, run: () => Promise<T>): Promise<T> {
  return settingWindow(db, 'zveltio.rls_bypass', 'on', run);
}

/** `run` with one setting changed on `db`'s own transaction, whichever it is, and put back. */
function settingWindow<T>(
  db: Database,
  name: string,
  value: string,
  run: () => Promise<T>,
): Promise<T> {
  const window = async (): Promise<T> => {
    const set = await sql<{ prev: string | null }>`
      SELECT current_setting(${name}, true) AS prev, set_config(${name}, ${value}, true)`.execute(
      db,
    );
    const restore = () =>
      sql`SELECT set_config(${name}, ${set.rows[0]?.prev ?? ''}, true)`.execute(db);
    try {
      const out = await run();
      await restore();
      return out;
    } catch (err) {
      // A failed statement aborted the transaction (or the savepoint around
      // it), whose rollback restores the setting; a JavaScript refusal did not.
      await restore().catch(() => undefined);
      throw err;
    }
  };
  return db.isTransaction ? queueRoleWindow(db, window) : run();
}
