/**
 * Unit-to-unit shares (ADR 0080 slice a): the rows of `zv_tenant_shares` and the
 * two rules they obey, as one place for the routes and the tenant move.
 *
 *  - Same tree: owner and grantee have the same root (d3).
 *  - Never upward: the grantee is not an ancestor of the owner (owner answer 3).
 *    Sideways and downward are allowed.
 *
 * Slice b: the reach publishes the request unit's live shares
 * (`zveltio_tenant_reach` → `zveltio.share_tenants`), and a collection with a
 * share reads them in its policy (`applyTenantRLS`, `syncSharePolicies`). The
 * data paths (slices c, d) do not read them yet.
 */
import { type Kysely, sql } from 'kysely';
import { sqlState } from '../../db/bun-sql-quirks.js';
import type { Database } from '../../db/index.js';
import { withLockWaitBound } from '../../db/dynamic.js';

type Db = Database | Kysely<unknown>;

/**
 * Serialises tree moves against share writes for the rest of the transaction:
 * without it, a move committing between a share's refusal check and its insert
 * leaves a cross-tree or upward share its `pruneShares` never saw.
 * ponytail: one instance-wide lock; moves and share writes are rare admin acts.
 */
export async function lockShareTree(trx: Db): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtext('zv_tenant_shares.tree'))`.execute(
    trx as Kysely<unknown>,
  );
}

/**
 * The refusal `zveltio_tenant_share_in_tree` (migration 150) raised, or null for
 * any other error: the database's own copy of `shareRefusal`, which a share
 * written past the route (or racing it) meets as 23514.
 */
export function shareTriggerRefusal(err: unknown): 'cross_tree' | 'upward' | null {
  if (sqlState(err) !== '23514') return null;
  const m = /tenant\.share_(cross_tree|upward)\b/.exec(String((err as Error)?.message ?? ''));
  return (m?.[1] as 'cross_tree' | 'upward' | undefined) ?? null;
}

/** Why a share between these units is refused, or null when it is allowed. */
export async function shareRefusal(
  db: Db,
  owner: string,
  grantee: string,
): Promise<'cross_tree' | 'upward' | null> {
  // Both walks up to the root, depth-capped like the tree's own walks (64).
  const up = (name: string, unit: string) => sql`${sql.id(name)}(id, parent_id, d) AS (
    SELECT id, parent_id, 0 FROM zv_tenants WHERE id = ${unit}::uuid
    UNION ALL
    SELECT p.id, p.parent_id, w.d + 1
      FROM zv_tenants p JOIN ${sql.id(name)} w ON p.id = w.parent_id WHERE w.d < 64)`;
  const r = await sql<{ same_tree: boolean | null; upward: boolean }>`
    WITH RECURSIVE ${up('o', owner)}, ${up('g', grantee)}
    SELECT (SELECT id FROM o WHERE parent_id IS NULL) = (SELECT id FROM g WHERE parent_id IS NULL)
             AS same_tree,
           EXISTS (SELECT 1 FROM o WHERE id = ${grantee}::uuid AND d > 0) AS upward`.execute(
    db as Kysely<unknown>,
  );
  const row = r.rows[0];
  if (!row?.same_tree) return 'cross_tree';
  return row.upward ? 'upward' : null;
}

export interface RemovedShare {
  id: string;
  owner_tenant_id: string;
  grantee_tenant_id: string;
  collection: string;
  access: string;
}

/**
 * Delete every share touching the subtree of `moved` that the tree no longer
 * allows (cross-tree or upward). Run inside the move's transaction, after the
 * parent changed, so the move and the cleanup commit together.
 */
export async function pruneShares(db: Db, moved: string): Promise<RemovedShare[]> {
  // The shares that touch the moved subtree are the only ones a move can change.
  // One statement however many there are; `up` walks each of their units to its
  // root, as `shareRefusal` does for one share.
  const r = await sql<RemovedShare>`
    WITH RECURSIVE sub AS (SELECT zveltio_tenant_subtree(${moved}::uuid) AS id),
    touched AS (
      SELECT * FROM zv_tenant_shares
       WHERE owner_tenant_id IN (SELECT id FROM sub) OR grantee_tenant_id IN (SELECT id FROM sub)
    ),
    up(unit, id, parent_id, d) AS (
      SELECT t.id, t.id, t.parent_id, 0 FROM zv_tenants t
       WHERE t.id IN (SELECT owner_tenant_id FROM touched
                      UNION SELECT grantee_tenant_id FROM touched)
      UNION ALL
      SELECT w.unit, p.id, p.parent_id, w.d + 1
        FROM zv_tenants p JOIN up w ON p.id = w.parent_id WHERE w.d < 64
    )
    DELETE FROM zv_tenant_shares s USING touched t
     WHERE s.id = t.id
       AND (((SELECT id FROM up WHERE unit = t.owner_tenant_id AND parent_id IS NULL)
             = (SELECT id FROM up WHERE unit = t.grantee_tenant_id AND parent_id IS NULL))
              IS NOT TRUE
            OR EXISTS (SELECT 1 FROM up
                        WHERE unit = t.owner_tenant_id AND id = t.grantee_tenant_id AND d > 0))
    RETURNING s.id::text AS id, s.owner_tenant_id::text AS owner_tenant_id,
              s.grantee_tenant_id::text AS grantee_tenant_id, s.collection, s.access`.execute(
    db as Kysely<unknown>,
  );
  return r.rows;
}

/**
 * ADR 0080 d4, d6: bring the read policy of each of `collections` — its table's
 * and its m2m junctions' (ADR 0079 d5) — and the satellites' `tenant_share_read`
 * to what `zv_tenant_shares` now holds. A collection's policy changes only on its
 * first share and the removal of its last: compared before rewriting, so a share
 * that leaves the answer as it was takes no lock on the table. Run in the
 * transaction that wrote the shares, after `lockShareTree`, so two share writes
 * read each other's commit; lock waits bounded as `setReach`'s are.
 */
export async function syncSharePolicies(
  trx: Database,
  collections: Iterable<string>,
): Promise<void> {
  const names = new Set(collections);
  if (names.size === 0) return;
  const { applyTenantRLS, reconcileSatelliteTreeRead } = await import('./tenant-manager.js');
  await withLockWaitBound(trx, async (h) => {
    for (const name of names) {
      const r = await sql<{ want: boolean; has: boolean; table: boolean }>`
        SELECT c.read_reach = 'member'
                 AND EXISTS (SELECT 1 FROM zv_tenant_shares s WHERE s.collection = c.name) AS want,
               EXISTS (SELECT 1 FROM pg_policies p
                        WHERE p.schemaname = 'public' AND p.tablename = 'zvd_' || c.name
                          AND p.policyname = 'tenant_isolation'
                          AND p.qual LIKE '%zveltio_share_tenants%') AS has,
               to_regclass(format('public.%I', 'zvd_' || c.name)) IS NOT NULL AS table
          FROM zvd_collections c WHERE c.name = ${name}`.execute(h);
      const row = r.rows[0];
      if (!row || row.want === row.has) continue;
      if (row.table) await applyTenantRLS(h, `zvd_${name}`, { deferIndexes: true });
      const junctions = await sql<{ t: string }>`
        SELECT DISTINCT junction_table AS t FROM zvd_relations
         WHERE type = 'm2m' AND source_collection = ${name}
           AND to_regclass(format('public.%I', junction_table)) IS NOT NULL`.execute(h);
      for (const { t } of junctions.rows) {
        if (!/^zvd_jnc_[a-z][a-z0-9_]*$/.test(t)) continue;
        await applyTenantRLS(h, t, { deferIndexes: true, junctionOf: name });
      }
    }
    await reconcileSatelliteTreeRead(h);
  });
}
