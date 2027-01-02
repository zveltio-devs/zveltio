import { retryDeadlock } from '../../db/deadlock.js';
import type { Database } from '../../db/index.js';
import { getCache, readCache } from '../runtime/index.js';
import { checkPermission, principalRole, revalidateSocketsEverywhere } from './permissions.js';
import { getCurrentTenantTrx, onAfterCommit } from './tenant-context.js';
import { noteReconcile } from './reconcile-failures.js';
import { getTenantDb } from './tenant-manager.js';
import { decodeSigned, encodeSigned } from './signed-cache.js';

export interface ColumnAccess {
  /** Columns the user cannot see (filtered from GET responses) */
  hidden: Set<string>;
  /** Columns the user can see but cannot modify */
  readOnly: Set<string>;
}

const CACHE_TTL = 60; // seconds

/** Where a role's column permissions on a collection are cached. */
export function columnAccessKey(collection: string, role: string) {
  return `colperms:${collection}:${role}`;
}

/**
 * The permission that exempts an identity from column-level restrictions.
 *
 * Free-form, like every other action reaching `checkPermission` — actions are
 * not enumerated anywhere; a policy row grants one. `data:view_all` is the
 * row-level equivalent used by `getRlsFilters`, and this is deliberately NOT
 * that one: seeing every row and seeing every column are different powers, and
 * an operator who grants one should not silently grant the other.
 */
const VIEW_ALL_COLUMNS = 'view_all_columns';

export async function getColumnAccess(
  db: Database,
  collection: string,
  role: string,
  /**
   * Who is asking. Required for the exemption — without it there is none, which
   * is the refusing direction. Optional in the signature because
   * `lib/extensions/internals.ts` exposes this to extensions and an older
   * caller must not silently gain an exemption it never asked for.
   *
   * An API key is passed whole, with its `authorUserId`: see `keyColumnAccess`.
   */
  who?: string | { id: string; authorUserId?: string | null },
): Promise<ColumnAccess> {
  const userId = typeof who === 'string' ? who : who?.id;
  if (userId?.startsWith('apikey:') && !userId.startsWith('apikey:job:')) {
    return keyColumnAccess(
      db,
      collection,
      role,
      typeof who === 'string' ? null : who?.authorUserId,
    );
  }
  // The exemption is a PERMISSION, resolved for an identity — not a role name.
  //
  // This used to read `role === 'admin' || role === 'superadmin'`, and both
  // halves were wrong. `resolveUserRole` returns `SELECT role FROM "user"`, so
  // the value was the INSTANCE role, whose CHECK constraint
  // (001_initial.sql:1160) permits exactly `god | admin | manager | member`.
  // Measured against all four:
  //
  //   member  masked      manager  masked
  //   admin   NOT masked  god      MASKED
  //
  // The exemption went to a role that is not the most privileged one; the one
  // role the instance does treat as privileged was the one being restricted;
  // and `superadmin` is not assignable at all, so half the condition could
  // never fire. A column rule configured against an instance admin was
  // accepted, stored, and silently never applied.
  //
  // Restoring the intent as `role === 'god'` would have repeated the mistake in
  // a tidier spelling. `lib/tenancy/rls.ts` met the same shape and says why a
  // name is the wrong mechanism: "a string comparison against a role name is
  // invisible, unauditable and impossible to revoke."
  //
  // So god passes THROUGH the permission system rather than around it —
  // `checkPermission` returns true for a god user before consulting any policy,
  // which is where "god can do anything" is expressed once for the whole
  // engine. Everything else is deny-by-default, so today god is the only
  // identity exempt, and an operator can grant `data:view_all_columns` to a
  // named role deliberately, or revoke it, and see it in the policy table.
  //
  // Checked before the cache on purpose: the cache is keyed by collection and
  // role, and an exemption is a property of the identity.
  if (userId) {
    if (await checkPermission(userId, 'data', VIEW_ALL_COLUMNS).catch(() => false)) {
      return { hidden: new Set(), readOnly: new Set() };
    }
  }

  const cache = getCache();
  const key = columnAccessKey(collection, role);

  if (cache) {
    try {
      const cached = await readCache(cache, key);
      // Signed: this cache decides which columns a role may see, so anyone who
      // can write the key can un-hide all of them. A tampered entry decodes to
      // null and we fall through to the database.
      if (cached) {
        const parsed = decodeSigned<{ hidden: string[]; readOnly: string[] }>(
          'colperms',
          key,
          cached,
        );
        if (parsed) return { hidden: new Set(parsed.hidden), readOnly: new Set(parsed.readOnly) };
      }
    } catch {
      /* cache miss */
    }
  }

  const rows = await db
    .selectFrom('zvd_column_permissions')
    .select(['column_name', 'can_read', 'can_write'])
    .where('collection_name', '=', collection)
    .where('role', 'in', [role, '*'])
    .execute();

  const hidden = new Set<string>();
  const readOnly = new Set<string>();

  for (const row of rows as { column_name: string; can_read: boolean; can_write: boolean }[]) {
    if (!row.can_read) hidden.add(row.column_name);
    else if (!row.can_write) readOnly.add(row.column_name);
  }

  if (cache) {
    try {
      await cache.setex(
        key,
        CACHE_TTL,
        encodeSigned('colperms', key, { hidden: [...hidden], readOnly: [...readOnly] }),
      );
    } catch {
      /* non-critical */
    }
  }

  return { hidden, readOnly };
}

/**
 * A key's columns: its own rules (`role`, i.e. `api_key`, and `*`) AND its
 * issuer's, as the issuer is now — the stricter wins. Column rules match one
 * role, so a rule written for `member` never reached a member's key, which read
 * and wrote what its issuer may not. The issuer's exemption
 * (`data:view_all_columns`) covers the issuer's half only; the key itself is
 * never exempt. No issuer known — a caller that passed the key's bare id — is
 * every column hidden. A job (`apikey:job:`) has no issuer and keeps its role's.
 */
async function keyColumnAccess(
  db: Database,
  collection: string,
  role: string,
  issuer: string | null | undefined,
): Promise<ColumnAccess> {
  if (!issuer) return { hidden: new Set(['*']), readOnly: new Set(['*']) };
  const [own, theirs] = await Promise.all([
    getColumnAccess(db, collection, role),
    principalRole(issuer).then((r) => getColumnAccess(db, collection, r, issuer)),
  ]);
  const hidden = new Set([...own.hidden, ...theirs.hidden]);
  const readOnly = new Set([...own.readOnly, ...theirs.readOnly].filter((c) => !hidden.has(c)));
  return { hidden, readOnly };
}

/**
 * Change column rules with `write`, and rebuild the database's copy of them for
 * every collection it names — the write guard (`applyColumnGuard`), the masking
 * view and the seal (`sealColumns`) — in the same transaction: the rule and its
 * enforcement commit together or not at all. The copy used to follow the
 * COMMIT, and a table busy past the lock bound kept enforcing the old rules
 * until the next boot; now that table fails the change (55P03) instead.
 *
 * On the pool, as the owner: every writer of the rules is (the request role may
 * not write them), and the trigger and the view are the owner's DDL.
 */
export async function writeColumnRules<T>(
  db: Database,
  write: (trx: Database) => Promise<{ result: T; collections: string[] }>,
): Promise<T> {
  const { applyColumnGuard, sealColumns } = await import('../data/index.js');
  // As in `writeRowRules`: an index build on the table can wait for this one.
  const out = await retryDeadlock('column-rules', () =>
    db.transaction().execute(async (trx) => {
      const done = await write(trx);
      for (const c of new Set(done.collections)) {
        await applyColumnGuard(trx, c);
        await sealColumns(trx, c);
      }
      return done;
    }),
  );
  for (const c of new Set(out.collections)) await invalidateColumnPermCache(c);
  return out.result;
}

export async function invalidateColumnPermCache(collection?: string): Promise<void> {
  // The database's copy again, on the pool after the COMMIT. A writer of the
  // rules rebuilds it in its own transaction (`writeColumnRules`); this is the
  // net for one that did not, and for the readable-column cache `sealColumns`
  // drops. Loud, not fatal.
  // The masking view and the seal with it (layer 3, `sealColumns`): a rule that
  // hides a column now masks it in the view and takes it from the request roles.
  const refresh = async () => {
    try {
      const { applyColumnGuard, reconcileColumnGuards, reconcileSealedColumns, sealColumns } =
        await import('../data/index.js');
      const db = getTenantDb();
      if (collection) {
        // Each layer on its own, recorded for `db_rules` as the boot's are: a
        // failure shows there, and a success clears the boot's failure.
        const layers = [
          ['column_guards', applyColumnGuard],
          ['column_seals', sealColumns],
        ] as const;
        for (const [step, apply] of layers) {
          try {
            await apply(db, collection);
            noteReconcile(step, collection);
          } catch (err) {
            console.warn(
              `[column-guard] ${collection}: ${step} not refreshed — ${noteReconcile(step, collection, err)}`,
            );
          }
        }
      } else {
        await reconcileColumnGuards(db);
        await reconcileSealedColumns(db);
      }
    } catch (err) {
      console.warn(
        `[column-guard] ${collection ?? '*'}: trigger not refreshed — ${(err as Error).message}`,
      );
    }
  };
  if (getCurrentTenantTrx()) onAfterCommit(refresh);
  else await refresh();

  await dropColumnPermCaches(collection);
  // Open realtime subscriptions mask with the columns they resolved when they
  // opened; nothing re-resolved them until the client reconnected. Swept after
  // the commit, with the caches dropped again first — see `invalidateRlsCache`.
  if (getCurrentTenantTrx()) {
    onAfterCommit(async () => {
      await dropColumnPermCaches(collection);
      revalidateSocketsEverywhere();
    });
  } else revalidateSocketsEverywhere();
}

async function dropColumnPermCaches(collection?: string): Promise<void> {
  const cache = getCache();
  if (!cache) return;
  // Column access is cached as `colperms:<collection>:<role>`. SCAN + delete the
  // matching keys (scoped to the collection when given, else all), then drop the
  // query cache for the collection — it stores already-column-masked rows, so a
  // column-permission change must invalidate both or it's served stale.
  try {
    const pattern = collection ? `colperms:${collection}:*` : 'colperms:*';
    let cursor = '0';
    const keys: string[] = [];
    do {
      const [next, batch] = await cache.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== '0');
    if (keys.length > 0) await cache.del(...keys);
  } catch {
    /* cache unavailable */
  }
  if (collection) {
    const { invalidateQueryCacheForCollection } = await import('../data/index.js');
    await invalidateQueryCacheForCollection(collection);
  }
}

export function applyColumnAccess(
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  record: Record<string, any>,
  access: ColumnAccess,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
): Record<string, any> {
  if (access.hidden.size === 0) return record;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  const result: Record<string, any> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!access.hidden.has(k) && !access.hidden.has('*')) {
      result[k] = v;
    }
  }
  return result;
}

export function filterWritableFields(
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: Record<string, any>,
  access: ColumnAccess,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
): { data: Record<string, any>; blocked: string[] } {
  // A column the user cannot see must not be writable either — writing it
  // blind lets a role set values it can never read back, which defeats the
  // purpose of hiding it. Treat hidden as implicitly read-only.
  const hasMask =
    access.readOnly.size > 0 ||
    access.readOnly.has('*') ||
    access.hidden.size > 0 ||
    access.hidden.has('*');
  if (!hasMask) {
    return { data, blocked: [] };
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  const result: Record<string, any> = {};
  const blocked: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (
      access.readOnly.has(k) ||
      access.readOnly.has('*') ||
      access.hidden.has(k) ||
      access.hidden.has('*')
    ) {
      blocked.push(k);
    } else {
      result[k] = v;
    }
  }
  return { data: result, blocked };
}

export interface ColumnPermissionInput {
  collection_name: string;
  column_name: string;
  role: string;
  can_read: boolean;
  can_write: boolean;
}

/**
 * Sets one column permission, keyed by (collection, column, role). The admin
 * route and `POST /api/admin/schema/apply` both write through here. `owner` is
 * the extension whose load writes it; without one it is an administrator's, also
 * where an extension's stood (migration 173).
 */
export async function putColumnPermission(
  db: Database,
  data: ColumnPermissionInput,
  owner: string | null = null,
) {
  return writeColumnRules(db, async (trx) => ({
    result: await trx
      .insertInto('zvd_column_permissions')
      .values({ ...data, owner_extension: owner })
      .onConflict((oc) =>
        oc.columns(['collection_name', 'column_name', 'role']).doUpdateSet({
          can_read: data.can_read,
          can_write: data.can_write,
          owner_extension: owner,
          updated_at: new Date(),
        }),
      )
      .returningAll()
      .executeTakeFirst(),
    collections: [data.collection_name],
  }));
}

/** Removes one column permission by id; false when there was none. */
export async function deleteColumnPermission(db: Database, id: string): Promise<boolean> {
  return writeColumnRules(db, async (trx) => {
    const deleted = await trx
      .deleteFrom('zvd_column_permissions')
      .where('id', '=', id)
      .returning('collection_name')
      .executeTakeFirst();
    return { result: !!deleted, collections: deleted ? [deleted.collection_name] : [] };
  });
}
