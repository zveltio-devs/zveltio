/**
 * The unit suite does not boot the app harness.
 *
 * `testing/app-harness.ts` opens the engine's process-wide pool, starts the
 * pg-boss queues and sets env vars, and never undoes any of it. A unit file
 * that called it (guarded by `harnessAvailable()`, so only when
 * TEST_DATABASE_URL is set) changed every unit file that ran after it in the
 * same `bun test` process: the worker proxy's activation gate found a pool and
 * answered 404 for its unregistered test extension, and `initDDLQueue` counted
 * one handler too many. CI runs the unit lane without TEST_DATABASE_URL, so
 * those failures showed only on a machine that had the variable set.
 *
 * A test that needs a database lives in `tests/harness/`.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const UNIT_DIR = import.meta.dir;

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? testFiles(join(dir, e.name))
        : e.name.endsWith('.ts')
          ? [join(dir, e.name)]
          : [],
    )
    .sort();
}

describe('unit suite', () => {
  it('imports no app harness (database tests go in tests/harness/)', () => {
    const offenders = testFiles(UNIT_DIR).filter((f) =>
      /from\s+['"][^'"]*testing\/app-harness(\.js)?['"]/.test(readFileSync(f, 'utf8')),
    );
    expect(offenders.map((f) => f.slice(UNIT_DIR.length + 1))).toEqual([]);
  });
});
