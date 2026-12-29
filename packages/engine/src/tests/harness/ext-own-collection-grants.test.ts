/**
 * The default grants of collections extensions name (extension-api v2, entries 3
 * and 4), with manifests an older engine recorded: no manifest with `resources`
 * or `sensitiveResources` loads any more, but the row of an extension that is
 * disabled, soft uninstalled or not updated yet still holds one.
 *
 * - `execute` goes only to a collection the installed extension owns
 *   (`zvd_collections.owner_extension`) and gates an action on. It used to go to
 *   any collection of that name, whoever made it.
 * - Nothing goes to a collection withheld by its file (`defaultGrants: false`),
 *   to a virtual one, or to one a recorded manifest lists in
 *   `sensitiveResources`: the engine upgrade must not open it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { setWithheldCollections } from '../../lib/tenancy/index.js';
import {
  listActionCollections,
  reconcileDefaultGrants,
} from '../../lib/tenancy/resource-grants.js';
import {
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const S = `owngr${Date.now() % 1_000_000}`;
/** Installed, disabled, its manifest recorded by an older engine. */
const EXT = `${S}ext`;
/** Soft uninstalled, likewise. */
const SOFT = `${S}soft`;
const OWN = `${S}_own`;
/** Owned and gated, withheld by its file. */
const CLOSED = `${S}_closed`;
/** Owned and gated, virtual. */
const VIRTUAL = `${S}_virtual`;
/** Owned and gated, in the recorded `sensitiveResources`, padded as a hand writes it. */
const SENSITIVE = `${S}_sensitive`;
/** In the soft-uninstalled extension's `sensitiveResources`. */
const SOFT_SENSITIVE = `${S}_softsens`;
/** Gated on and in `resources`, but another extension's. */
const FOREIGN = `${S}_foreign`;
/** Likewise, but the operator's. */
const OPERATORS = `${S}_operators`;
/** Named by the recorded manifests, created by the operator afterwards. */
const LATER = `${S}_later`;
const LATER_SENSITIVE = `${S}_latersens`;
const OBJECTS = [OWN, CLOSED, VIRTUAL, SENSITIVE, SOFT_SENSITIVE, FOREIGN, OPERATORS];
const GATED = [OWN, CLOSED, VIRTUAL, SENSITIVE, FOREIGN, OPERATORS, LATER];
const DEFAULTS = [
  'tenant_member:create',
  'tenant_member:read',
  'tenant_member:update',
  'tenant_viewer:read',
];

d('default grants on the collections an extension names', () => {
  let db: Database;

  const grants = async (resource: string) =>
    (
      await sql<{ g: string }>`
        SELECT v0 || ':' || v3 AS g FROM zvd_permissions
         WHERE ptype = 'p' AND v1 = '*' AND v2 = ${resource} ORDER BY 1`.execute(db)
    ).rows.map((r) => r.g);
  const register = (name: string, installed: boolean, manifest: object) =>
    sql`INSERT INTO zv_extension_registry (name, display_name, is_installed, is_enabled, manifest)
        VALUES (${name}, ${name}, ${installed}, false, ${JSON.stringify(manifest)}::text::jsonb)`.execute(
      db,
    );

  beforeAll(async () => {
    ({ db } = await getTestApp());
    await ruleObjects(db, ...OBJECTS);
    await sql`UPDATE zvd_collections SET owner_extension = ${EXT}
               WHERE name IN (${sql.join([OWN, CLOSED, VIRTUAL, SENSITIVE])})`.execute(db);
    await sql`UPDATE zvd_collections SET owner_extension = 'somebody-else'
               WHERE name = ${FOREIGN}`.execute(db);
    await sql`UPDATE zvd_collections SET default_grants = false WHERE name = ${CLOSED}`.execute(db);
    await sql`UPDATE zvd_collections SET source_type = 'virtual' WHERE name = ${VIRTUAL}`.execute(
      db,
    );
    await register(EXT, true, {
      name: EXT,
      resources: GATED,
      sensitiveResources: [` ${SENSITIVE} `, LATER_SENSITIVE, 42, null],
      actions: GATED.map((resource, i) => ({
        name: `go${i}`,
        permission: { resource },
        writes: [resource],
      })),
    });
    await register(SOFT, false, { name: SOFT, sensitiveResources: [SOFT_SENSITIVE] });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${EXT}, ${SOFT})`.execute(db);
    await forgetRuleObjects(db, ...OBJECTS);
    for (const name of [LATER, LATER_SENSITIVE]) await dropTestCollection(db, name).catch(() => {});
    setWithheldCollections([]);
  });

  it('a boot adds execute on its own collection only', async () => {
    // A new process: nothing withheld until it reads the tables. No files on disk.
    setWithheldCollections([]);
    await reconcileDefaultGrants(db, '/nonexistent');
    expect(await grants(OWN)).toEqual([
      'tenant_member:create',
      'tenant_member:execute',
      ...DEFAULTS.slice(1),
    ]);
    expect(await grants(FOREIGN)).toEqual(DEFAULTS);
    expect(await grants(OPERATORS)).toEqual(DEFAULTS);
    const offered = await listActionCollections(db);
    expect(offered).toContain(OWN);
    expect(offered.filter((n) => [FOREIGN, OPERATORS].includes(n))).toEqual([]);
  });

  it('a boot opens nothing withheld, virtual, or recorded as sensitive', async () => {
    for (const name of [CLOSED, VIRTUAL, SENSITIVE, SOFT_SENSITIVE]) {
      expect([name, await grants(name)]).toEqual([name, []]);
    }
  });

  it('a collection an operator creates under such a name gets no execute, or nothing', async () => {
    for (const name of [LATER, LATER_SENSITIVE]) {
      await DDLManager.createCollection(db, {
        name,
        fields: [{ name: 'label', type: 'text' }],
      } as never);
    }
    expect(await grants(LATER)).toEqual(DEFAULTS);
    expect(await grants(LATER_SENSITIVE)).toEqual([]);
  });
});
