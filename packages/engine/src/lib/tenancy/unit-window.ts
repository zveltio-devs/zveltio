/**
 * ADR 0075 decision 3: the unit window. A row's satellites — its revision, its
 * comments, the lookup of the webhooks and flows its change event reaches —
 * live in the row's unit (decision 1), and their tables' policies write on the
 * own node (`zveltio_tenant_write_ok`) and read the visible set. When a request
 * writes another unit's row (a sibling on a `writeReach: "tree"` collection, a
 * `list` reader from another tree), the engine runs that satellite statement as
 * the row's unit: `zveltio.current_tenant` and `zveltio.visible_tenants` name the
 * row's unit alone, `zveltio.tree_tenants` and `zveltio.share_tenants` are
 * cleared (so the tree set and a shared collection's set fall back to that one
 * unit, never wider), and the request's own values are put back.
 * A `write_scope: "subtree"` person's insert into, update or delete of a row
 * below their unit runs its data statement here too (decision 9, `inWriteUnit`),
 * and so does a grantee's of a row of the owner unit of a live `read_write`
 * share of that collection (ADR 0080 decision 7).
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
import { mayWriteUnit } from './tenant-context.js';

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

/**
 * ADR 0075 decision 9: the unit a data write of a row of `collection` in
 * `rowUnit` runs as — that unit, when the request writes it: another unit of
 * its write set (a `write_scope: "subtree"` person writing a row below their
 * own unit), or the owner unit of a live `read_write` share of `collection`
 * (ADR 0080 decision 7); else null: the request's own, where the table's
 * policies decide as they always have (a unit outside both is refused there,
 * as for any `self` writer). `collection` null (a file route) asks the write
 * scope alone. Answered from the sets the request's reach resolved: no query.
 */
export function writeUnitOf(
  requestUnit: string | null | undefined,
  rowUnit: unknown,
  collection: string | null,
): string | null {
  if (typeof rowUnit !== 'string' || !requestUnit || rowUnit === requestUnit) return null;
  return mayWriteUnit(requestUnit, rowUnit, collection) ? rowUnit : null;
}

/**
 * ADR 0075 decision 9: the unit an insert into `collection` that names `named`
 * (its body's `tenant_id`) is written in — null for the request's own (nothing
 * named, or the own unit: the row is stamped from the transaction), the named
 * unit when the request writes it (`writeUnitOf`: its write set, or a live
 * `read_write` share of `collection`, ADR 0080 d7), false for any other unit,
 * whoever asks (owner 2026-12-12): refused, never moved to the own unit, which
 * would put the row where its writer did not ask. Answered from the sets the
 * request's reach resolved: no query.
 */
export function insertUnitOf(
  requestUnit: string | null | undefined,
  named: unknown,
  collection: string | null,
): string | null | false {
  if (named === undefined || named === null) return null;
  // Postgres takes a uuid in any case; the sets hold its canonical lower case.
  if (typeof named === 'string') named = named.toLowerCase();
  if (named === requestUnit || !requestUnit) return null;
  return writeUnitOf(requestUnit, named, collection) ?? false;
}

/**
 * Run the engine's own write statement `run` — an INSERT into, UPDATE or DELETE
 * of a row of `collection` in `rowUnit`, its lock, its owned files — in the
 * row's unit window when the request may write that unit there (`writeUnitOf`);
 * otherwise as the request, so a `self` writer's statement is unchanged.
 * Casbin, row rules and columns were checked before, as the person in the
 * request's unit; the window changes only which unit's node the own-node
 * policies see.
 */
export function inWriteUnit<T>(
  db: Database,
  requestUnit: string | null | undefined,
  rowUnit: unknown,
  collection: string | null,
  run: () => Promise<T>,
): Promise<T> {
  const unit = writeUnitOf(requestUnit, rowUnit, collection);
  return unit ? openWindow(db, unit, run) : run();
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
    const set = await sql<{
      cur: string | null;
      vis: string | null;
      tree: string | null;
      share: string | null;
    }>`
      SELECT current_setting('zveltio.current_tenant', true) AS cur,
             current_setting('zveltio.visible_tenants', true) AS vis,
             current_setting('zveltio.tree_tenants', true) AS tree,
             current_setting('zveltio.share_tenants', true) AS share,
             set_config('zveltio.current_tenant', ${rowUnit}, true),
             set_config('zveltio.visible_tenants', ${rowUnit}, true),
             set_config('zveltio.tree_tenants', '', true),
             set_config('zveltio.share_tenants', '', true)`.execute(db);
    const prev = set.rows[0];
    const restore = () =>
      sql`SELECT set_config('zveltio.current_tenant', ${prev?.cur ?? ''}, true),
                 set_config('zveltio.visible_tenants', ${prev?.vis ?? ''}, true),
                 set_config('zveltio.tree_tenants', ${prev?.tree ?? ''}, true),
                 set_config('zveltio.share_tenants', ${prev?.share ?? ''}, true)`.execute(db);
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
