/**
 * ADR 0075 decision 3: the unit window. A row's satellites — its revision, its
 * comments, the lookup of the webhooks and flows its change event reaches —
 * live in the row's unit (decision 1), and their tables' policies write on the
 * own node (`zveltio_tenant_write_ok`) and read the visible set. When a request
 * writes another unit's row (a sibling on a `writeReach: "tree"` collection, a
 * `list` reader from another tree), the engine runs that satellite statement as
 * the row's unit: `zveltio.current_tenant` and `zveltio.visible_tenants` name the
 * row's unit alone, `zveltio.tree_tenants` is cleared (so the tree set falls
 * back to that one unit, never wider), and the request's own values are put back.
 *
 * Engine-only. Not in `ExtensionInternals`, and alone on its transaction
 * (`exclusive`): a statement another async context sends on the same
 * transaction, an extension's included, waits until the window has closed, so
 * no code but `run` ever executes in it. `record.*` listeners are emitted after
 * it. A statement that fails inside a savepoint is rolled back with the window's
 * settings (they are `SET LOCAL`); a JavaScript throw restores them here.
 *
 * Costs nothing when the row's unit is the request's: `run` is called directly.
 * Otherwise it throws rather than run unguarded: off a transaction the settings
 * would not hold and the satellite's own-node WITH CHECK would refuse it (a
 * revision's savepoint swallowed that, dropping the revision silently), and on
 * a transaction no sequencer hands out nothing keeps another statement out.
 */
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { transactionTurns } from '../../db/trx-sequencer.js';
import { engineHandle } from '../engine-handle.js';

/** Run `run` as `rowUnit` on `db`'s transaction when it is not `requestUnit`. */
export function inRowUnit<T>(
  db: Database,
  requestUnit: string | null | undefined,
  rowUnit: string | null | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!rowUnit || !requestUnit || rowUnit === requestUnit) return run();
  return openWindow(db, rowUnit, run);
}

async function openWindow<T>(db: Database, rowUnit: string, run: () => Promise<T>): Promise<T> {
  if (!db.isTransaction) {
    throw new Error("[unit-window] a write in the row's unit needs the write's transaction");
  }
  const sequenced = await transactionTurns(engineHandle(db));
  if (!sequenced) {
    throw new Error("[unit-window] the row's unit cannot be held alone on this transaction");
  }
  return sequenced.turns.exclusive(async () => {
    const set = await sql<{ cur: string | null; vis: string | null; tree: string | null }>`
      SELECT current_setting('zveltio.current_tenant', true) AS cur,
             current_setting('zveltio.visible_tenants', true) AS vis,
             current_setting('zveltio.tree_tenants', true) AS tree,
             set_config('zveltio.current_tenant', ${rowUnit}, true),
             set_config('zveltio.visible_tenants', ${rowUnit}, true),
             set_config('zveltio.tree_tenants', '', true)`.execute(db);
    const prev = set.rows[0];
    const restore = () =>
      sql`SELECT set_config('zveltio.current_tenant', ${prev?.cur ?? ''}, true),
                 set_config('zveltio.visible_tenants', ${prev?.vis ?? ''}, true),
                 set_config('zveltio.tree_tenants', ${prev?.tree ?? ''}, true)`.execute(db);
    try {
      const out = await run();
      await restore();
      return out;
    } catch (err) {
      // A failed statement aborted the transaction or rolled its savepoint back
      // (and the settings with it); a JavaScript refusal did not.
      await restore().catch(() => undefined);
      throw err;
    }
  });
}
