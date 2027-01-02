/**
 * What is left of the extension migration runner: an extension ships no SQL
 * (ADR 0062), so nothing applies a migration any more. `purgeExtensionData`
 * still rolls back the DOWNs an earlier engine recorded in `zv_migrations`, and
 * drops the collections an extension owns; the firm-only refusal message stays
 * for declared collections (`pendingMigrationsRefusal`).
 */

import { sql as _sql } from 'kysely';
import { escapeLike } from '../../db/dynamic.js';
import { type Database, recycleActivePool } from '../../db/index.js';
import { migrationTransaction } from '../../db/migrations/index.js';
import {
  deleteExtensionObjectRules,
  forgetDeletedPolicies,
  invalidateAllPermissionCaches,
} from '../tenancy/index.js';
import { announcePoolRecycle } from '../runtime/index.js';
import { DownMissingError, OwnedCollectionsReferencedError } from './extension-errors.js';

const PENDING_REFUSAL = 'migration(s) not applied yet';

/**
 * Why a load that only a firm's row asked for was refused. A migration is DDL
 * for the whole instance, run as the database owner, so god decides it (owner,
 * 2026-10-23) by enabling or updating the extension.
 */
export function pendingMigrationsRefusal(extName: string, names: string[]): string {
  return (
    `Extension "${extName}" has ${PENDING_REFUSAL} (${names.join(', ')}). Migrations change ` +
    `the whole instance, so they run only when the instance administrator enables or ` +
    `updates the extension; until then a firm cannot activate it.`
  );
}

export function isPendingMigrationsRefusal(message: string | undefined): boolean {
  return message?.includes(PENDING_REFUSAL) === true;
}
/**
 * Reverse-apply every migration this extension has on record, in reverse
 * order, then delete the zv_migrations rows. The whole operation runs in a
 * single transaction — if any DOWN fails the chain is rolled back.
 *
 * With `only`, just those rows: the ids an interrupted update noted beside its
 * staged files (`sweepUpdateLeftovers`), never one another replica recorded.
 *
 * Without `only` (a purge: the extension is leaving), the same transaction
 * drops the collections it owns (`zvd_collections.owner_extension`, ADR 0012)
 * with every rule naming them, and deletes the rules on its own object,
 * `$ext:<name>` (`deleteExtensionObjectRules`), and its registry rows; its manifest is not required. Throws `OwnedCollectionsReferencedError`, dropping
 * nothing, while an operator's column holds a key into an owned collection.
 *
 * Throws DownMissingError listing the migrations that have no DOWN section.
 * In that case nothing is dropped — the operator can either run those DOWNs
 * manually or accept that purge cannot proceed.
 */
export async function purgeExtensionData(
  extensionName: string,
  db: Database,
  only?: number[],
): Promise<void> {
  if (only?.length === 0) return;
  const prefix = `ext:${extensionName}:`;
  // No `.catch(() => [])` here.
  //
  // This is the rollback path. An empty list means "this extension has no
  // migrations to undo", and two lines down that returns immediately — so a read
  // failure used to make an uninstall drop nothing and report success, leaving
  // every table the extension created behind while the registry says it is gone.
  let query = db
    .selectFrom('zv_migrations')
    .select(['id', 'name', 'down_sql'])
    // Escaped: `_` in `crm_pilot` would match `crmXpilot`'s rows too.
    .where('name', 'like', `${escapeLike(prefix)}%`);
  if (only) query = query.where('id', 'in', only);
  const rows = await query.orderBy('id', 'desc').execute();

  // A full purge removes the extension's own objects' rules, migrations or not.
  if (rows.length === 0 && only) return;

  const missing = rows.filter((r) => !r.down_sql || r.down_sql.trim() === '');
  if (missing.length > 0) {
    throw new DownMissingError(
      extensionName,
      missing.map((r) => r.name),
    );
  }

  const { DDLManager, announceSchemaChange } = await import('../data/index.js');
  // A full purge: the extension is leaving, its manifest may already be gone.
  const leaving = only ? undefined : extensionName;
  // The UP path's lock_timeout (a DROP behind one long reader otherwise waits
  // at the head of the lock queue with the table's traffic stalled behind it)
  // and its retry when autovacuum deadlocks the step.
  const { dropped, ownRules } = await migrationTransaction(db, async (trx) => {
    const before = await collectionsWithTable(trx);
    for (const r of rows) {
      const downSql = r.down_sql as string;
      await _sql.raw(downSql).execute(trx);
      await trx.deleteFrom('zv_migrations').where('id', '=', r.id).execute();
      console.log(`  ✓ Extension purge: rolled back ${r.name}`);
    }
    // A DOWN drops its tables with SQL, not `dropCollection`: what the engine
    // keeps under each name (metadata, relations, rules) goes as a drop takes it.
    const after = new Set(await collectionsWithTable(trx));
    const out: [string, string[][]][] = [];
    for (const name of before.filter((n) => !after.has(n))) {
      out.push([name, await DDLManager.dropInTransaction(trx, name, { gone: true })]);
    }
    // ADR 0012: the collections it owns go with it, after its DOWNs (which may
    // have held a key into one), with every rule naming them.
    // Forced: the only keys left into them are their own and their junctions'.
    const drops: (() => Promise<void>)[] = [];
    for (const name of leaving ? await ownedCollectionsToDrop(trx, leaving) : []) {
      const { rules, drop } = await DDLManager.forgetInTransaction(trx, name, { force: true });
      out.push([name, rules]);
      drops.push(drop);
    }
    // After the collections: a name is a collection's only while the collection stands.
    // The registry rows first: writing a rule on `$ext:<name>` locks them (migration
    // 132), so one being written is in by the time its rules are deleted, and a later
    // one is refused. Deleted after the commit, a rule in between outlived the purge.
    if (leaving)
      await trx.deleteFrom('zv_extension_registry').where('name', '=', leaving).execute();
    const own = leaving ? await deleteExtensionObjectRules(trx, leaving) : [];
    // The tables last: their DROP locks `"user"` until the commit (`dropInTransaction`).
    for (const drop of drops) await drop();
    return { dropped: out, ownRules: own };
  });
  for (const [name, rules] of dropped) {
    DDLManager.invalidateCache(name);
    await DDLManager.forgetDroppedCollection(name, rules);
    // As every drop: other replicas forget the definition they cached, Studio hears it.
    announceSchemaChange(name, 'drop');
  }
  if (ownRules.length > 0) {
    await forgetDeletedPolicies(ownRules);
    // Shared too: another replica's cached answer for `$ext:<name>` outlives the rule.
    await invalidateAllPermissionCaches({ shared: true });
  }
  // A DOWN reshapes what its UP did: see `runExtensionMigrations`.
  if (rows.length > 0) await dropStalePlans();
}

/**
 * The collections `extension` owns; throws `OwnedCollectionsReferencedError`
 * when a column outside them and their junctions holds a key into one. That
 * column is the operator's data in the operator's table: a purge drops what the
 * extension owns and never alters what it does not, so the operator removes it.
 */
async function ownedCollectionsToDrop(db: Database, extension: string): Promise<string[]> {
  const owned = (
    await db
      .selectFrom('zvd_collections')
      .select('name')
      .where('owner_extension', '=', extension)
      .orderBy('name')
      .execute()
  ).map((r) => r.name);
  if (owned.length === 0) return owned;
  const { DDLManager } = await import('../data/index.js');
  // A junction holds keys into both sides; dropping either collection drops it.
  const junctions = await db
    .selectFrom('zvd_relations')
    .select('junction_table')
    .where('type', '=', 'm2m')
    .where((eb) =>
      eb.or([eb('source_collection', 'in', owned), eb('target_collection', 'in', owned)]),
    )
    .execute();
  const theirs = new Set([
    ...owned.map((n) => DDLManager.getTableName(n)),
    ...junctions.map((j) => j.junction_table),
  ]);
  const references: string[] = [];
  for (const name of owned) {
    for (const dep of await DDLManager.getTableDependents(db, name)) {
      if (theirs.has(dep.table)) continue;
      references.push(`${dep.table.replace(/^zvd_/, '')}.${dep.column} -> ${name}`);
    }
  }
  if (references.length > 0) throw new OwnedCollectionsReferencedError(extension, references);
  return owned;
}

/** Registered collections whose table exists. */
async function collectionsWithTable(db: Database): Promise<string[]> {
  const { rows } = await _sql<{ name: string }>`
    SELECT name FROM zvd_collections
     WHERE to_regclass(format('public.%I', 'zvd_' || name)) IS NOT NULL`.execute(db);
  return rows.map((r) => r.name);
}

/**
 * Here and on every other instance sharing the database: theirs hold the same
 * stale plans, and nothing else tells them a migration ran.
 */
async function dropStalePlans(): Promise<void> {
  await recycleActivePool();
  announcePoolRecycle();
}
