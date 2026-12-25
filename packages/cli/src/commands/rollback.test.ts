import { expect, it } from 'bun:test';
import { join } from 'node:path';
import { targetAfterSteps } from './rollback.js';

const rollback = (...args: string[]) => {
  const r = Bun.spawnSync(
    ['bun', join(import.meta.dir, '../index.ts'), 'rollback', '--force', ...args],
    { env: { ...process.env, DATABASE_URL: '' } },
  );
  return { code: r.exitCode, err: r.stderr.toString() };
};

it('refuses a target that is not a schema version', () => {
  for (const to of ['1.0.0-beta.150', '12abc', '-3', '']) {
    const r = rollback(`--to=${to}`);
    expect(r.code).toBe(1);
    expect(r.err).toContain('--to takes a schema version');
  }
  // A number passes, and stops at the next check.
  expect(rollback('--to=150').err).toContain('DATABASE_URL required');
});

it('refuses a count of steps that is not one', () => {
  for (const steps of ['2x', '0', '1.5']) {
    expect(rollback(`--steps=${steps}`).err).toContain('--steps must be a positive integer');
  }
});

it('counts the migrations that ran, not the numbers between them', () => {
  expect(targetAfterSteps([42, 43, 47, 48], 1)).toBe(47);
  expect(targetAfterSteps([42, 43, 47, 48], 2)).toBe(43);
  expect(targetAfterSteps([42, 43], 5)).toBe(0);
});
