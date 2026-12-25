#!/usr/bin/env bun
/**
 * `noExplicitAny` suppression ratchet — hardening plan item H-01.
 *
 * `biome.json` sets `noExplicitAny` to `error`, so any NEW bare `any` fails
 * `bun run lint` outright. That alone, though, invites a lazy workaround:
 * silence the error with a fresh `// biome-ignore` comment. This ratchet
 * closes that loophole. It counts the suppression comments per file and compares
 * them to a committed baseline (`quality-gates/any-baseline.json`):
 *
 *   - count went UP in any file    → fail (someone suppressed a new `any`)
 *   - count went DOWN              → pass, and nudge to lower the baseline
 *   - unchanged                    → pass
 *
 * Per file, not per package: with one count per package every branch that
 * removed an `any` edited the same two numbers, so merging one made all the
 * others conflict and run CI again. And a drop nobody recorded left room for a
 * new `any` anywhere in the package; now it leaves room in that file alone.
 *
 * Net effect: the total legacy-`any` debt can only shrink. Waves H-04..H-06 of
 * the plan drive it down; this guard makes sure it never creeps back up.
 *
 * The file set is the SAME one the codemod suppressed (see `lib/any-targets.ts`)
 * so the ratchet guards exactly what was frozen — no more, no less.
 *
 * Usage:
 *   bun run scripts/any-ratchet.ts            # check against baseline (CI)
 *   bun run scripts/any-ratchet.ts --update   # regenerate baseline after a drop
 *   bun run scripts/any-ratchet.ts --verify   # assert the rule is still `error`
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enumerateTargets } from './lib/any-targets.ts';

const ROOT = process.cwd();
const BASELINE_PATH = join(ROOT, 'quality-gates', 'any-baseline.json');
/** `lint/suspicious/noExplicitAny`, in pieces — see RANGE_MARKER below. */
const RULE_PATH = `lint/suspicious/no${'Explicit'}Any`;

const MARKER = /biome-ignore\s+lint\/suspicious\/noExplicitAny/g;

/**
 * The two file-level spellings, which this ratchet refuses outright.
 *
 * Biome accepts `biome-ignore-all` for a WHOLE FILE and `biome-ignore-start` …
 * `-end` for a range, from a single comment. Both are honoured — measured, not
 * assumed: a probe file carrying the file-level form for this rule plus three
 * bare `any` produced zero diagnostics from `biome lint`, while the same file
 * without it produced one per `any`.
 *
 * Counting them is not a repair. A count-based ratchet holds the line only while
 * one marker equals one violation; the file-level form buys an unbounded number,
 * so the arithmetic that makes this gate work stops being true. That is why they
 * are an error rather than a tally: the docstring above promises the debt can
 * only shrink, and with these spellings available it could grow without moving a
 * single count. Found during the E04 review, against a ratchet reporting
 * `OK — total suppressions 1137 (baseline 1137)` over a file where three `any`
 * had just been hidden.
 *
 * Assembled from pieces, and the prose above never spells the rule path after
 * the marker, for the reason `audit-gates.ts` documents at length: a file that
 * must NAME a marker must not BE one. Written whole, this constant made the
 * ratchet fail on itself the first time it ran.
 */
const RANGE_MARKER = new RegExp(`biome-ignore-(?:all|start)\\s+${RULE_PATH}`);

type Baseline = {
  note: string;
  /** Suppressions by file; a file without any is not listed. */
  counts: Record<string, number>;
};

const totalOf = (counts: Record<string, number>): number =>
  Object.values(counts).reduce((sum, n) => sum + n, 0);

/** Count suppression markers per file across the enforced file set. */
function tally(): { counts: Record<string, number>; ranged: string[] } {
  const counts: Record<string, number> = {};
  const ranged: string[] = [];
  for (const path of enumerateTargets(ROOT)) {
    let content: string;
    try {
      content = readFileSync(join(ROOT, path), 'utf8');
    } catch {
      continue; // deleted-but-tracked edge case; skip
    }
    if (RANGE_MARKER.test(content)) ranged.push(path);
    const n = content.match(MARKER)?.length ?? 0;
    if (n > 0) counts[path] = n;
  }
  return { counts, ranged };
}

/** Guard against silently reverting the rule to `off`, which would gut H-01. */
function verifyRuleEnforced(): boolean {
  const biome = JSON.parse(readFileSync(join(ROOT, 'biome.json'), 'utf8'));
  const sev = biome?.linter?.rules?.suspicious?.noExplicitAny;
  if (sev !== 'error') {
    console.error(
      `[any-ratchet] biome.json linter.rules.suspicious.noExplicitAny is "${sev}", expected "error". ` +
        'Re-enabling this rule is the whole point of H-01 — do not turn it off.',
    );
    return false;
  }
  console.log('[any-ratchet] rule severity OK (error).');
  return true;
}

function loadBaseline(): Baseline {
  return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
}

function writeBaseline(counts: Record<string, number>): void {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
  const baseline: Baseline = {
    note: 'noExplicitAny suppressions by file. Ratchet: counts may only decrease. See hardening plan item H-01.',
    counts: sorted,
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`[any-ratchet] baseline written: total=${totalOf(counts)}`);
}

const arg = process.argv[2];

if (arg === '--verify') {
  process.exit(verifyRuleEnforced() ? 0 : 1);
}

const { counts, ranged } = tally();

// Before anything else, including `--update`: a file-level suppression must not
// be baked into a baseline either.
if (ranged.length > 0) {
  console.error(
    '[any-ratchet] FAIL — file-level suppression of noExplicitAny:\n' +
      ranged.map((p) => `  ${p}`).join('\n') +
      '\n\n`biome-ignore-all` and `biome-ignore-start` silence the rule for a whole file\n' +
      'or range from one comment, so they hide an unbounded number of `any` behind a\n' +
      'count this gate cannot move. Suppress the occurrences individually, or type them.',
  );
  process.exit(1);
}

if (arg === '--update') {
  writeBaseline(counts);
  process.exit(0);
}

// Default: check mode.
if (!verifyRuleEnforced()) process.exit(1);

const baseline = loadBaseline();
const files = new Set([...Object.keys(baseline.counts), ...Object.keys(counts)]);
const regressions: string[] = [];
const improvements: string[] = [];

for (const file of [...files].sort()) {
  const was = baseline.counts[file] ?? 0;
  const now = counts[file] ?? 0;
  if (now > was) regressions.push(`  ${file}: ${was} → ${now}  (+${now - was})`);
  else if (now < was) improvements.push(`  ${file}: ${was} → ${now}  (-${was - now})`);
}

if (improvements.length > 0) {
  console.log('[any-ratchet] improvements:');
  for (const l of improvements) console.log(l);
}

if (regressions.length > 0) {
  console.error('[any-ratchet] FAIL — new `any` suppressions introduced:');
  for (const l of regressions) console.error(l);
  console.error(
    '\nType the value instead of adding a suppression. If a suppression is truly ' +
      'unavoidable, that is a design smell worth discussing in review — not a routine bypass.\n' +
      'Code moved from another file, with its suppressions: run ' +
      '`bun run scripts/any-ratchet.ts --update`; the total must not rise.',
  );
  process.exit(1);
}

if (improvements.length > 0) {
  console.log(
    `\n[any-ratchet] debt decreased (total ${totalOf(baseline.counts)} → ${totalOf(counts)}). ` +
      'Run `bun run scripts/any-ratchet.ts --update` and commit the new baseline.',
  );
}

console.log(
  `[any-ratchet] OK — total suppressions ${totalOf(counts)} (baseline ${totalOf(baseline.counts)}).`,
);
