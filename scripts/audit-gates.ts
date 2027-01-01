#!/usr/bin/env bun
/**
 * Do the gates fail when they should?
 *
 * Every gate in this repository runs in CI — that much is verifiable by reading
 * the workflow. What reading cannot tell you is whether a gate would CATCH the
 * thing it names. `scripts/dr-drill.sh` was cited as evidence for a P0 for two
 * months while aborting on its first command; the row in TECHNICAL-GAPS said
 * DONE the whole time.
 *
 * So: plant the violation each gate claims to detect, run the gate, and record
 * whether it noticed. A gate that stays green on a planted violation is telling
 * us it is decoration.
 *
 * Nothing is left behind. Each case writes one file, runs one command, deletes
 * the file — and the run refuses to start if any plant path already exists, so
 * a probe can never be mistaken for somebody's own file.
 */
import { $ } from 'bun';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

// Every case plants into `../zveltio-extensions`; the gates read SIBLING_ROOT,
// which EXTENSIONS_ROOT overrides. Left set, it sends them to a tree the plants
// never reach, and the audit calls them decoration (2026-10-11,
// check-extension-views). Make every gate read the tree the plants land in.
delete process.env.EXTENSIONS_ROOT;
// The same fallback check-test-leftovers uses: a run given only DATABASE_URL
// handed check-insert-schema-match an empty SEAM_DATABASE_URL.
process.env.TEST_DATABASE_URL ??= process.env.DATABASE_URL;

type Case = {
  gate: string;
  /** The command that should FAIL once the violation is planted. */
  cmd: string;
  /** Where to plant it, and what. */
  file: string;
  body: string;
  /**
   * `append` for a gate that reads an explicit list of files and will never
   * open a new one — `check-i18n-core` is the case. The original is held in
   * memory and written back byte for byte, so the file is untouched either way.
   */
  /**
   * `replace` runs whether or not the path is already there: it stands in for an
   * existing file and puts it back byte for byte, and creates then removes one
   * when there is none.
   *
   * It exists because a build artefact is present on every developer machine and
   * absent in CI, and either half alone leaves the case unproved somewhere.
   * `create` skipped it locally under the collision rule — so the gate was
   * proved only on a fresh checkout, the one place a stale embed cannot happen.
   * A first version of `replace` inverted that exactly: it required the file, so
   * CI skipped it instead, and a skip is fatal there. Both halves, or the case
   * is decoration on one machine or the other.
   */
  mode?: 'create' | 'append' | 'replace';
  /**
   * Scripts this case exercises INDIRECTLY, when the command runs a wrapper
   * rather than the gate itself. Two cases need a wrapper: one has to seed a
   * row in the database and clean it up afterwards, the other has to remove a
   * call from a tracked file and put it back. `check-gate-coverage` reads the
   * commands to decide what is proved, and a wrapper hides the gate from it —
   * so the case says so out loud instead of the checker guessing.
   */
  proves?: string[];
  /**
   * A substring the gate's output must contain for the failure to count.
   *
   * Without this, "the command exited non-zero" is the whole test — and a gate
   * that cannot RUN also exits non-zero. Three cases here need a database, and
   * in the job where `audit:gates` runs there is none: two of them were passing
   * because the gate said "no database to build against", which is a refusal to
   * look, not a violation found. That is the exact false green this whole file
   * exists to kill, so the file now has to be honest about it too.
   */
  expect?: string;
};

/**
 * A literal `${t}` for the probe bodies below.
 *
 * Written as a string it trips `noTemplateCurlyInString`, which exists to catch
 * an interpolation somebody forgot to make a template — and here the whole point
 * is that it stays text, because it is source code being written to disk. Built
 * from pieces rather than suppressed: a rule that is right to fire deserves an
 * answer, not an exception.
 */
const INTERP = '$' + '{t}';

/**
 * `${…}` for probe bodies that are themselves TypeScript.
 *
 * Same reason as `INTERP` directly above, and the same answer: written whole it
 * trips `noTemplateCurlyInString`, and that rule is right — it exists to catch
 * an interpolation somebody forgot to make a template. Here the text IS source
 * being written to disk, so it is assembled rather than suppressed.
 */
const CURLY = (inner: string) => '$' + '{' + inner + '}';

/**
 * The `noExplicitAny` suppression marker, in pieces.
 *
 * Same reason as `INTERP` above, one rule further: `any-ratchet` counts these
 * markers across the repository, so a probe carrying a literal one makes THIS
 * file a violation of the gate it is testing. CI caught it — `scripts: 14 → 15`
 * — which is the ratchet doing its job on the file written to prove the ratchet
 * does its job.
 */
const ANY_MARKER = 'biome-' + 'ignore lint/suspicious/noExplicitAny';

/**
 * The audit-regression wrapper, shared by its two cases: one renames every
 * `auditLog(` call in a mandatory handler, the other (`--commented-out`)
 * comments them out.
 */
const AUDIT_REGRESSION_PLANT = [
  "import { readFileSync, writeFileSync } from 'node:fs';",
  '',
  "const TARGET = 'packages/engine/src/routes/admin/system-routes.ts';",
  "const original = readFileSync(TARGET, 'utf8');",
  '',
  '// `audit-inventory.ts` writes a markdown matrix into the private sibling repo',
  "// as a side effect; a probe must not rewrite somebody else's tree, so it is",
  '// told not to. (This used to read and restore docs/platform/audit-coverage.md,',
  '// which had moved: the read threw, and the throw was counted as the gate',
  '// catching its violation — found 2026-10-12, E02.)',
  "const env = { ...process.env, AUDIT_INVENTORY_SKIP_PRIVATE: '1' };",
  '',
  'let code = 1;',
  'try {',
  '  // Neutralise every audit call in the file: renamed, or commented out.',
  "  const to = process.argv.includes('--commented-out') ? '// auditLog(' : 'noAuditPlanted(';",
  "  writeFileSync(TARGET, original.replaceAll('auditLog(', to));",
  "  const inv = Bun.spawnSync(['bun', 'run', 'scripts/audit-inventory.ts'], {",
  '    env,',
  "    stdout: 'inherit',",
  "    stderr: 'inherit',",
  '  });',
  '  if (inv.exitCode !== 0) {',
  '    code = inv.exitCode ?? 1;',
  '  } else {',
  "    const res = Bun.spawnSync(['bun', 'run', 'scripts/audit-regression-check.ts'], {",
  "      stdout: 'inherit',",
  "      stderr: 'inherit',",
  '    });',
  '    code = res.exitCode ?? 1;',
  '  }',
  '} finally {',
  '  writeFileSync(TARGET, original);',
  '}',
  'process.exit(code);',
  '',
].join('\n');

const CASES: Case[] = [
  {
    // The meta-gate, on itself. Nothing proved that IT would notice a gate that
    // stays green — its own correctness rested on reading it. It cannot plant
    // into its own source, so it reads extra cases from a file, and this plants
    // one whose command always succeeds. A run that does not call that
    // decoration is a run that would have missed every dead gate.
    gate: 'audit-gates',
    cmd: 'AUDIT_GATES_ONLY=plant-decoration bun run scripts/audit-gates.ts',
    file: 'quality-gates/audit-gates-extra-cases.json',
    body: '[\n  {\n    "gate": "plant-decoration",\n    "cmd": "true",\n    "file": "quality-gates/plant-decoration-target.txt",\n    "body": "planted by audit-gates, for audit-gates\\n"\n  }\n]\n',
  },
  {
    // Every message key an extension's Studio page renders must belong to that
    // extension. A page borrowing another extension's namespace works only
    // while both are installed; uninstall the owner and the label renders as a
    // raw key. Ratcheted, so the plant is a NEW borrower.
    gate: 'check-extension-i18n-ownership',
    cmd: 'bun run scripts/check-extension-i18n-ownership.ts',
    file: '../zveltio-extensions/crm/studio/pages/plant-borrow.svelte',
    body: [
      '<script lang="ts">',
      "  import { m } from '#lib/i18n.svelte.js';",
      '</script>',
      '',
      "<h1>{m['communications.mail.subject']()}</h1>",
      '',
    ].join('\n'),
  },
  {
    // A source file outside every review section. `--sections` lists untracked
    // files too, so a created probe is visible to it (the full inventory, which
    // needs the private ledger, does not run here).
    gate: 'review-inventory',
    cmd: 'bun run scripts/review-inventory.ts --sections',
    file: 'packages/engine/src/plant-no-section.ts',
    body: 'export const plant = 1;\n',
  },
  {
    // The gate splits severity: `schema.ts` drift alone is a warning, and it
    // exits non-zero only on the kind that crashes at runtime — a `zv_*` table
    // or a column the code queries and no migration creates. Two earlier plants
    // (an orphan interface; a column no table has) both left it green, which is
    // recorded in the baseline; this is the shape that does not.
    gate: 'schema-drift-check',
    cmd: 'bun run scripts/schema-drift-check.ts',
    file: 'packages/engine/src/routes/plant-missing-table.ts',
    body: [
      "import { Hono } from 'hono';",
      "import type { Database } from '../db/index.js';",
      '',
      'export function plantMissingTableRoutes(db: Database): Hono {',
      '  const app = new Hono();',
      "  app.get('/plant', async (c) => {",
      "    const rows = await db.selectFrom('zv_plant_missing_table').selectAll().execute();",
      '    return c.json(rows);',
      '  });',
      '  return app;',
      '}',
      '',
    ].join('\n'),
  },
  {
    // A Studio page in the engine that talks to `/ext/*` but that no extension
    // declares is an orphan: the extension can be uninstalled and the page
    // stays, pointing at routes that are gone.
    gate: 'check-extension-page-ownership',
    cmd: 'bun run scripts/check-extension-page-ownership.ts',
    file: 'packages/studio/src/routes/(admin)/plant-orphan/+page.svelte',
    body: [
      '<script lang="ts">',
      "  const res = fetch('/ext/plant-orphan/data');",
      '</script>',
      '',
      '<p>{res}</p>',
      '',
    ].join('\n'),
  },
  {
    // A privileged handler on the MANDATORY list must keep its `auditLog()`
    // call. The violation is therefore a REMOVAL, not an addition — a new
    // unaudited route is not on the list and changes nothing, which a first
    // version of this case learned by staying green.
    //
    // So the plant is a script: it strips one `auditLog(` call from a mandatory
    // handler, runs the two real commands CI runs, restores the file in a
    // `finally`, and answers with the gate's own exit code.
    gate: 'audit-regression-check',
    expect: 'have no auditLog() call',
    cmd: 'bun run scripts/plant-audit-regression.ts',
    proves: ['scripts/audit-regression-check.ts', 'scripts/audit-inventory.ts'],
    file: 'scripts/plant-audit-regression.ts',
    body: AUDIT_REGRESSION_PLANT,
  },
  {
    // The call commented out rather than renamed. `// await auditLog(…)` used to
    // count as the handler being audited, so the compliance report said yes.
    gate: 'audit-regression-check (commented-out call)',
    expect: 'have no auditLog() call',
    cmd: 'bun run scripts/plant-audit-regression.ts --commented-out',
    proves: ['scripts/audit-regression-check.ts', 'scripts/audit-inventory.ts'],
    file: 'scripts/plant-audit-regression.ts',
    body: AUDIT_REGRESSION_PLANT,
  },
  {
    // A test run must not leave collections or grants behind. The
    // violation lives in the DATABASE, not in a file, so the plant is a script
    // that seeds one and then runs the real gate, passing its exit code back.
    // The gate under test is the real one; only the leftover is manufactured.
    gate: 'check-test-leftovers',
    expect: 'plantleft_',
    cmd: 'bun run scripts/plant-test-leftover.ts',
    proves: ['scripts/check-test-leftovers.ts'],
    file: 'scripts/plant-test-leftover.ts',
    body: [
      "import { sql } from 'kysely';",
      "import { createDb } from '../packages/engine/src/db/index.js';",
      '',
      'const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;',
      'if (!url) process.exit(2);',
      'const db = createDb(url);',
      'const name = `plantleft_' + CURLY('Date.now()') + '`;',
      'try {',
      '  await sql`INSERT INTO zvd_collections (name, display_name) VALUES (' +
        CURLY('name') +
        ', ' +
        CURLY('name') +
        ')`.execute(db);',
      '} finally {',
      '  await db.destroy().catch(() => {});',
      '}',
      '',
      "const proc = Bun.spawnSync(['bun', 'run', 'scripts/check-test-leftovers.ts'], {",
      "  stdout: 'inherit',",
      "  stderr: 'inherit',",
      '});',
      '',
      '// Clean up before answering, so the plant does not outlive the probe.',
      'const db2 = createDb(url);',
      'try {',
      '  await sql`DELETE FROM zvd_collections WHERE name = ' + CURLY('name') + '`.execute(db2);',
      '} finally {',
      '  await db2.destroy().catch(() => {});',
      '}',
      'process.exit(proc.exitCode ?? 0);',
      '',
    ].join('\n'),
  },
  {
    // Lints NEW migrations for upgrade hazards. In CI it takes the file list
    // from `git diff`, which a planted file cannot appear in — a plant that is
    // never seen proves nothing — so the file is handed to it explicitly, which
    // is the same code path with the same linter.
    gate: 'check-migration-safety',
    cmd: 'bun run scripts/check-migration-safety.ts packages/engine/src/db/migrations/sql/999_plant_hazard.sql',
    file: 'packages/engine/src/db/migrations/sql/999_plant_hazard.sql',
    body: [
      '-- planted by audit-gates: a hazard squawk must refuse.',
      '-- Adding a NOT NULL column with no default rewrites the whole table and',
      '-- fails outright on any existing row.',
      'ALTER TABLE zv_settings ADD COLUMN plant_hazard text NOT NULL;',
      '',
    ].join('\n'),
  },
  {
    // Studio build output must carry a version marker matching the engine.
    // A marker naming a different version is exactly the stale embed the gate
    // exists to refuse.
    gate: 'check-studio-embed-freshness',
    cmd: 'REQUIRE_STUDIO_DIST=1 bun run scripts/check-studio-embed-freshness.ts',
    file: 'packages/studio/dist/.zveltio-studio-version',
    // `replace`, because this path EXISTS on every machine where anyone has
    // built the Studio — which is every machine where this gate matters. Under
    // the collision rule it was skipped there and proved only on a fresh
    // checkout, so the one environment that could not exercise it was the
    // developer's own. The original is read before the plant and written back
    // afterwards, the same way `append` already does.
    mode: 'replace',
    body: '0.0.0-planted\n',
  },
  {
    // Internal documents must not be tracked in a public repository, and a
    // commit that publishes them is not undone by deleting them afterwards.
    // The `.gitignore` rule is the fix; the gate is what notices when the rule
    // stops working.
    //
    // Planted on `.gitignore` rather than by staging a file, because the gate's
    // first check reads the git INDEX and a plant that only writes to disk would
    // never reach it. This exercises the second check, which exists precisely
    // because the first one alone would pass a repository whose rule someone had
    // deleted — right up until the next `git add`.
    gate: 'check-private-docs-untracked',
    cmd: 'bun run scripts/check-private-docs-untracked.ts',
    file: '.gitignore',
    mode: 'replace',
    body: 'node_modules\n',
  },
  {
    // A security rule is implemented ONCE. Every hand-written dispatch over a
    // filter operator so far has covered the comparisons and silently dropped
    // `in`/`not_in` — which means a row policy written with `in` stopped
    // applying, quietly, on that path.
    gate: 'check-duplicate-rules',
    cmd: 'bun run scripts/check-duplicate-rules.ts',
    file: 'packages/engine/src/lib/plant-duplicate-rule.ts',
    body: [
      'export function plantDuplicateRule(cond: { op: string; value: unknown }): string {',
      "  if (cond.op === 'eq') return '=';",
      "  if (cond.op === 'neq') return '!=';",
      "  return '?';",
      '}',
      '',
    ].join('\n'),
  },
  {
    // The SDK carries a copy of the shared Studio vocabulary. A key added to
    // the source without regenerating leaves the copy stale, and `--check` is
    // the mode CI runs.
    gate: 'sync-shared-message-keys',
    cmd: 'bun run scripts/sync-shared-message-keys.ts --check',
    // Planted on the generated COPY, not on the source. Appending to the source
    // would be appending to JSON, and the gate would then fail on a parse error
    // rather than on the drift it exists to catch — a plant that passes for the
    // wrong reason proves nothing.
    file: 'packages/sdk/src/validate/shared-message-keys.ts',
    mode: 'append',
    body: '\n// planted by audit-gates: the copy no longer matches its source\n',
  },
  {
    // The view/2 types and JSON Schema are generated from
    // packages/sdk/src/view/schema.ts (ADR 0042). Planted on a generated file,
    // as above: a hand edit there is the drift the gate catches.
    gate: 'gen-view-spec',
    expect: 'view/2 spec drift',
    cmd: 'bun run scripts/gen-view-spec.ts --check',
    file: 'packages/sdk/src/view/types.generated.ts',
    mode: 'append',
    body: '\n// planted by audit-gates: the types no longer match their source\n',
  },
  {
    // v2.d.ts promises a member that the live types do not have: what a member
    // removed from the SDK looks like.
    gate: 'check:extension-api',
    expect: 'error TS',
    cmd: 'bun run check:extension-api',
    file: 'packages/sdk/extension-api/v2.d.ts',
    mode: 'append',
    body: '\nexport interface ActionHost {\n  plantedByAuditGates(): void;\n}\n',
  },
  {
    // The second artefact: the published JSON Schema, which the engine loads.
    gate: 'gen-view-spec (JSON Schema)',
    expect: 'view/2 spec drift',
    cmd: 'bun run scripts/gen-view-spec.ts --check',
    file: 'packages/sdk/schemas/view-2.schema.json',
    mode: 'append',
    body: '\n',
  },
  {
    gate: 'gen-manifest-schema',
    expect: 'is stale',
    cmd: 'bun run scripts/gen-manifest-schema.ts --check',
    file: 'packages/sdk/schemas/extension-manifest.schema.json',
    mode: 'append',
    body: '\n',
  },
  {
    // Every contract answer gone, against the commit this runs on, and nothing
    // about it in the changelog.
    gate: 'check-api-answers',
    expect: 'a client may not survive',
    cmd: 'BASE_REF=HEAD bun run scripts/check-api-answers.ts',
    file: 'packages/engine/src/routes/api-answers.json',
    mode: 'replace',
    body: '{}\n',
  },
  {
    // A route that stays and answers less.
    gate: 'check-api-answers (a field gone)',
    expect: 'DELETE /api/admin/api-keys/:id (200): success is gone',
    cmd: 'BASE_REF=HEAD bun run scripts/check-api-answers.ts',
    file: 'packages/engine/src/routes/api-answers.json',
    mode: 'replace',
    body: '{ "DELETE /api/admin/api-keys/:id": { "200": { "type": "object" } } }\n',
  },
  {
    // A hand edit, or a schema left behind when ManifestSchema changed.
    gate: 'gen-manifest-schema (replaced)',
    expect: 'is stale',
    cmd: 'bun run scripts/gen-manifest-schema.ts --check',
    file: 'packages/sdk/schemas/extension-manifest.schema.json',
    mode: 'replace',
    body: '{ "type": "object" }\n',
  },
  {
    // A first-party extension with a key the schema does not know: it would not load.
    gate: 'gen-manifest-schema (a refused manifest)',
    expect: 'unknown key "permision"',
    cmd: 'bun run scripts/gen-manifest-schema.ts --check',
    file: '../zveltio-extensions/plant-unknown-key/manifest.json',
    body: '{ "name": "plant-unknown-key", "permision": [] }\n',
  },
  {
    // What the database looks like after a real install, recorded so a change
    // to it has to be deliberate. Touch the record and the comparison fails —
    // which is the whole mechanism.
    gate: 'schema-snapshot',
    expect: 'no longer matches',
    cmd: 'bun run scripts/schema-snapshot.ts',
    file: 'packages/engine/src/db/installed-schema.snapshot.txt',
    mode: 'append',
    body: '\n-- planted by audit-gates: a line the installed schema does not have\n',
  },
  {
    // Coverage ratchet. It reads an lcov rather than measuring, so the plant is
    // an lcov: one file, one line, uncovered. Nothing else in the run is
    // touched, and the gate is pointed at it explicitly.
    gate: 'coverage-gate',
    cmd: 'bun run scripts/coverage-gate.ts packages/engine/plant-coverage.lcov',
    file: 'packages/engine/plant-coverage.lcov',
    body: [
      'SF:packages/engine/src/lib/plant.ts',
      'DA:1,0',
      'LF:1',
      'LH:0',
      'end_of_record',
      '',
    ].join('\n'),
  },
  {
    // An extension declares its Studio pages in its manifest; each page names a
    // view file that has to exist and to be a valid `view/2`. A
    // manifest promising a page it does not ship is the failure.
    gate: 'check-extension-views',
    cmd: 'bun run scripts/check-extension-views.ts',
    file: '../zveltio-extensions/plant-view-ext/manifest.json',
    body: JSON.stringify(
      {
        name: 'plant-view-ext',
        version: '1.0.0',
        studio: { pages: [{ path: 'plant', schema: 'plant-missing.json' }] },
      },
      null,
      2,
    ),
  },
  {
    // An in-process extension reading `process.env` sees the ENGINE's whole
    // environment — every secret it was ever given. The contract is
    // `ctx.config.vars`, and the gate exists because four of twelve extensions
    // reached for the environment anyway.
    gate: 'check-ambient-authority',
    cmd: 'bun run scripts/check-ambient-authority.ts',
    file: '../zveltio-extensions/crm/engine/plant-ambient.ts',
    body: [
      'export function plantAmbient(): string | undefined {',
      '  return process.env.DATABASE_URL;',
      '}',
      '',
    ].join('\n'),
  },
  {
    // `Bun.env` is the same object under the runtime's own name, and the
    // spelling AGENTS.md steers contributors toward. A `process.env`-only
    // pattern let it through.
    gate: 'check-ambient-authority (Bun.env)',
    cmd: 'bun run scripts/check-ambient-authority.ts',
    file: '../zveltio-extensions/crm/engine/plant-ambient-bun.ts',
    body: [
      'export function plantAmbient(): string | undefined {',
      '  return Bun.env.DATABASE_URL;',
      '}',
      '',
    ].join('\n'),
  },
  {
    // The embedded worker runtime must be the one in the repository. It is
    // generated from this source and carries its hash, so touching the source
    // without regenerating is exactly the drift the gate exists for.
    gate: 'check-worker-source-fresh',
    cmd: 'bun run scripts/check-worker-source-fresh.ts',
    file: 'packages/engine/src/lib/worker-extension-runtime.ts',
    mode: 'append',
    body: '\n// planted by audit-gates: source changed without regenerating the embedded copy\n',
  },
  {
    // A handler that writes twice must say so. Ratcheted, so the plant has to
    // be a NEW handler above the baseline, not an edit to a recorded one.
    gate: 'check-atomic-writes',
    cmd: 'bun run scripts/check-atomic-writes.ts',
    file: 'packages/engine/src/routes/plant-atomic-routes.ts',
    body: [
      "import { Hono } from 'hono';",
      "import type { Database } from '../db/index.js';",
      '',
      'export function plantAtomicRoutes(db: Database): Hono {',
      '  const app = new Hono();',
      "  app.post('/plant', async (c) => {",
      "    await db.insertInto('zv_settings').values({ key: 'a', value: '1' }).execute();",
      "    await db.insertInto('zv_settings').values({ key: 'b', value: '2' }).execute();",
      '    return c.json({ ok: true });',
      '  });',
      '  return app;',
      '}',
      '',
    ].join('\n'),
  },
  {
    // The lint-warning ratchet. `isNaN` is a warning (noGlobalIsNan), so a new
    // file carrying two of them lands above the recorded count.
    gate: 'lint-warning-ratchet',
    cmd: 'bun run scripts/lint-warning-ratchet.ts',
    file: 'packages/engine/src/lib/plant-lint-warning.ts',
    body: [
      'export function plantWarning(a: unknown, b: unknown): boolean {',
      '  return isNaN(a as number) || isNaN(b as number);',
      '}',
      '',
    ].join('\n'),
  },
  {
    // A static path registered AFTER a same-method param path is unreachable:
    // the param route wins and captures the static segment. The gate exists
    // because that shipped once — `GET /api/flows/dlq` matched `/:id`, and
    // `WHERE id = 'dlq'` on a uuid column answered 500.
    gate: 'route-collision-check',
    cmd: 'bun run scripts/route-collision-check.ts',
    file: 'packages/engine/src/routes/plant-collision-routes.ts',
    body: [
      "import { Hono } from 'hono';",
      '',
      'export function plantCollisionRoutes(): Hono {',
      '  const app = new Hono();',
      "  app.get('/:id', (c) => c.json({ id: c.req.param('id') }));",
      "  app.get('/dlq', (c) => c.json({ ok: true }));",
      '  return app;',
      '}',
      '',
    ].join('\n'),
  },
  {
    // The same collision, in an extension the gate cannot open. A missing
    // sibling used to drop 75 of 112 route files and still print the all-clear,
    // so this runs with the sibling pointed at nothing: the answer must be a
    // refusal, never "no collisions".
    gate: 'route-collision-check (sibling missing)',
    expect: '[route-collision] FAIL',
    cmd: 'EXTENSIONS_ROOT=/nonexistent-zveltio-extensions bun run scripts/route-collision-check.ts',
    file: '../zveltio-extensions/crm/engine/plant-collision-routes.ts',
    body: [
      "import { Hono } from 'hono';",
      '',
      'export function plantCollisionRoutes(): Hono {',
      '  const app = new Hono();',
      "  app.get('/:id', (c) => c.json({ id: c.req.param('id') }));",
      "  app.get('/dlq', (c) => c.json({ ok: true }));",
      '  return app;',
      '}',
      '',
    ].join('\n'),
  },
  {
    // A router built on `poolDb` needs a SECOND connection while the request is
    // already holding one for its tenant transaction. At `c = DB_POOL_MAX` the
    // second can never arrive, so the instance stops rather than slows — which
    // is why the gate wants such a router listed in TXN_SKIP_PREFIXES.
    gate: 'check-pooldb-txn-skip',
    cmd: 'bun run scripts/check-pooldb-txn-skip.ts',
    file: 'packages/engine/src/routes/index.ts',
    mode: 'append',
    body: [
      '',
      '// planted by audit-gates: a poolDb router with no TXN_SKIP_PREFIXES entry',
      "// app.route('/api/plantpool', plantPoolRoutes(poolDb, auth));",
      '',
    ].join('\n'),
  },
  {
    // The `.catch` must swallow a QUERY — the gate looks for `.execute(` or a
    // `sql` template in what the `.catch` is chained onto. A `.catch` on any other call is not the
    // thing it is hunting, and a first version of this probe planted exactly
    // that and reported a working gate as decoration.
    gate: 'check-fabricated-success',
    cmd: 'bun run scripts/check-fabricated-success.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'export async function probe(db: unknown) {\n' +
      '  return sql`SELECT 1`.execute(db as never).catch(() => ({ rows: [] }));\n}\n',
  },
  {
    // The catch far below its query. The gate used to look four lines back, so
    // a `.then(…)` body in between hid the same `.catch(() => [])` (E02).
    gate: 'check-fabricated-success (catch far from query)',
    cmd: 'bun run scripts/check-fabricated-success.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'export async function probe(db: unknown) {\n' +
      '  return sql`SELECT 1`\n' +
      '    .execute(db as never)\n' +
      '    .then((r) => {\n' +
      '      const rows = r.rows;\n' +
      '      // long enough to push the catch\n' +
      '      // past any fixed line window\n' +
      '      return rows;\n' +
      '    })\n' +
      '    .catch(() => []);\n}\n',
  },
  {
    // The fallback extracted to a name: no inline arrow for a pattern to see.
    gate: 'check-fabricated-success (named fallback)',
    cmd: 'bun run scripts/check-fabricated-success.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'const noRows = () => ({ rows: [] });\n' +
      'export async function probe(db: unknown) {\n' +
      '  return sql`SELECT 1`.execute(db as never).catch(noRows);\n}\n',
  },
  {
    // An empty collection built by a constructor: `new Map()` says "there are
    // none" as plainly as `[]`, and the literal-only check let it through (E02).
    gate: 'check-fabricated-success (empty Map)',
    cmd: 'bun run scripts/check-fabricated-success.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'export async function probe(db: unknown) {\n' +
      '  return sql`SELECT 1`.execute(db as never).catch(() => new Map());\n}\n',
  },
  {
    // A route handler reaching for a tenant table on `poolDb` — the handle with
    // no tenant binding, where the route's own `db` is the request-scoped proxy.
    // Planted under `routes/` because that is the only tree the gate walks.
    gate: 'check-tenant-table-on-pool',
    cmd: 'bun run scripts/check-tenant-table-on-pool.ts',
    file: 'packages/engine/src/routes/__gate_probe.ts',
    body:
      "import type { Database } from '../db/index.js';\n" +
      'export const probe = (poolDb: Database) =>\n' +
      "  poolDb.selectFrom('zv_api_keys').selectAll().execute();\n",
  },
  {
    // The same read inside a transaction opened on the pool: `trx` is as
    // unbound as `poolDb`, and the gate used to match the name `poolDb` only.
    gate: 'check-tenant-table-on-pool (pool transaction)',
    cmd: 'bun run scripts/check-tenant-table-on-pool.ts',
    file: 'packages/engine/src/routes/__gate_probe.ts',
    body:
      "import type { Database } from '../db/index.js';\n" +
      'export const probe = (poolDb: Database) =>\n' +
      '  poolDb.transaction().execute(async (trx) => {\n' +
      "    await trx.selectFrom('zv_api_keys').selectAll().execute();\n" +
      '  });\n',
  },
  {
    // The pool handed to a router under another name — `backupRoutes(poolDb)` is
    // `function backupRoutes(db)` inside. The gate matched the text `poolDb.`
    // and never judged a site written on `db`.
    gate: 'check-tenant-table-on-pool (pool under another name)',
    cmd: 'bun run scripts/check-tenant-table-on-pool.ts',
    file: 'packages/engine/src/routes/__gate_probe.ts',
    body:
      "import type { Database } from '../db/index.js';\n" +
      'function probeRoutes(db: Database) {\n' +
      "  return db.selectFrom('zv_api_keys').selectAll().execute();\n" +
      '}\n' +
      'export const probe = (poolDb: Database) => probeRoutes(poolDb);\n',
  },
  {
    // A route reading a record-attached table (comments) with no record gate.
    gate: 'check-record-attached-reads',
    cmd: 'bun run scripts/check-record-attached-reads.ts',
    file: 'packages/engine/src/routes/__gate_probe.ts',
    body:
      "import type { Database } from '../db/index.js';\n" +
      'export const probe = (db: Database) =>\n' +
      "  db.selectFrom('zv_record_comments').selectAll().execute();\n",
  },
  {
    // The same read, after a gated route, on a router not named `app`. The
    // gate used to know `app|router|r` only, so `admin.get(` read as part of the
    // gated route above it.
    gate: 'check-record-attached-reads (other router name)',
    cmd: 'bun run scripts/check-record-attached-reads.ts',
    file: 'packages/engine/src/routes/__gate_probe.ts',
    body:
      "import { Hono } from 'hono';\n" +
      "import { recordReadable } from '../lib/data/index.js';\n" +
      'export const probe = (db: never, app: Hono) => {\n' +
      '  const admin = new Hono();\n' +
      "  app.get('/a', async (c) => c.json(await recordReadable(db, db, 'x', 'y', { id: 'u' }, 'session')));\n" +
      "  admin.get('/b', async (c) => c.json(await (db as any).selectFrom('zv_revisions').execute()));\n" +
      '};\n',
  },
  {
    // A route whose only "gate" is the gate's name in a comment.
    gate: 'check-record-attached-reads (gate named in a comment)',
    cmd: 'bun run scripts/check-record-attached-reads.ts',
    file: 'packages/engine/src/routes/__gate_probe.ts',
    body:
      "import { Hono } from 'hono';\n" +
      'export const probe = (db: never, app: Hono) =>\n' +
      "  app.get('/b', async (c) => {\n" +
      '    // recordReadable( is asked elsewhere\n' +
      "    return c.json(await (db as any).selectFrom('zv_revisions').execute());\n" +
      '  });\n',
  },
  {
    // A backtick inside an SQL `--` comment, which ends the template early.
    gate: 'check-sql-template-backticks',
    cmd: 'bun run scripts/check-sql-template-backticks.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'export const q = sql`\n' +
      '  -- DML on all of `public` is what made this reachable\n' +
      '  SELECT 1\n' +
      '`;\n',
  },
  {
    gate: 'check-raw-sql-identifiers',
    cmd: 'bun run scripts/check-raw-sql-identifiers.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'export const d = (t: string) => sql.raw(`DROP TABLE "' +
      INTERP +
      '"`);\n',
  },
  {
    // The two-line form, which the gate could not see until this audit.
    gate: 'check-raw-sql-identifiers (multi-line call)',
    cmd: 'bun run scripts/check-raw-sql-identifiers.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body:
      "import { sql } from 'kysely';\n" +
      'export const d = (t: string) => sql\n  .raw(`DROP TABLE "' +
      INTERP +
      '"`);\n',
  },
  {
    gate: 'check-numeric-string-arithmetic',
    cmd: 'bun run scripts/check-numeric-string-arithmetic.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body: "export function total(row: { amount: string }) {\n  return '0' + row.amount;\n}\n",
  },
  {
    // The string on the left: `row.amount + 1` concatenates to '101' as surely
    // as `'0' + row.amount` does.
    gate: 'check-numeric-string-arithmetic (string on the left)',
    cmd: 'bun run scripts/check-numeric-string-arithmetic.ts',
    file: 'packages/engine/src/lib/__gate_probe.ts',
    body: 'export function total(row: { amount: string }) {\n  return row.amount + 1;\n}\n',
  },
  {
    // A variable the engine reads that scripts/env-classification.ts does not
    // classify (DR-26 step 1).
    gate: 'gen-env-reference (unclassified variable)',
    expect: 'not classified',
    cmd: 'bun run scripts/gen-env-reference.ts --check',
    file: 'packages/engine/src/lib/__gate_probe_env.ts',
    body: "export const plant = process.env.PLANTED_UNCLASSIFIED_VARIABLE ?? 'x';\n",
  },
  {
    // The generated reference edited by hand, or left behind by a code change.
    gate: 'gen-env-reference (stale file)',
    expect: 'is stale',
    cmd: 'bun run scripts/gen-env-reference.ts --check',
    file: 'docs/platform/environment-reference.md',
    mode: 'append',
    body: '\n',
  },
  {
    // llms.txt edited by hand, or docs/agents.md changed without regenerating it.
    gate: 'gen-llms-txt (stale file)',
    expect: 'is stale',
    cmd: 'bun run scripts/gen-llms-txt.ts --check',
    file: 'llms.txt',
    mode: 'append',
    body: '\n',
  },
  {
    // The agent reference citing a document that does not exist (moved or renamed).
    gate: 'gen-llms-txt (missing document)',
    expect: 'do not exist',
    cmd: 'bun run scripts/gen-llms-txt.ts --check',
    file: 'docs/agents.md',
    mode: 'append',
    body: '\nSee [gone](engine/__gate_probe_missing.md).\n',
  },
  {
    // A registered operational mode read outside the register (ADR 0058 d4):
    // the register must stay the only reader, as `env.NAME` here shows.
    gate: 'gen-operational-modes (direct read)',
    expect: 'read outside the register',
    cmd: 'bun run scripts/gen-operational-modes.ts --check',
    file: 'packages/engine/src/lib/__gate_probe_modes.ts',
    body:
      'export function plant(env: Record<string, string | undefined>): boolean {\n' +
      "  return env.ZVELTIO_SINGLE_INSTANCE === '1';\n" +
      '}\n',
  },
  {
    // A read through a helper that takes the name as an argument: the
    // `.NAME` / `['NAME']` patterns above see only `env[n]` inside it.
    gate: 'gen-operational-modes (read through a helper)',
    expect: 'read through a helper',
    cmd: 'bun run scripts/gen-operational-modes.ts --check',
    file: 'packages/engine/src/lib/__gate_probe_modes.ts',
    body:
      "const flag = (n: string): boolean => process.env[n] === '1';\n" +
      "export const plant = (): boolean => flag('ZVELTIO_SINGLE_INSTANCE');\n",
  },
  {
    // A guard that reads unset NODE_ENV as development (ADR 0058, owner
    // 2026-11-17): only isProduction() may answer "is this production?".
    gate: 'gen-operational-modes (NODE_ENV compared with production)',
    expect: 'ask isProduction()',
    cmd: 'bun run scripts/gen-operational-modes.ts --check',
    file: 'packages/engine/src/lib/__gate_probe_modes.ts',
    body:
      'export function plant(env: Record<string, string | undefined>): boolean {\n' +
      "  return env.NODE_ENV !== 'production';\n" +
      '}\n',
  },
  {
    // A literal read, which `bun build` without the define inlines as "development".
    gate: 'gen-operational-modes (literal process.env.NODE_ENV)',
    expect: 'ask nodeEnv() or isProduction()',
    cmd: 'bun run scripts/gen-operational-modes.ts --check',
    file: 'packages/engine/src/lib/__gate_probe_modes.ts',
    body: "export const plant = (): boolean => process.env.NODE_ENV === 'test';\n",
  },
  {
    // The register changed and the docs table was not regenerated.
    gate: 'gen-operational-modes (stale table)',
    expect: 'does not match the register',
    cmd: 'bun run scripts/gen-operational-modes.ts --check',
    file: 'packages/engine/src/lib/operational-modes.ts',
    mode: 'append',
    body: "\nObject.assign(MODES.ZVELTIO_SINGLE_INSTANCE, { when: 'planted by audit-gates' });\n",
  },
  {
    // An environment variable read by the engine and documented nowhere. The
    // plant is a NEW name, because the gate is a ratchet over a baseline that is
    // currently empty — the 59 that existed are all documented now.
    gate: 'check-env-documented',
    cmd: 'bun run scripts/check-env-documented.ts',
    file: 'packages/engine/src/lib/__gate_probe_env.ts',
    body:
      'export function plant(): boolean {\n' +
      "  return process.env.ZVELTIO_UNDOCUMENTED_GATE_PROBE === '1';\n" +
      '}\n',
  },
  {
    // A jsonb column bound to `JSON.stringify`. The plant names a real table and
    // a real jsonb column on it — `zv_flows.trigger_config` — because the gate
    // is table-aware on purpose: the same column NAME is jsonb on one table and
    // text on another, and a probe on an invented table would prove only that
    // the regex matches.
    gate: 'check-jsonb-binding',
    cmd: 'bun run scripts/check-jsonb-binding.ts',
    file: 'packages/engine/src/lib/__gate_probe_jsonb.ts',
    // `ANY_MARKER`, not the literal: `any-ratchet` counts these markers across
    // the repository, so a probe body carrying a real one makes THIS file a
    // violation of a gate two cases below. Caught exactly that way — `scripts:
    // 14 → 15`.
    body:
      `// ${ANY_MARKER}: gate probe\n` +
      'export async function plant(db: any) {\n' +
      "  await db.insertInto('zv_flows').values({ trigger_config: JSON.stringify({}) }).execute();\n" +
      '}\n',
  },
  {
    gate: 'check-studio-api-prefix',
    cmd: 'bun run scripts/check-studio-api-prefix.ts',
    file: 'packages/studio/src/lib/__gate_probe.ts',
    body:
      "import { api } from '$lib/api.js';\n" +
      "export const load = () => api.get('/extensions/crm/contacts');\n",
  },
  {
    // A page on the gate's explicit list, not any file that happens to be a
    // `.svelte` — a first version planted into a new file the gate never reads
    // and concluded, wrongly, that the gate was dead.
    gate: 'check-i18n-core',
    cmd: 'bun run scripts/check-i18n-core.ts',
    // On the gate's list, not merely a `.svelte` somewhere: the check reads an
    // explicit set of page paths, and a first version of this probe planted into
    // a file it never opens and concluded the gate was dead.
    file: 'packages/studio/src/routes/(admin)/ai/chat/+page.svelte',
    body: '\n<p>A hardcoded English sentence on a translated page.</p>\n',
    mode: 'append',
  },
  {
    gate: 'check-embedded-migrations-fresh',
    cmd: 'bun run scripts/check-embedded-migrations-fresh.ts',
    file: 'packages/engine/src/db/migrations/sql/099__gate_probe.sql',
    body: '-- planted by scripts/audit-gates.ts\nSELECT 1;\n',
  },
  {
    // Appends a hand-written comment to a generated file. The membership half
    // of this gate would not notice — the migration set is unchanged — so a
    // plant that only added a .sql file would have proved the wrong half.
    gate: 'check-embedded-migrations-fresh',
    cmd: 'bun run scripts/check-embedded-migrations-fresh.ts',
    file: 'packages/engine/src/db/migrations/embedded.ts',
    body: '\n// a note written by hand into a file the next build overwrites\n',
    mode: 'append',
  },
  {
    // Must be a file the sync actually writes. The gate restores the synced
    // trees itself, so it hands back the planted bytes and the harness below
    // writes the original over them — the two restores agree.
    gate: 'check-ext-snapshot-fresh',
    cmd: 'bun run scripts/check-ext-snapshot-fresh.ts',
    file: 'packages/studio/src/lib/ext/content/pages/components/CalendarView.svelte',
    body: '\n<!-- edited in the snapshot, where the next build deletes it -->\n',
    mode: 'append',
  },
  {
    // A route module reaching for the bare `checkPermission(user, 'admin', '*')`
    // instead of the permission the route actually needs. The gate reads the
    // routes tree line by line, so one planted file is the whole violation.
    gate: 'admin-gate-check',
    cmd: 'bun run scripts/admin-gate-check.ts',
    file: 'packages/engine/src/routes/__gate_probe_admin.ts',
    body:
      'export const probe = (user: string, checkPermission: Function) =>\n' +
      "  checkPermission(user, 'admin', '*');\n",
  },
  {
    // The same call as a formatter writes it once it is long: wrapped across
    // lines, double-quoted. A one-line, single-quote pattern passed it as
    // "none new" (planted 2026-10-11).
    gate: 'admin-gate-check (wrapped double-quoted call)',
    cmd: 'bun run scripts/admin-gate-check.ts',
    file: 'packages/engine/src/routes/__gate_probe_admin.ts',
    body:
      'export const probe = (user: string, checkPermission: Function) =>\n' +
      '  checkPermission(\n    user,\n    "admin",\n    "*",\n  );\n',
  },
  {
    // A deep import past a subsystem barrel (H-08). `lib/tenancy` ships an
    // index.ts, so reaching `lib/tenancy/column-permissions.js` from a route is
    // exactly what the gate refuses.
    //
    // `append` onto a TRACKED file, and this is the whole lesson of the case:
    // the gate enumerates through `git ls-files`, so a freshly created probe is
    // invisible to it and the first version of this case reported a working gate
    // as decoration. The blind spot is real but not the gate's problem — CI
    // checks out a commit, where every file is tracked.
    //
    // `backup.ts` rather than `data.ts`: the latter is the one file exempted for
    // `lib/data`, and picking an exempted target is the same mistake wearing a
    // different hat.
    gate: 'import-boundaries',
    cmd: 'bun run scripts/import-boundaries.ts',
    file: 'packages/engine/src/routes/backup.ts',
    body: "\nexport { getColumnAccess } from '../lib/tenancy/column-permissions.js';\n",
    mode: 'append',
  },
  {
    // The runner asks a COMPILED BINARY for its sentinel rather than `run`,
    // because a binary is its own interpreter: `run <file>` re-executes the
    // engine with two arguments and the bootstrap never runs. Planting the
    // `run` answer for both cases is the defect that shipped — edge functions
    // did not work in any container deployment, and no other gate could see it
    // (typecheck cannot: the code is correct; `bun test` cannot: it is not a
    // binary).
    gate: 'check-binary-edge-function',
    cmd: 'bun run scripts/check-binary-edge-function.ts',
    file: 'packages/engine/src/lib/edge-functions/runner-sentinel.ts',
    mode: 'replace',
    body: `export const EDGE_RUNNER_SENTINEL = '__edge-runner';
export function runningAsCompiledBinary(): boolean {
  const main = typeof Bun !== 'undefined' ? (Bun.main ?? '') : '';
  return main.startsWith('/$bunfs/') || (process.argv[1] ?? '').startsWith('/$bunfs/');
}
export function runnerInterpreterArgs(_isCompiledBinary: boolean): string[] {
  return ['run'];
}
`,
  },
  {
    // One more `noExplicitAny` suppression than the baseline records. The
    // ratchet counts markers, so the probe has to carry a real one.
    // `append` on a TRACKED file — the third gate in this file that enumerates
    // through `git ls-files`, after import-boundaries and check-migration-safety.
    // A created probe is invisible to all three, and the first version of this
    // case only went red because `audit-gates.ts` itself then held a literal
    // marker and pushed the repo over its own baseline. It reported the right
    // answer for the wrong reason, which is worse than reporting the wrong one.
    gate: 'any-ratchet',
    cmd: 'bun run scripts/any-ratchet.ts',
    // A file with no suppression: the count can only go above its baseline.
    file: 'packages/engine/src/lib/utils.ts',
    body: `\n// ${ANY_MARKER}: gate probe\nexport const __gateProbeAny: any = null;\n`,
    mode: 'append',
  },
  {
    // Two migrations both creating the same table. Whichever runs second is a
    // silent no-op under IF NOT EXISTS, so the columns the second one meant to
    // ship never exist and the failure surfaces far away.
    // Planted in the SIBLING repo: the shadowing that hid real constraints was
    // across owners. Two files of one owner are flagged too (`add()` keys on
    // the file), so the engine-only shape is covered as well.
    gate: 'check-duplicate-table-creators',
    cmd: 'bun run scripts/check-duplicate-table-creators.ts',
    file: '../zveltio-extensions/content/pages/engine/migrations/900_gate_probe_dup.sql',
    body: 'CREATE TABLE IF NOT EXISTS zv_schema_versions (id uuid PRIMARY KEY);\n',
  },
  {
    // A bundle carrying a hono older than the lockfile.
    //
    // Planted as the bundler's own resolved-path comment, because that is what
    // the gate reads — the version that actually went INTO the artifact, not
    // what a manifest claims about it.
    gate: 'check-embedded-deps-fresh',
    cmd: 'bun run scripts/check-embedded-deps-fresh.ts',
    file: '../zveltio-extensions/content/pages/engine/gate-probe-stale.js',
    body: '// ../../node_modules/.bun/hono@4.0.0/node_modules/hono/dist/index.js\nexport {};\n',
  },
  {
    // A FIFTH reader of the four operators, in a file of its own.
    //
    // Planted as a new exported function that branches on `not_in`, which is the
    // shape a real one takes: nobody adds an interpreter by importing a marker
    // interface, they add it by writing the switch. The gate must notice it is
    // neither registered nor in the differential suite.
    gate: 'check-rule-interpreters',
    cmd: 'bun run scripts/check-rule-interpreters.ts',
    file: 'packages/engine/src/lib/tenancy/gate-probe-interpreter.ts',
    body:
      'export function gateProbeInterpretRule(op: string): string {\n' +
      "  if (op === 'eq') return '=';\n" +
      "  if (op === 'neq') return '<>';\n" +
      "  if (op === 'in') return 'IN';\n" +
      "  if (op === 'not_in') return 'NOT IN';\n" +
      "  throw new Error('unknown');\n" +
      '}\n',
  },
  {
    // An extension shipping a key from the host's shared vocabulary.
    //
    // Chosen over the other three violations because it is the one that does
    // damage silently: `merge-extension-messages.ts` layers extensions AFTER
    // core, so a squatted `common.cancel` replaces the host's own word on every
    // screen in the product, not just the squatter's. Nothing looks broken.
    //
    // `create` on a new catalogue file rather than `append` to a real one: the
    // gate parses each catalogue as JSON and skips what it cannot read, so
    // appending raw text to `en.json` would plant a violation the gate is
    // designed not to see — testing the wrong thing and passing for the wrong
    // reason. The filename is not a real locale, which does not matter: the
    // gate reads every *.json in the directory, exactly as a host merging them
    // would.
    gate: 'check-extension-i18n-namespaces',
    cmd: 'bun run scripts/check-extension-i18n-namespaces.ts ../zveltio-extensions',
    file: '../zveltio-extensions/crm/studio/messages/zz.json',
    body: '{ "common.cancel": "planted by audit-gates" }\n',
    mode: 'create',
  },
  {
    // A second word for one thing, in a language whose glossary rules it out.
    gate: 'check-messages (a word ruled out)',
    cmd: 'bun run scripts/check-messages.ts',
    file: 'packages/client/messages/ro.json',
    body: '{ "stepUp.usePasskey": "Folosește un passkey" }\n',
    mode: 'replace',
  },
  {
    // The same fault in one text: an ending in brackets.
    gate: 'check-messages (ending in brackets)',
    cmd: 'bun run scripts/check-messages.ts',
    file: 'packages/client/messages/ro.json',
    body: '{ "zz.probe": "{n} rând(uri)" }\n',
    mode: 'replace',
  },
  {
    // A counted text with a form missing: Romanian without `few`.
    gate: 'check-messages',
    cmd: 'bun run scripts/check-messages.ts',
    file: 'packages/client/messages/ro.json',
    body: '{ "zz.probe": { "declarations": ["local nPlural = n: plural"], "match": { "nPlural=one": "{n} rând", "nPlural=*": "{n} de rânduri" } } }\n',
    mode: 'replace',
  },
  {
    // A new table that carries no `tenant_id` and declares nothing. It looks
    // identical to a deliberate instance-level table, which is the whole reason
    // the gate exists.
    //
    // One line on purpose: the first version of the gate demanded the closing
    // paren on a line of its own and was blind to exactly this shape. Planting
    // found that; reading the regex would not have.
    gate: 'check-tenant-boundary',
    cmd: 'bun run scripts/check-tenant-boundary.ts',
    file: 'packages/engine/src/db/migrations/sql/902_gate_probe_boundary.sql',
    body:
      'CREATE TABLE IF NOT EXISTS zz_boundary_probe ' +
      '(id uuid PRIMARY KEY, flow_id uuid REFERENCES zv_flows(id));\n',
  },
  {
    // A NEW bare admin check in an extension. The 113 already there are frozen
    // per file; this plants a 114th in a file that has one, so only the ratchet
    // can catch it — a gate that merely counted the total would too, but one
    // that had stopped scanning the sibling at all would not.
    //
    // `append` on a TRACKED file in the sibling: the gate walks the filesystem,
    // but a created file would also shift the per-file baseline lookup to a name
    // that is not in it, which is the OTHER failure and not the one under test.
    gate: 'admin-gate-check (sibling ratchet)',
    cmd: 'bun run scripts/admin-gate-check.ts',
    file: '../zveltio-extensions/content/pages/engine/actions.ts',
    body:
      '\nexport const __gateProbe = (uid: string, checkPermission: Function) =>\n' +
      "  checkPermission(uid, 'admin', '*');\n",
    mode: 'append',
  },
  {
    // A new site, wrapped the way the formatter wraps it, below a line comment
    // that names a glob. The ratchet used to scan line by line (the wrapped form
    // was invisible) and blank comments with a block regex first, so the `/*`
    // in `// the /ext/* gate` swallowed everything up to the next `*\/`.
    gate: 'admin-gate-check (sibling ratchet, wrapped after a glob comment)',
    cmd: 'bun run scripts/admin-gate-check.ts',
    file: '../zveltio-extensions/content/pages/engine/actions.ts',
    body:
      '\n// the /ext/* gate\n' +
      'export const __gateProbe = (uid: string, checkPermission: Function) =>\n' +
      "  checkPermission(\n    uid,\n    'admin',\n    '*',\n  );\n/* end */\n",
    mode: 'append',
  },
  {
    // `.env.example` is the reference an operator copies, and a published
    // release asset. The installer writes its own `.env` from a heredoc —
    // it has to, because it mints secrets — so a variable the example calls
    // mandatory can quietly be produced by nothing at all, and the operator
    // meets that as a failed boot.
    //
    // The violation is exactly that: a line marked REQUIRED that no install
    // path writes. Appended, so the file is restored byte for byte.
    gate: 'check-required-env-installable',
    cmd: 'bun run scripts/check-required-env-installable.ts',
    file: '.env.example',
    body: '\n# REQUIRED — planted by audit-gates\nPLANTED_REQUIRED_KEY=\n',
    mode: 'append',
  },
  {
    // The second shape, and the one the gate's own header describes: the
    // installer MINTS a secret into a shell variable and never copies it into
    // the `.env` heredoc. `ZVELTIO_PORT` is assigned at the top of install.sh
    // and appears in no `.env` it writes (the heredoc writes `PORT=`), so
    // marking it REQUIRED is a variable no install produces — while a scan of
    // the whole installer for `^KEY=` answers "produced". Measured green before
    // the matcher was narrowed to the heredoc bodies.
    gate: 'check-required-env-installable',
    expect: 'ZVELTIO_PORT',
    cmd: 'bun run scripts/check-required-env-installable.ts',
    file: '.env.example',
    body: '\n# REQUIRED — planted by audit-gates (minted, never written)\nZVELTIO_PORT=\n',
    mode: 'append',
  },
  {
    // The third shape: the note behind the value. Compose reads it as the value,
    // so a secret nobody filled in is the text of the comment.
    gate: 'check-required-env-installable',
    expect: 'PLANTED_COMMENTED_KEY',
    cmd: 'bun run scripts/check-required-env-installable.ts',
    file: '.env.example',
    body: '\nPLANTED_COMMENTED_KEY=        # planted by audit-gates\n',
    mode: 'append',
  },
  {
    // A row that names a version the manifest does not: what a release cut
    // without `bun run sync-catalog` publishes. `expect` is the planted version,
    // because between releases other rows may lag for real.
    gate: 'sync-extension-catalog',
    expect: '0.0.1-planted',
    cmd: 'bun run check:catalog',
    file: 'docs/extensions/catalog.md',
    body: '\n| `crm` | CRM | 0.0.1-planted | preview | planted by audit-gates |\n',
    mode: 'append',
  },
  {
    // The second shape: the two sides list different extensions.
    gate: 'sync-extension-catalog',
    expect: 'planted/only-here',
    cmd: 'bun run scripts/sync-extension-catalog.ts --check',
    file: 'packages/engine/src/lib/extensions/catalog.json',
    body: '{ "entries": [{ "name": "planted/only-here" }] }\n',
    mode: 'replace',
  },
  {
    // The gate that keeps the others honest, kept honest itself.
    //
    // The violation is a NEW gate joining CI without either a planted case or a
    // recorded reason — the exact thing that let twenty-two of them accumulate
    // unnoticed while the plan recorded "11/11". Planted by appending a step to
    // the workflow, because that is how a real one would arrive.
    //
    // `append`, so the workflow is restored byte for byte; `create` would leave
    // CI defined by a probe.
    gate: 'check-gate-coverage',
    cmd: 'bun run scripts/check-gate-coverage.ts',
    file: '.github/workflows/ci.yml',
    body: '\n        run: bun run scripts/__gate_probe_uncovered.ts\n',
    mode: 'append',
  },
  {
    // `bun scripts/x.ts` runs a script exactly as `bun run` does, and a step
    // written that way was invisible to the inventory (a studio gate sat
    // unproved behind it until 2026-10-02).
    gate: 'check-gate-coverage (bun without run)',
    cmd: 'bun run scripts/check-gate-coverage.ts',
    file: '.github/workflows/ci.yml',
    body: '\n        run: bun scripts/gate-probe-uncovered-direct.ts\n',
    mode: 'append',
  },
  {
    // A proved gate with one planted shape and no recorded reason. One case
    // proves a gate runs, not that it covers its rule — the E02 review measured
    // six certified gates going green on a second shape. Planted by deleting one
    // `single_shape` entry; `replace` puts the baseline back byte for byte.
    gate: 'check-gate-coverage (single shape unexplained)',
    expect: 'has ONE planted case',
    cmd: 'bun run scripts/check-gate-coverage.ts',
    file: 'quality-gates/gate-coverage.json',
    mode: 'replace',
    body: (() => {
      const j = JSON.parse(readFileSync('quality-gates/gate-coverage.json', 'utf8'));
      delete j.single_shape['scripts/any-ratchet.ts'];
      return JSON.stringify(j, null, 2);
    })(),
  },
];
/**
 * Extra cases, read from disk.
 *
 * The meta-gate had no case of its own: nothing proved that IT would notice a
 * gate that stays green. It cannot plant into its own source, so it accepts
 * cases from a file instead, and the planted file carries a case whose command
 * always succeeds — which this run must then report as decoration.
 *
 * `AUDIT_GATES_ONLY` narrows the run to named gates. Without it the probe would
 * re-run every case inside the outer run, doubling a suite that already takes
 * minutes to say one thing.
 */
const EXTRA_CASES_FILE = 'quality-gates/audit-gates-extra-cases.json';
if (existsSync(EXTRA_CASES_FILE)) {
  try {
    const extra = JSON.parse(readFileSync(EXTRA_CASES_FILE, 'utf8')) as Case[];
    if (Array.isArray(extra)) CASES.push(...extra);
  } catch (err) {
    console.error(`[audit-gates] ${EXTRA_CASES_FILE} is not readable:`, (err as Error).message);
    process.exit(2);
  }
}

const ONLY = (process.env.AUDIT_GATES_ONLY ?? '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
if (ONLY.length > 0) {
  const keep = new Set(ONLY);
  for (let i = CASES.length - 1; i >= 0; i--) {
    if (!keep.has(CASES[i]!.gate)) CASES.splice(i, 1);
  }
}

// Refuse only if a plant path already exists — precise, where "the tree is
// clean" was not. Blocking on any modification meant the audit could not run
// alongside the very work it checks, and what actually matters is that no
// plant is ever mistaken for somebody's file.
//
// A collision now removes ONE case, not the run. It used to `process.exit(1)`
// before a single gate had been exercised, and one of the 41 plant paths is
// `packages/studio/dist/.zveltio-studio-version` — gitignored build output that
// exists on every machine where anyone has built the Studio. So the meta-gate
// answered "refusing to overwrite it with a probe" and checked nothing, on
// exactly the developer machines it is most useful on. Refusing to overwrite
// somebody's file is right; suppressing forty unrelated checks to do it is not.
//
// The skip is loud, listed again in the summary, and fatal in CI: there the tree
// is a fresh checkout, so a collision means a plant path has become a real file
// and the case has stopped testing anything.
const skipped: { gate: string; file: string; why: string }[] = [];
for (let i = CASES.length - 1; i >= 0; i--) {
  const c = CASES[i]!;
  const appends = c.mode === 'append';
  // A `replace` case never collides: it puts back whatever it found, and
  // creates then removes when it found nothing.
  if (c.mode === 'replace') continue;
  if (!appends && existsSync(c.file)) {
    skipped.push({ gate: c.gate, file: c.file, why: 'already exists' });
    CASES.splice(i, 1);
  } else if (appends && !existsSync(c.file)) {
    skipped.push({
      gate: c.gate,
      file: c.file,
      why: 'does not exist, so an append probe has nothing to append to',
    });
    CASES.splice(i, 1);
  }
}
for (const s of skipped) {
  console.error(`⚠️  ${s.gate}: SKIPPED — ${s.file} ${s.why}.`);
}
if (skipped.length > 0) console.error('');

// Which `replace` paths were already on disk, answered BEFORE anything is
// planted. Asked afterwards it would always be yes, since the probe recreates
// them either way.
const preExisting = new Set(
  CASES.filter((c) => c.mode === 'replace' && existsSync(c.file)).map((c) => c.file),
);

let caught = 0;
const missed: string[] = [];

for (const c of CASES) {
  const original =
    (c.mode === 'append' || c.mode === 'replace') && existsSync(c.file)
      ? readFileSync(c.file, 'utf8')
      : null;
  // Which ancestors this probe is about to create, deepest last. The file header
  // promises nothing is left behind, and for two months that was true only of
  // the FILE: `mkdirSync(…, { recursive: true })` created parents that nothing
  // ever removed. An empty `<ext>/studio/pages/` left in the extensions repo is
  // read by the Studio sync as "this extension contributes routes", so running
  // the meta-gate turned `check:ext-snapshot` red — a gate breaking a gate, and
  // invisible to `git status`, which does not track empty directories.
  const createdDirs: string[] = [];
  for (let d = dirname(c.file); !existsSync(d); d = dirname(d)) {
    createdDirs.unshift(d);
    if (dirname(d) === d) break;
  }
  mkdirSync(dirname(c.file), { recursive: true });
  writeFileSync(
    c.file,
    c.mode === 'replace' ? c.body : original === null ? c.body : original + c.body,
  );
  let failed = false;
  let output = '';
  try {
    const r = await $`sh -c ${c.cmd}`.quiet();
    output = r.stdout.toString() + r.stderr.toString();
  } catch (err) {
    failed = true;
    const e = err as { stdout?: { toString(): string }; stderr?: { toString(): string } };
    output = (e.stdout?.toString() ?? '') + (e.stderr?.toString() ?? '');
  }
  if (original === null) rmSync(c.file, { force: true });
  else writeFileSync(c.file, original);
  // Deepest first, and only while still empty: a directory the gate under test
  // legitimately populated is somebody's, not ours.
  for (let i = createdDirs.length - 1; i >= 0; i--) {
    try {
      rmdirSync(createdDirs[i]!);
    } catch {
      break;
    }
  }

  // A non-zero exit is not enough when the case says what the refusal must say.
  // A gate that cannot run also exits non-zero — "no database to build against"
  // is a refusal to look, not a violation found — and counting that as a catch
  // is the false green this file exists to kill.
  const wrongReason = failed && c.expect !== undefined && !output.includes(c.expect);

  if (failed && !wrongReason) {
    caught++;
    console.log(`  ✅ ${c.gate.padEnd(34)} caught its violation`);
  } else if (wrongReason) {
    missed.push(c.gate);
    console.log(
      `  ❌ ${c.gate.padEnd(34)} FAILED FOR THE WRONG REASON (no ${JSON.stringify(c.expect)})`,
    );
    // Show what it DID say. Without this the report names a problem and hides
    // the only sentence that explains it, which costs a round-trip through CI
    // for every diagnosis.
    const tail = output.trim().split('\n').slice(-6).join('\n     ');
    if (tail) console.log(`     ${tail}`);
  } else {
    missed.push(c.gate);
    console.log(`  ❌ ${c.gate.padEnd(34)} STAYED GREEN on a planted violation`);
  }
}

// Files AND the directories that held them. The file half of this check has
// been here all along and passed the whole time the run was leaving empty
// parents behind, which is what a check on half a promise buys you.
// A `replace` path is a leftover only if it was NOT there to begin with — the
// case restores what it found, and counting a restoration as a leftover would
// report the tidy-up as the failure. `preExisting` is recorded before any plant
// is written, which is the only moment the answer is still true.
const leftovers = CASES.filter(
  (c) =>
    c.mode !== 'append' && !(c.mode === 'replace' && preExisting.has(c.file)) && existsSync(c.file),
).map((c) => c.file);
for (const c of CASES) {
  if (c.mode === 'append' || (c.mode === 'replace' && preExisting.has(c.file))) continue;
  const dir = dirname(c.file);
  if (existsSync(dir) && readdirSync(dir).length === 0) leftovers.push(`${dir}/ (empty)`);
}
if (leftovers.length) {
  console.error('\n❌ probe left files behind:\n  ' + leftovers.join('\n  '));
  process.exit(1);
}

console.log(`\n  ${caught}/${CASES.length} gates failed when they should.`);

if (skipped.length > 0) {
  console.error(
    `\n⚠️  ${skipped.length} case(s) were NOT run: ${skipped.map((s) => s.gate).join(', ')}.` +
      '\n   Those gates are unproved by this run. Clear the colliding path and run again.',
  );
  // Fatal in CI only. There the checkout is fresh, so a plant path that already
  // exists means it has become a real file and the case tests nothing — the
  // exact silent under-report this file exists to prevent. Locally it is a stale
  // build artifact, and the other forty results are worth having.
  if (process.env.CI) process.exit(1);
}

if (missed.length) {
  console.error(`\n❌ decoration, not a gate: ${missed.join(', ')}`);
  process.exit(1);
}
