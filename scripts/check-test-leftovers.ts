#!/usr/bin/env bun
/**
 * A test run must not leave collections behind.
 *
 * This is not tidiness. Every harness run left five collections in the database
 * it ran against, each one invisible on its own. Thirty runs during one audit
 * left 163 of them — and a measurement taken in that database reported
 * authorization at **364 ms per decision**, a figure that reached two written
 * reports before anyone asked how many collections a real install has. The
 * answer was three. On a real instance the same code cost 0,93 ms.
 *
 * So the failure this gate prevents is not a dirty database. It is a measurement
 * that lies, taken in good faith, believed, and acted on.
 *
 * Run it after a suite, against the database the suite used:
 *
 *   TEST_DATABASE_URL=… bun run scripts/check-test-leftovers.ts
 *
 * A collection created by a test is identifiable: the harness names them with a
 * `Date.now()` suffix so parallel runs do not collide. That suffix is what this
 * looks for, so a real collection an operator made is never mistaken for debris.
 */

import { SQL } from 'bun';

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error('[test-leftovers] FAIL — no TEST_DATABASE_URL/DATABASE_URL.');
  console.error('A gate that cannot look is not a gate that found nothing.');
  process.exit(1);
}

const sql = new SQL(url);

/** `name_1787998730666` — the timestamp suffix every harness fixture carries. */
const FIXTURE = String.raw`_\d{10,}$`;

try {
  const collections = await sql<{ name: string }[]>`
    SELECT name FROM zvd_collections WHERE name ~ ${FIXTURE} ORDER BY name
  `;

  // A default grant revoked on a fixture: a rerun's collection of that name is
  // created without its defaults, and schema-default-revocations reads them.
  const revocations = await sql<{ resource: string }[]>`
    SELECT DISTINCT resource FROM zv_default_grant_revocations
    WHERE resource ~ ${FIXTURE} ORDER BY resource
  `;

  // A fixture's default grants, its collection gone: dropped by hand instead of
  // through `dropTestCollection`. The bunfig preload clears them after a run.
  const grants = await sql<{ resource: string }[]>`
    SELECT DISTINCT v2 AS resource FROM zvd_permissions p
    WHERE p.ptype = 'p' AND p.v2 ~ ${FIXTURE}
      AND NOT EXISTS (SELECT 1 FROM zvd_collections c WHERE c.name = p.v2)
    ORDER BY v2
  `;

  // Role links of a user that no longer exists: deleted by SQL, not `deleteUser`.
  // The bunfig preload sweeps them; any left are a new leak. (Users themselves
  // are not counted: every harness file signs its own in and keeps them.)
  const links = await sql<{ subject: string }[]>`
    SELECT DISTINCT v0 AS subject FROM zvd_permissions g
    WHERE g.ptype = 'g' AND g.v0 ~ '^[A-Za-z0-9]{32}$'
      AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = g.v0)
    ORDER BY v0
  `;
  // An engine junction whose source collection is gone: the table was dropped
  // and its m2m left. A tree source's junction keeps policies on
  // `zveltio_tree_tenants()`, so every later migration-rollback test failed.
  // Junction names are truncated with a hash, so the fixture suffix cannot find them.
  const junctions = await sql<{ name: string }[]>`
    SELECT t.tablename AS name FROM pg_tables t
    WHERE t.schemaname = 'public' AND t.tablename LIKE 'zvd\_jnc\_%'
      AND NOT EXISTS (
        SELECT 1 FROM zvd_relations r JOIN zvd_collections c ON c.name = r.source_collection
        WHERE r.junction_table = t.tablename)
    ORDER BY 1
  `;
  await sql.end();

  if (
    junctions.length === 0 &&
    collections.length === 0 &&
    revocations.length === 0 &&
    grants.length === 0 &&
    links.length === 0
  ) {
    console.log(
      '[test-leftovers] OK — the suite left no collections, revocations, grants, role links or junctions.',
    );
    process.exit(0);
  }

  console.error('[test-leftovers] FAIL — the suite left state behind:\n');
  for (const c of collections) console.error(`  collection  ${c.name}`);
  for (const r of revocations) console.error(`  revocation  ${r.resource}`);
  for (const g of grants) console.error(`  grant       ${g.resource}`);
  for (const l of links) console.error(`  role link   ${l.subject} (no such user)`);
  for (const j of junctions) console.error(`  junction    ${j.name} (no live m2m)`);
  console.error('\nUse `dropTestCollection(db, name)` from `testing/app-harness.ts` in afterAll —');
  console.error('dropping the table alone leaves the row in `zvd_collections`, which is what');
  console.error('made a database accumulate 163 of these and a measurement taken there lie.');
  process.exit(1);
} catch (err) {
  await sql.end().catch(() => {});
  console.error(
    `[test-leftovers] FAIL — could not inspect the database: ${(err as Error).message}`,
  );
  process.exit(1);
}
