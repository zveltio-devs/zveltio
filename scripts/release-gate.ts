/**
 * H-16 — release gate. The 1.0 → orphaned-2.0 → 3.0 history reads as instability
 * from the outside; the fix is procedural: a STABLE release is cut when this
 * script says so, not when it feels ready.
 *
 * Prerelease tags (`-alpha/-beta/-rc.`) BYPASS with a warning. A stable tag must
 * pass every check below or the gate exits non-zero and blocks the release.
 *
 * Usage:
 *   bun run scripts/release-gate.ts [version]
 * Version resolves from: argv[2] → GITHUB_REF_NAME → root package.json.
 * Env:
 *   RELEASE_GATE_SKIP_NETWORK=1  skip the gh-API checks (local/offline dry run)
 *   GITHUB_SHA                    commit to check CI runs against (default HEAD)
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const SKIP_NETWORK = process.env.RELEASE_GATE_SKIP_NETWORK === '1';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8')) as T;
}

async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(cmd, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err };
}

function resolveVersion(): string {
  // Flags skipped, not taken as the version. `process.argv[2]` used to be read
  // positionally, so `release-gate.ts --dry-run` evaluated a release called
  // "--dry-run" and failed its own version-consistency check against it.
  const argv = process.argv.slice(2).find((a) => !a.startsWith('-'));
  if (argv) return argv.replace(/^v/, '');
  if (process.env.GITHUB_REF_NAME) return process.env.GITHUB_REF_NAME.replace(/^v/, '');
  return readJson<{ version: string }>('package.json').version;
}

const isPrerelease = (v: string): boolean => /-(alpha|beta|rc)\./.test(v);

// ── Checks ───────────────────────────────────────────────────────────────────

async function checkAnyRatchet(): Promise<CheckResult> {
  const r = await run(['bun', 'run', 'scripts/any-ratchet.ts']);
  return {
    name: 'any-ratchet (H-01)',
    ok: r.code === 0,
    detail:
      r.code === 0 ? 'at/below baseline' : (r.out + r.err).trim().split('\n').pop() || 'failed',
  };
}

function checkMigrationSuperset(): CheckResult {
  // Reuse H-11's invariant: HEAD's migrations must be a strict superset of the
  // last release tag's (no rename/renumber/delete). Runs git synchronously.
  const dir = 'packages/engine/src/db/migrations/sql';
  const tags = Bun.spawnSync(['git', 'tag', '--sort=-creatordate', '--list', 'v*'], { cwd: ROOT });
  const lastTag = new TextDecoder().decode(tags.stdout).trim().split('\n')[0];
  if (!lastTag)
    return { name: 'migration superset (no renumber)', ok: true, detail: 'no prior release tag' };

  const relList = Bun.spawnSync(['git', 'ls-tree', '-r', '--name-only', lastTag, '--', dir], {
    cwd: ROOT,
  });
  const relFiles = new TextDecoder()
    .decode(relList.stdout)
    .trim()
    .split('\n')
    .filter((f) => f.endsWith('.sql'));
  const broken: string[] = [];
  for (const f of relFiles) {
    const relBlob = Bun.spawnSync(['git', 'show', `${lastTag}:${f}`], { cwd: ROOT });
    if (relBlob.exitCode !== 0) continue;
    let headContent: string;
    try {
      headContent = readFileSync(join(ROOT, f), 'utf8');
    } catch {
      broken.push(`removed/renamed: ${f}`);
      continue;
    }
    const relText = new TextDecoder().decode(relBlob.stdout);
    if (Bun.hash(relText) !== Bun.hash(headContent)) broken.push(`edited: ${f}`);
  }

  // A baseline squash breaks this rule ONCE, legitimately.
  //
  // Collapsing the chain into `001_initial.sql` removes every other file and
  // rewrites that one, which is exactly the shape of the renumbering this check
  // exists to refuse. The difference is that a squash is a deliberate, announced
  // event and a renumber is an accident, so the exemption is written to expire:
  // it applies only when HEAD's baseline carries the marker AND the last release
  // did NOT. On the release after that, both carry it, the exemption stops
  // applying, and any further removal is a real finding again.
  //
  // Deliberately not a blanket "ignore removals when the marker is present":
  // that would disarm the check permanently for the sake of one commit.
  const BASELINE = 'packages/engine/src/db/migrations/sql/001_initial.sql';
  const MARKER = /^--\s*BASELINE\s+SQUASH\s*$/im;
  const headHasMarker = (() => {
    try {
      return MARKER.test(readFileSync(join(ROOT, BASELINE), 'utf8'));
    } catch {
      return false;
    }
  })();
  const tagBlob = Bun.spawnSync(['git', 'show', `${lastTag}:${BASELINE}`], { cwd: ROOT });
  const tagHadMarker =
    tagBlob.exitCode === 0 && MARKER.test(new TextDecoder().decode(tagBlob.stdout));

  if (broken.length > 0 && headHasMarker && !tagHadMarker) {
    const removed = broken.filter((b) => b.startsWith('removed/renamed:')).length;
    const edited = broken.filter((b) => b.startsWith('edited:'));
    // The squash may rewrite the baseline and remove the files it absorbed. It
    // must not quietly edit some OTHER migration on the way through.
    const strayEdits = edited.filter((e) => !e.endsWith(BASELINE));
    if (strayEdits.length === 0) {
      return {
        name: `migration superset vs ${lastTag}`,
        ok: true,
        detail:
          `baseline squash: ${removed} file(s) absorbed into 001_initial.sql, which carries ` +
          `the BASELINE SQUASH marker that ${lastTag} did not. Allowed once; the next release ` +
          `is held to the superset rule again`,
      };
    }
    return {
      name: `migration superset vs ${lastTag}`,
      ok: false,
      detail: `baseline squash also edited migrations it did not absorb: ${strayEdits.join('; ')}`,
    };
  }

  return {
    name: `migration superset vs ${lastTag}`,
    ok: broken.length === 0,
    detail: broken.length === 0 ? 'strict superset (no renumber)' : broken.join('; '),
  };
}

function checkVersionConsistency(version: string): CheckResult {
  const pkg = readJson<{ version: string }>('package.json').version;
  return {
    name: 'version consistency',
    ok: pkg === version,
    detail: pkg === version ? `package.json = ${version}` : `package.json ${pkg} ≠ tag ${version}`,
  };
}

/**
 * What a stable release must have passed, by the start of the check's name, on
 * the release commit itself. A result of another commit says nothing about
 * this one. The last three do not run on a push to master: start them on the
 * release commit first (docs/platform/versioning.md).
 *
 * `Handler Coverage` measures coverage on this commit and enforces the floor,
 * the ratchet and the stable target (scripts/coverage-gate.ts). Reading
 * quality-gates/coverage-baseline.json here instead would only compare two
 * recorded numbers to each other.
 */
export const REQUIRED_CHECKS = [
  'Type Check',
  'Lint',
  'Unit Tests',
  'Integration Tests',
  'Integration as a non-superuser owner',
  'Harness as a non-superuser owner',
  'Perf Smoke',
  'Handler Coverage',
  'Installed schema',
  'Extension contract',
  'Extension runner isolation',
  'Extension runner on systemd',
  'Studio integration',
  'Browser smoke', // e2e.yml
  'Native install',
  'Release → HEAD upgrade smoke', // upgrade-path.yml
  'pg_dump + restore round-trip', // dr-smoke.yml
  '60-minute mixed-traffic soak', // soak.yml
];

export interface CheckRun {
  name: string;
  conclusion: string | null;
  started_at: string | null;
}

/** What blocks the release: a required check with no run, or whose newest run is not green. */
export function missingChecks(runs: CheckRun[]): string[] {
  // A check started twice has two runs; the newest one counts. A matrix has one
  // name for each of its jobs, and every one of them must be green.
  const newest = new Map<string, CheckRun>();
  for (const r of runs) {
    const seen = newest.get(r.name);
    if (!seen || (r.started_at ?? '') >= (seen.started_at ?? '')) newest.set(r.name, r);
  }
  return REQUIRED_CHECKS.flatMap((name) => {
    const hits = [...newest.values()].filter((c) => c.name.startsWith(name));
    if (hits.length === 0) return [`${name}: no run`];
    return hits
      .filter((c) => c.conclusion !== 'success')
      .map((c) => `${c.name}: ${c.conclusion ?? 'not finished'}`);
  });
}

async function checkRequiredCIGreen(): Promise<CheckResult> {
  const name = 'required checks green on the release commit';
  if (SKIP_NETWORK) return { name, ok: true, detail: 'skipped (offline)' };
  const sha = process.env.GITHUB_SHA || (await run(['git', 'rev-parse', 'HEAD'])).out.trim();
  const r = await run([
    'gh',
    'api',
    `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`,
    '--paginate',
    '--jq',
    '.check_runs[] | {name, conclusion, started_at} | tojson',
  ]);
  if (r.code !== 0) return { name, ok: false, detail: `gh api failed: ${r.err.trim()}` };
  const missing = missingChecks(
    r.out
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CheckRun),
  );
  return {
    name,
    ok: missing.length === 0,
    detail: missing.length === 0 ? `${REQUIRED_CHECKS.length} green` : missing.join('; '),
  };
}

async function checkNoOpenP0(): Promise<CheckResult> {
  if (SKIP_NETWORK) return { name: 'no open P0 issues', ok: true, detail: 'skipped (offline)' };
  const r = await run([
    'gh',
    'issue',
    'list',
    '--label',
    'P0',
    '--state',
    'open',
    '--json',
    'number',
  ]);
  if (r.code !== 0)
    return { name: 'no open P0 issues', ok: false, detail: `gh failed: ${r.err.trim()}` };
  const issues = JSON.parse(r.out || '[]') as Array<{ number: number }>;
  return {
    name: 'no open P0 issues',
    ok: issues.length === 0,
    detail:
      issues.length === 0
        ? 'none open'
        : `${issues.length} open: #${issues.map((i) => i.number).join(', #')}`,
  };
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const version = resolveVersion();
  console.log(`[release-gate] evaluating ${version}`);

  // `--dry-run` runs the full gate against a prerelease WITHOUT cutting anything.
  //
  // The gate was already reachable before this: passing a stable version
  // positionally (`release-gate.ts 3.0.0`) makes `isPrerelease` false and runs
  // everything. That form has two costs, though. It evaluates a version this
  // repo is not at, so `version consistency` fails by construction and every
  // reading arrives with a known-bogus ✗ that has to be explained away each
  // time. And it exits non-zero, so it cannot be a routine check — only a thing
  // someone runs by hand and reads carefully.
  //
  // `--dry-run` reports on the version actually in `package.json` and always
  // exits 0. It separates asking from enforcing, which is what makes it safe to
  // run any day rather than first on the day it must pass.
  //
  // The bypass itself stays: a prerelease must not be BLOCKED by, say, a stable
  // coverage target it is not expected to meet yet.
  const dryRun = process.argv.includes('--dry-run');

  if (isPrerelease(version) && !dryRun) {
    console.warn(
      `[release-gate] ⚠ prerelease (${version}) — gate BYPASSED. Stable cuts run the full gate.` +
        `\n[release-gate]   Run it anyway with --dry-run to see where a stable cut would stand.`,
    );
    return;
  }

  console.log(
    dryRun && isPrerelease(version)
      ? `[release-gate] DRY RUN on a prerelease — reporting where a stable cut would stand…\n`
      : '[release-gate] STABLE tag — running the full gate…\n',
  );
  const checks: CheckResult[] = [
    await checkAnyRatchet(),
    checkMigrationSuperset(),
    checkVersionConsistency(version),
    await checkRequiredCIGreen(),
    await checkNoOpenP0(),
  ];

  let failed = 0;
  for (const c of checks) {
    console.log(`  ${c.ok ? '✓' : '✗'} ${c.name} — ${c.detail}`);
    if (!c.ok) failed++;
  }
  console.log('');
  if (failed > 0) {
    if (dryRun) {
      console.warn(
        `[release-gate] DRY RUN: ${failed}/${checks.length} check(s) would block a stable cut of ${version}.`,
      );
      return;
    }
    console.error(
      `[release-gate] BLOCKED: ${failed}/${checks.length} check(s) failed. Not cutting ${version}.`,
    );
    process.exit(1);
  }
  console.log(
    `[release-gate] ✓ all ${checks.length} checks passed — ${version} may be cut stable.`,
  );
}

if (import.meta.main) await main();
