/**
 * Turning "everyone may read everything" into rows somebody decided on.
 *
 * The enforcer denies by default: a policy granting `*` on the object only
 * counts when the grant is total (see the matcher in `permissions.ts`). That
 * leaves a practical problem — the seeded `tenant_member` and `tenant_viewer`
 * roles were expressed entirely as partial wildcards, so without something to
 * replace them an upgrade would take every ordinary user's access away, and a
 * fresh install would start with nobody able to do anything.
 *
 * This module is that something. It writes, per resource, the rows the wildcard
 * used to stand in for. The access an operator sees after the change is the
 * access they had before it; the difference is that it is now enumerable. A row
 * can be read in the UI, revoked for one collection without touching the rest,
 * and shown to an auditor. `('tenant_member', '*', '*', 'read')` could do none
 * of those things.
 *
 * A resource here is a collection, always: a rule names one, an engine object or
 * `$ext:<name>` (migration 116). An extension declares collections and gates its
 * actions on them; it invents no names (extension-api v2, entries 3 and 4).
 */
import { join } from 'node:path';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { toJsonb } from '../jsonb.js';
import { consentKeptBy } from '../manifest-capabilities.js';
import {
  DEFAULT_ROLE_GRANTS,
  EXTENSION_RESOURCE_GRANTS,
  forgetDeletedPolicies,
  getEnforcer,
  invalidateAllPermissionCaches,
  isSensitiveResource,
  publishPolicyChange,
  setWithheldCollections,
  trackPolicyWrite,
} from './permissions.js';

/**
 * Give the standard roles their default access to the collections `resources`,
 * with `execute` on those `listActionCollections` answers.
 *
 * Skips anything `isSensitiveResource` withholds and any grant an operator
 * revoked (`zv_default_grant_revocations`), and is idempotent: the unique
 * index on `zvd_permissions` makes a repeat call a no-op, so this is safe to run
 * on every boot and from every path that creates a resource.
 *
 * Returns the number of rows actually written, which is what the boot reconcile
 * logs. Zero is the normal answer and not a sign that nothing happened: on a
 * fresh install migration 034 has already written every resource it could see,
 * and on a settled install there is nothing new. It goes above zero exactly
 * when something appeared that the migration could not have known about — a
 * collection created on an older engine, an extension installed since — which
 * is the only case worth putting on an operator's screen.
 */
export async function materializeDefaultGrants(
  db: Database,
  resources: readonly string[],
): Promise<number> {
  // Its rows would be announced to every instance and put into this one's
  // model before they commit — and kept there if the caller rolled back.
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
    throw new Error(
      'materializeDefaultGrants must run on the pool, not inside a transaction: ' +
        'it publishes the grants to the other instances as soon as it writes them.',
    );
  }
  // Every caller, not only the boot reconcile: an extension load or a collection
  // create would otherwise grant on a name an unknown record keeps closed.
  await refuseUnrecorded(db);
  await loadWithheldCollections(db);
  const targets = [...new Set(resources)].filter((r) => r && !isSensitiveResource(r));
  if (targets.length === 0) return 0;
  const gated = new Set(await listActionCollections(db));
  return trackPolicyWrite(() => writeDefaultGrants(db, targets, gated));
}

/**
 * Throws while an extension with a registry row, installed or soft uninstalled,
 * has no manifest on record: one from before the engine recorded them
 * (migration 100), whose files are gone. Its v1 `sensitiveResources` are
 * unknown, so a default written now could open what they kept closed.
 */
async function refuseUnrecorded(db: Database): Promise<void> {
  const { rows } = await sql<{ name: string }>`
    SELECT DISTINCT name FROM zv_extension_registry WHERE name NOT IN (
      SELECT name FROM zv_extension_registry
       WHERE tenant_id IS NULL AND jsonb_typeof(manifest) = 'object')`.execute(db);
  if (rows.length === 0) return;
  throw new Error(
    `Extension(s) with no manifest on record: ${rows.map((r) => r.name).join('; ')}. What they ` +
      'keep closed is unknown, so no default grant is written: put their files back and ' +
      'restart the engine, or purge them.',
  );
}

/**
 * Reads into `isSensitiveResource` which collections get no default grant: those
 * their extension withholds (`defaultGrants: false`, ADR 0012); the virtual ones,
 * which open another server's records, with its credential, to whoever an
 * administrator gives access and to nobody else; and those a recorded manifest
 * still lists in `sensitiveResources`. No manifest with that key loads any more,
 * but one recorded before (disabled, soft uninstalled, not updated yet) kept them
 * closed, and an engine upgrade must not open them. Every path that grants reads
 * it first, from the tables, so a boot or a create never re-adds one.
 */
export async function loadWithheldCollections(db: Database): Promise<void> {
  const { rows } = await sql<{ name: string }>`
    SELECT name FROM zvd_collections c
     WHERE NOT c.default_grants OR c.source_type = 'virtual'
        OR EXISTS (SELECT 1 FROM zv_extension_registry r,
                     jsonb_path_query(r.manifest, '$.sensitiveResources[*]') s
                    WHERE btrim(s #>> '{}') = c.name)`.execute(db);
  setWithheldCollections(rows.map((r) => r.name));
}

async function writeDefaultGrants(
  db: Database,
  targets: string[],
  gated: ReadonlySet<string>,
): Promise<number> {
  let written = 0;
  const rules: string[][] = [];
  for (const resource of targets) {
    const grants = gated.has(resource)
      ? [...DEFAULT_ROLE_GRANTS, ...EXTENSION_RESOURCE_GRANTS]
      : DEFAULT_ROLE_GRANTS;
    for (const { role, actions } of grants) {
      for (const action of actions) {
        // RETURNING, not `numAffectedRows`. This dialect reports 0n whether or
        // not a row was written, and omits the field entirely for raw `sql`
        // executes — so the obvious version counted every install as having
        // granted nothing. It did grant; only the number was a lie, which is
        // worse than no number, because the boot line an operator reads to
        // confirm the upgrade would have stayed silent on the one boot where it
        // mattered. The gate that caught it,
        // `scripts/check-affected-rows.ts`, has since been deleted: the dialect
        // reports affected rows now, so the ban it enforced would force RETURNING
        // forever for a problem that no longer exists. The RETURNING below stays —
        // it is what makes the count true, gate or no gate.
        //
        // A triple an operator revoked stays revoked (migration 086). Checked in
        // the INSERT's own statement, not read once ahead of the loop, so a revoke
        // racing this call can only slip past within that one statement.
        const result = await sql<{ revoked: boolean; written: number }>`
          WITH r AS (
            SELECT EXISTS (SELECT 1 FROM zv_default_grant_revocations
                            WHERE role = ${role} AND resource = ${resource}
                              AND action = ${action}) AS revoked
          ), ins AS (
            INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3)
            SELECT 'p', ${role}, '*', ${resource}, ${action} FROM r WHERE NOT r.revoked
            ON CONFLICT DO NOTHING
            RETURNING id
          )
          SELECT (SELECT revoked FROM r) AS revoked, (SELECT count(*) FROM ins)::int AS written
        `.execute(db);
        const row = result.rows[0];
        if (row?.revoked) continue;
        written += row?.written ?? 0;
        rules.push([role, '*', resource, action]);
      }
    }
  }

  // A row in the table is not a grant until the enforcer has read it.
  //
  // Casbin keeps its policies in memory and `initPermissions` loads them once,
  // at boot. Both callers of this function run AFTER that: the reconcile a few
  // lines later in the boot sequence, and collection creation at any point
  // afterwards. Without this a freshly created collection answered 403 to every
  // ordinary user until a restart, with the grant sitting in the database.
  //
  // The rules go straight into the live model — never `enforcer.loadPolicy()`.
  // That one is `model.clearPolicy()`, then a SELECT, then a role-link rebuild
  // that clears the role manager and re-adds each link across awaits, and every
  // request in flight reads the same enforcer meanwhile. Measured
  // (`casbin-reload-window.test.ts`): a check during the SELECT saw no policies
  // and cached an empty policy-object index, after which every resource shared
  // one cache key — a member allowed `contacts` was then allowed `payroll`; a
  // row-rule lookup during the rebuild saw no roles and skipped the member's rule.
  // `Model.addPolicy` is synchronous and skips a rule already held, so this
  // adds exactly what the table now holds for these resources and clears nothing.
  //
  // Then the other instances, which would otherwise keep answering 403 until
  // they restart, and every cached answer: a `0` filed for one of these
  // resources a moment ago lives out its TTL in the SHARED cache otherwise.
  //
  // Non-fatal: the rows are committed either way and the next boot loads them.
  try {
    const model = (await getEnforcer()).getModel();
    const added = rules.filter((rule) => model.addPolicy('p', 'p', rule));
    if (added.length > 0) {
      publishPolicyChange({ sec: 'p', ptype: 'p', rules: added });
      await invalidateAllPermissionCaches();
    }
  } catch (err) {
    console.warn(
      '[resource-grants] wrote grants but could not add them to the enforcer; they take effect on restart:',
      (err as Error).message,
    );
  }

  return written;
}

/**
 * Record `name`'s manifest.json in `dir` on its registry row (god's), where
 * every claim reader reads it: the claim then outlives the files, as the row
 * and the data do. Called at install, enable, update and load, and at boot.
 *
 * Not over a newer version on record: a replica whose disk is still behind
 * another's update would put the older claim back. Compare-and-set on the
 * record read, so an update committing meanwhile wins. Resolves whether the
 * record now holds the manifest in `dir`.
 */
export async function recordManifest(db: Database, name: string, dir: string): Promise<boolean> {
  const manifest = await readManifestObject(dir);
  if (!manifest) return false;
  const { rows } = await sql<{ manifest: unknown }>`
    SELECT manifest FROM zv_extension_registry
     WHERE name = ${name} AND tenant_id IS NULL`.execute(db);
  if (rows.length === 0) return false;
  const held = rows[0]?.manifest ?? null;
  if (olderVersion(manifest, held)) return false;
  // What the record kept closed with v1's `sensitiveResources` stays closed: the
  // boot grants before the extension's files are applied (`defaultGrants: false`).
  const { rows: written } = await sql<{ changed: boolean }>`
    WITH put AS (UPDATE zv_extension_registry SET manifest = ${toJsonb(manifest)}
     WHERE name = ${name} AND tenant_id IS NULL
       AND ${held === null ? sql`manifest IS NULL` : sql`manifest = ${toJsonb(held)}`}
    RETURNING ${held === null ? sql`FALSE` : sql`${toJsonb(held)} <> ${toJsonb(manifest)}`} AS changed
    ), kept AS (
      UPDATE zvd_collections SET default_grants = FALSE
       WHERE owner_extension = ${name} AND default_grants AND EXISTS (SELECT 1 FROM put)
         AND name IN (SELECT btrim(s #>> '{}')
                        FROM jsonb_path_query(${toJsonb(held)}, '$.sensitiveResources[*]') s)
    ) SELECT changed FROM put`.execute(db);
  if (written.length === 0) return false;
  // A new manifest over a recorded one: the consent keeps only what it still asks for.
  if (written[0]?.changed) await pruneConsent(db, name, manifest);
  return true;
}

/**
 * Drop from `name`'s consent what `manifest` no longer declares (owner
 * decision 2026-11-08, ADR 0026 amendment). Consent was given to the code that
 * asked for it: a later version that asks again is asked again, rather than
 * inheriting it through a version that did not ask. No consent on record
 * (`NULL`, an install that predates tracking) is left alone. Compare-and-set,
 * so a decision committing meanwhile wins and this prune waits for the next
 * record. Audited.
 */
async function pruneConsent(db: Database, name: string, manifest: unknown): Promise<void> {
  const { rows } = await sql<{ granted: unknown }>`
    SELECT granted_capabilities AS granted FROM zv_extension_registry
     WHERE name = ${name} AND tenant_id IS NULL`.execute(db);
  let granted: unknown = rows[0]?.granted ?? null;
  if (typeof granted === 'string') granted = JSON.parse(granted);
  if (!Array.isArray(granted)) return;
  const kept = consentKeptBy(
    granted.filter((c): c is string => typeof c === 'string'),
    manifest,
  );
  if (kept.length === granted.length) return;
  const { rows: pruned } = await sql`
    UPDATE zv_extension_registry SET granted_capabilities = ${toJsonb([...kept].sort())}
     WHERE name = ${name} AND granted_capabilities = ${toJsonb(granted)}
    RETURNING 1`.execute(db);
  if (pruned.length === 0) return;
  // Imported here: the audit module reaches back into tenancy.
  const { auditLog } = await import('../audit.js');
  await auditLog(db, {
    type: 'extension.capabilities.pruned',
    tenantId: null,
    resourceId: name,
    resourceType: 'extension',
    metadata: {
      version: (manifest as { version?: unknown }).version ?? null,
      dropped: granted.filter((c) => !kept.includes(c)),
      kept,
    },
  }).catch(() => undefined);
}

/**
 * `dir/manifest.json` as an object, or null when it cannot be read as one. An
 * install puts it in the row it creates, so the row never exists without its
 * claim — a row with no manifest stops every default grant (`refuseUnrecorded`).
 */
export async function readManifestObject(dir: string): Promise<Record<string, unknown> | null> {
  try {
    const manifest: unknown = JSON.parse(await Bun.file(join(dir, 'manifest.json')).text());
    return manifest && typeof manifest === 'object' && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** `a`'s version orders before `b`'s. Not comparable: not older. */
function olderVersion(a: unknown, b: unknown): boolean {
  const va = (a as { version?: unknown }).version;
  const vb = (b as { version?: unknown } | null)?.version;
  if (typeof va !== 'string' || typeof vb !== 'string') return false;
  try {
    return Bun.semver.order(va, vb) < 0;
  } catch {
    return false;
  }
}

/**
 * `recordManifest` from `base` for every extension with a registry row, installed
 * or soft uninstalled (a purge deletes the row with the data). The boot backfills
 * and refreshes the record this way; a manifest that cannot be read leaves the
 * one on record as it is.
 */
export async function syncManifestsFromDisk(db: Database, base: string): Promise<void> {
  const { rows } = await sql<{ name: string }>`
    SELECT DISTINCT name FROM zv_extension_registry`.execute(db);
  for (const { name } of rows) {
    await recordManifest(db, name, join(base, name)).catch((err: Error) => {
      console.warn(`[resource-grants] ${name}: manifest not recorded:`, err.message);
    });
  }
}

/**
 * The collections that get the default `execute` (v2 entry 4): one an installed
 * extension owns (`owner_extension`, which the engine writes as it creates a
 * declared collection) and gates an action on. Of `extension` alone when named.
 *
 * Read from the registry's record, never from disk, and by owner: a manifest
 * recorded by an older engine may gate an action on a collection somebody else
 * owns, and that one gets nothing from it.
 */
export async function listActionCollections(db: Database, extension?: string): Promise<string[]> {
  const { rows } = await sql<{ name: string }>`
    SELECT c.name FROM zvd_collections c
      JOIN zv_extension_registry r ON r.name = c.owner_extension AND r.tenant_id IS NULL
     WHERE EXISTS (SELECT 1 FROM zv_extension_registry i WHERE i.name = r.name AND i.is_installed)
       AND jsonb_path_exists(r.manifest, '$.actions[*].permission.resource ? (@ == $c)',
                             jsonb_build_object('c', c.name))
       ${extension === undefined ? sql`` : sql`AND r.name = ${extension}`}`.execute(db);
  return rows.map((r) => r.name);
}

/**
 * Delete the `p` rules, and the revoked defaults, on extension `name`'s own
 * object, `$ext:<name>`, as its purge does (ADR 0002: rules on extension
 * objects are removed on purge). Resolves the rules deleted, for
 * `forgetDeletedPolicies` once the caller commits.
 *
 * A rule names an existing object (migration 116), so the extension has no
 * other: its collections' rules, an action-gated `execute` included, go with
 * their drop. Role links (`g`) name no object and stay.
 */
export async function deleteExtensionObjectRules(db: Database, name: string): Promise<string[][]> {
  const object = `$ext:${name}`;
  await sql`DELETE FROM zv_default_grant_revocations WHERE resource = ${object}`.execute(db);
  const { rows } = await sql<Record<`v${0 | 1 | 2 | 3 | 4 | 5}`, string | null>>`
    DELETE FROM zvd_permissions WHERE ptype = 'p' AND v2 = ${object}
    RETURNING v0, v1, v2, v3, v4, v5`.execute(db);
  return rows.map((r) =>
    [r.v0, r.v1, r.v2, r.v3, r.v4, r.v5].filter((v): v is string => v !== null),
  );
}

/**
 * The boot reconcile: the default grants on every collection. The manifests are
 * recorded from disk first: what `materializeDefaultGrants` withholds, and where
 * it adds `execute`, is read from the record. Resolves how many rows it wrote;
 * none while an extension has no manifest on record (`refuseUnrecorded`).
 */
export async function reconcileDefaultGrants(
  db: Database,
  extensionsBase: string,
): Promise<number> {
  await syncManifestsFromDisk(db, extensionsBase);
  const collections = await listKnownResources(db);
  try {
    return await materializeDefaultGrants(db, collections);
  } catch (err) {
    console.warn('[resource-grants] default grants not reconciled:', (err as Error).message);
    return 0;
  }
}

/**
 * Every collection name, for the boot reconcile. A collection created while the
 * engine was on an older version is picked up here rather than needing its own
 * migration.
 */
export async function listKnownResources(db: Database): Promise<string[]> {
  const { rows } = await sql<{ name: string }>`SELECT name FROM zvd_collections`.execute(db);
  return rows.map((r) => r.name);
}
