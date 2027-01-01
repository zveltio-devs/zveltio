/** What the release gate reads from a commit's check runs, and that each name it asks for exists. */
import { expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface CheckRun {
  name: string;
  conclusion: string | null;
  started_at: string | null;
}
const ROOT = join(import.meta.dir, '../../../../..');
// By path: the script is outside this package's type-checked root.
const { missingChecks, REQUIRED_CHECKS } = (await import(
  join(ROOT, 'scripts', 'release-gate.ts')
)) as { missingChecks: (runs: CheckRun[]) => string[]; REQUIRED_CHECKS: string[] };

const green: CheckRun[] = REQUIRED_CHECKS.map((name) => ({
  name: `${name} (1)`,
  conclusion: 'success',
  started_at: '2027-01-01T10:00:00Z',
}));
const add = (conclusion: string | null, started_at: string, name = 'Lint (1)') =>
  missingChecks([...green, { name, conclusion, started_at }]);

it('passes when every check is green, and names one that did not run', () => {
  expect(missingChecks(green)).toEqual([]);
  expect(missingChecks(green.filter((c) => !c.name.startsWith('Lint')))).toEqual(['Lint: no run']);
});

it('asks for every job of a matrix, and for the newest run of each', () => {
  expect(add('failure', '2027-01-01T10:00:00Z', 'Lint (2)')).toEqual(['Lint (2): failure']);
  expect(add('failure', '2027-01-01T11:00:00Z')).toEqual(['Lint (1): failure']);
  expect(add(null, '2027-01-01T11:00:00Z')).toEqual(['Lint (1): not finished']);
  expect(add('failure', '2027-01-01T09:00:00Z')).toEqual([]);
});

it('asks only for names that a workflow has', () => {
  const dir = join(ROOT, '.github/workflows');
  const names = readdirSync(dir)
    .flatMap((f) => readFileSync(join(dir, f), 'utf8').match(/^ {4}name: .+$/gm) ?? [])
    .join('\n');
  for (const want of REQUIRED_CHECKS) expect(names).toContain(want);
});
