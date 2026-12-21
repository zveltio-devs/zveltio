#!/usr/bin/env bun
/**
 * Migration safety gate — lints NEW migrations for upgrade hazards.
 *
 * Replaces the Atlas lint job, which never ran: it was wired with
 * `dir-name: zveltio-engine`, an Atlas Cloud feature, so the action demanded
 * `atlas login` and failed on every one of its 31 runs. No migration in this
 * repo has ever actually been linted.
 *
 * Why a gate at all, when `upgrade-path.yml` already boots the last release,
 * seeds data, and migrates HEAD over it: that lane proves a migration is
 * *correct* against data. It cannot prove it is *cheap*, because it has a few
 * dozen seeded rows. A statement that rewrites a table or holds ACCESS
 * EXCLUSIVE finishes there in milliseconds and takes a customer's instance
 * down for an hour. This gate reads the operation, not the clock.
 *
 * Scope: only migrations added or changed against the base ref. Applied
 * migrations are history — they are checksummed by the runner and cannot be
 * edited, so re-grading them as the policy tightens would be noise nobody can
 * act on.
 */

import { dirname } from 'node:path';
import { $ } from 'bun';

const MIGRATIONS_DIR = 'packages/engine/src/db/migrations/sql';

// Which files count as migrations, as a git pathspec. Defaults to the engine's
// directory; the extensions repository runs this same script (from its engine
// sibling) over its own layout, so both repos are graded by one rule set:
//
//   MIGRATIONS_PATHSPEC=':(glob)**/*.sql' \
//     bun ../zveltio/scripts/check-migration-safety.ts
//
// The extension runner (deleted in ADR 0062 step 6c: an extension ships no SQL)
// read the same `-- DOWN` / `-- NO TRANSACTION` markers and opened its
// transaction with the same timeout preamble as the engine's, which is what
// made the exclusions below valid for both.
const MIGRATIONS_PATHSPEC = process.env.MIGRATIONS_PATHSPEC || MIGRATIONS_DIR;

/** This script's repository — where `squawk-cli` is installed, whoever runs it. */
const SCRIPT_ROOT = dirname(import.meta.dir);

/**
 * The same marker the runner splits on — `parseMigration()` in
 * `packages/engine/src/db/migrations/index.ts` uses `/^--\s*DOWN\s*$/im`.
 * Kept identical on purpose: linting a different slice of the file than the
 * one that actually executes is how a gate ends up grading fiction.
 *
 * It matters here because the DOWN section is *made of* the statements this
 * linter is built to object to. `001_initial.sql` alone carries 71 DROP TABLE
 * and 108 DROP INDEX below the marker, and every one of them is correct —
 * dropping is what a rollback is for.
 */
const DOWN_MARKER = /^--\s*DOWN\s*$/im;

/**
 * Rules switched off, each for a reason that is about this codebase rather
 * than about the rule being wrong.
 *
 * `require-lock-timeout` / `require-statement-timeout` — right idea, wrong
 *   place, and now handled. Squawk wants a preamble in each file; the runner
 *   opens the one transaction they would live in, so `SET LOCAL` belongs there
 *   — one line covering all 38 existing migrations and every future one,
 *   instead of a ritual 38 authors have to remember. See `applyMigration()`.
 *
 * `prefer-bigint-over-int` / `prefer-identity` — schema taste, not upgrade
 *   risk. They fire on how a column is declared at creation time, which costs
 *   a customer nothing during an upgrade. Out of scope for a safety gate.
 */
const ALWAYS_EXCLUDED = [
  'require-lock-timeout',
  'require-statement-timeout',
  'prefer-bigint-over-int',
  'prefer-identity',
];

/**
 * Only for migrations that run inside the runner's transaction — where
 * `CONCURRENTLY` is illegal and asking for it is asking for the impossible.
 *
 * A migration that opts out with `-- NO TRANSACTION` gets these back, because
 * there the request is both legal and the entire point of opting out. Same
 * marker the runner reads (`isNonTransactional()` in
 * `packages/engine/src/db/migrations/index.ts`), so execution and linting
 * cannot drift into disagreeing about what a file is.
 */
const TRANSACTIONAL_ONLY_EXCLUDED = [
  'require-concurrent-index-creation',
  'require-concurrent-index-deletion',
];

const NO_TRANSACTION_MARKER = /^--\s*NO\s+TRANSACTION\s*$/im;

/**
 * The baseline squash opts out, and only it.
 *
 * `001_initial.sql` is 70 migrations collapsed into one file. It runs against
 * exactly one kind of database: an empty one. Every rule this gate enforces is
 * about a statement that "behaves differently on a customer's populated
 * database than on CI's empty one" — which is, for this file, a condition that
 * cannot arise. It reports four hazards, all of them statements that were safe
 * when they ran years apart against a database that did not yet exist.
 *
 * The practical cost of not having this: any edit to 001 — including a
 * comment — fails the gate on those four. `5c066616` ("leave 001_initial.sql
 * untouched") is that having already happened, and the file has been
 * effectively frozen since, which is the wrong reason to leave engine-owned
 * schema where it is.
 *
 * Deliberately NOT a general escape hatch: the marker is honoured for
 * `001_initial.sql` and nowhere else, so it cannot be pasted into a real
 * migration to make an inconvenient finding go away.
 */
const BASELINE_MARKER = /^--\s*BASELINE\s+SQUASH\s*$/im;
// The full path, not the basename: an extension's `001_initial.sql` runs on a
// populated instance, so the exemption must not reach it.
const BASELINE_FILE = `${MIGRATIONS_DIR}/001_initial.sql`;

interface Finding {
  file: string;
  line: number;
  rule_name: string;
  level: string;
  message: string;
  help?: string;
}

async function changedMigrations(): Promise<string[]> {
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  if (explicit.length > 0) return explicit;

  const base = process.env.BASE_REF || 'origin/master';
  const range = `${base}...HEAD`;
  try {
    const out =
      await $`git diff --name-only --diff-filter=AM ${range} -- ${MIGRATIONS_PATHSPEC}`.text();
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.endsWith('.sql'));
  } catch {
    console.error(`Could not diff against ${base}. Pass files explicitly, or set BASE_REF.`);
    process.exit(2);
  }
}

/**
 * `require-lock-timeout` is excluded above because the runner sets
 * `lock_timeout` in the transaction it opens — which a `-- NO TRANSACTION`
 * file does not get. The runner leaves the timeout off there on purpose
 * (`CREATE INDEX CONCURRENTLY` waits on in-flight transactions by design), and
 * squawk's rule cannot tell that apart: it fires on CONCURRENTLY too. So the
 * rule is ours: in such a file every statement must be a CONCURRENTLY one.
 * Anything else — an ALTER TABLE, a constraint adopted with USING INDEX —
 * waits for its lock unbounded at the head of the queue, stalling every query
 * on the table behind one open reader; it goes in a transactional sibling.
 */
function lockWaitsWithoutTimeout(file: string, up: string): Finding[] {
  // Self-contained, like the rest of this gate (its tests run it from a bare
  // temp root): comments, strings and dollar-quoted bodies folded so an inner `;`
  // does not split a statement, then one entry per statement.
  const statements = up
    // One left-to-right pass, so a `--` inside a string or a `;` inside a
    // comment is read as what encloses it.
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$|'(?:[^']|'')*'|\/\*[\s\S]*?\*\/|--[^\n]*/g, (m) =>
      m[0] === '$' ? '$$' : m[0] === "'" ? "''" : ' ',
    )
    .split(';')
    .map((stmt) => stmt.trim())
    .filter(Boolean);
  return statements
    .filter((stmt) => !/\bCONCURRENTLY\b/i.test(stmt))
    .map((stmt) => ({
      file,
      line: 0,
      rule_name: 'no-transaction-lock-timeout',
      level: 'Error',
      message: `Runs under -- NO TRANSACTION, where the runner sets no lock_timeout: \`${stmt.split('\n')[0]?.slice(0, 80)}\``,
      help: 'Move it to a transactional migration; keep only CONCURRENTLY statements here (013/014, 021/022).',
    }));
}

async function lint(file: string): Promise<Finding[]> {
  const raw = await Bun.file(file).text();
  const up = raw.split(DOWN_MARKER)[0];

  if (file.endsWith(BASELINE_FILE) && BASELINE_MARKER.test(up)) {
    console.log(
      `   ${file.split('/').pop()}: baseline squash — runs only on an empty database, skipped.`,
    );
    return [];
  }

  // Squawk reads paths, not stdin, and the reported filename comes from the
  // path — so the temp file keeps the original basename to keep output honest.
  const tmp = `${process.env.TMPDIR || '/tmp'}/squawk-${Date.now()}-${file.split('/').pop()}`;
  await Bun.write(tmp, up);

  const inTransaction = !NO_TRANSACTION_MARKER.test(up);
  const unbounded = inTransaction ? [] : lockWaitsWithoutTimeout(file, up);
  const excluded = inTransaction
    ? [...ALWAYS_EXCLUDED, ...TRANSACTIONAL_ONLY_EXCLUDED]
    : ALWAYS_EXCLUDED;

  try {
    // `--assume-in-transaction`: the runner's BEGIN/COMMIT is the ambient
    // context these statements execute in. Without it squawk asks for
    // `IF NOT EXISTS` guards against partial application, which cannot happen
    // when the whole migration rolls back as a unit.
    //
    // Withheld from `-- NO TRANSACTION` files, and that is the useful half:
    // there partial application is exactly what happens on failure, so the
    // demand for idempotent statements becomes a real requirement rather than
    // noise, and the linter starts making it.
    const proc = Bun.spawn(
      [
        'bun',
        'x',
        'squawk',
        ...(inTransaction ? ['--assume-in-transaction'] : []),
        `--exclude=${excluded.join(',')}`,
        '--reporter',
        'json',
        tmp,
      ],
      // From this script's root: run from the extensions repo, `bun x` would
      // otherwise miss the engine's pinned squawk-cli and fetch a package named
      // `squawk` from npm instead.
      { cwd: SCRIPT_ROOT, stdout: 'pipe', stderr: 'pipe' },
    );
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;

    // The linter's own exit code, which this used to discard.
    //
    // squawk exits 1 both for "I found hazards" and for "I could not run", and
    // the two are told apart by what came back on stdout: findings, or nothing.
    // Reading only stdout meant a linter that never started — not installed, a
    // renamed binary, a crash — produced an empty parse, no findings, and
    // `✅ No upgrade hazards found`. Measured on 2026-09-04 by making the
    // binary unresolvable: the gate passed a migration adding a NOT NULL column
    // with no default, which is the hazard it exists to refuse.
    //
    // This is the same class as the unchecked `gzip.exitCode` on the backup
    // paths: a process was awaited, its verdict was not, and the absence of a
    // complaint was read as approval.
    const trimmed = out.trim();
    if (trimmed === '') {
      if (code === 0) return unbounded; // squawk ran and said nothing.
      console.error(`❌ ${file}: the migration linter did not run (exit ${code}).`);
      console.error(
        '   Nothing came back on stdout, so nothing was linted. Green here would mean\n' +
          '   "did not look", which is how this gate stops being one.\n' +
          (err.trim() ? `   squawk said: ${err.trim().split('\n').slice(0, 4).join('\n   ')}` : ''),
      );
      process.exit(1);
    }

    let parsed: Finding[];
    try {
      parsed = JSON.parse(trimmed) as Finding[];
    } catch {
      // Output that is not the JSON reporter's is not a clean bill of health
      // either — it is a linter saying something this code cannot read.
      console.error(`❌ ${file}: the migration linter's output was not JSON (exit ${code}).`);
      console.error(`   ${trimmed.split('\n').slice(0, 4).join('\n   ')}`);
      process.exit(1);
    }
    return [...unbounded, ...parsed.map((f) => ({ ...f, file }))];
  } finally {
    await $`rm -f ${tmp}`.quiet();
  }
}

const files = await changedMigrations();

if (files.length === 0) {
  console.log('✅ No new or changed migrations to check.');
  process.exit(0);
}

console.log(`Checking ${files.length} migration(s):`);
for (const f of files) console.log(`   ${f}`);
console.log();

const findings: Finding[] = [];
for (const f of files) findings.push(...(await lint(f)));

if (findings.length === 0) {
  console.log('✅ No upgrade hazards found.');
  process.exit(0);
}

for (const f of findings) {
  console.log(`${f.level === 'Warning' ? '⚠️ ' : '❌'} ${f.file}:${f.line}`);
  console.log(`   [${f.rule_name}] ${f.message}`);
  if (f.help) console.log(`   ${f.help}`);
  console.log(`   https://squawkhq.com/docs/${f.rule_name}`);
  console.log();
}

console.log(
  `${findings.length} hazard(s) found.\n\n` +
    `These are not style notes — each one describes a statement that behaves\n` +
    `differently on a customer's populated database than on CI's empty one.\n` +
    `If a hazard is deliberate and understood, say so in the migration's header\n` +
    `comment and add the rule to EXCLUDED here with the reasoning, so the next\n` +
    `person inherits the argument rather than the silence.\n`,
);
process.exit(1);

/**
 * Writing an index on a table that already has rows? Add `-- NO TRANSACTION`
 * to the migration and use `CREATE INDEX CONCURRENTLY IF NOT EXISTS`. The
 * runner will skip the transaction wrapper, and this gate will start holding
 * the file to the stricter standard that choice earns: every statement has to
 * be safe to run twice, because nothing rolls back if one of them fails.
 */
