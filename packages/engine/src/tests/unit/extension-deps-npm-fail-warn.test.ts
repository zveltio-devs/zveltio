/**
 * ensureExtensionCoreDeps — bun + npm tarball both fail (extension-deps.ts).
 *
 * The install path ends in maybeSymlinkNodeModules, which links
 * `<cwd>/node_modules` when it is missing. The test runs with cwd in its own
 * tmp dir, so a checkout without node_modules (a fresh worktree before
 * `bun install`) does not get a dangling link planted in it.
 */

import { existsSync, lstatSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { ensureExtensionCoreDeps } from '../../lib/extensions/extension-deps.js';

let extBase: string;
let workCwd: string;
let originalCwd: string;
let originalFetch: typeof fetch;
let originalSpawn: typeof Bun.spawn;

beforeEach(() => {
  extBase = mkdtempSync(join(tmpdir(), 'zveltio-deps-fail-'));
  workCwd = mkdtempSync(join(tmpdir(), 'zveltio-deps-fail-cwd-'));
  originalCwd = process.cwd();
  process.chdir(workCwd);
  originalFetch = globalThis.fetch;
  originalSpawn = Bun.spawn;
});

afterEach(() => {
  process.chdir(originalCwd);
  globalThis.fetch = originalFetch;
  Bun.spawn = originalSpawn;
  for (const dir of [extBase, workCwd]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* */
    }
  }
});

describe('ensureExtensionCoreDeps — install failure', () => {
  it('warns when bun install and npm tarball fetch both fail', async () => {
    Bun.spawn = ((cmd: string[]) => {
      if (cmd[0] === 'bun') {
        return {
          exited: Promise.resolve(1),
          stdout: new ReadableStream(),
          stderr: new ReadableStream(),
        } as ReturnType<typeof Bun.spawn>;
      }
      return originalSpawn(cmd as never);
    }) as typeof Bun.spawn;

    globalThis.fetch = (async () => {
      throw new Error('registry unreachable');
    }) as unknown as typeof fetch;

    const runnerModules = join(originalCwd, 'node_modules');
    const runnerHadModules = existsSync(runnerModules);
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(ensureExtensionCoreDeps(extBase)).resolves.toBeUndefined();
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes('Core package install failed')),
      ).toBe(true);
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes('Extensions with engine routes')),
      ).toBe(true);
      // The link lands in the test's own cwd, never in the runner's checkout.
      expect(readlinkSync(join(workCwd, 'node_modules'))).toBe(join(extBase, 'node_modules'));
      if (!runnerHadModules) {
        let planted = false;
        try {
          lstatSync(runnerModules);
          planted = true;
        } catch {
          /* absent, as before */
        }
        expect(planted).toBe(false);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
