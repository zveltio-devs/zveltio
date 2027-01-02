import { afterAll, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const INSTALLER = resolve(import.meta.dir, '../../../../../scripts/install.sh');
const bin = mkdtempSync(join(tmpdir(), 'zv-inst-'));
afterAll(() => rmSync(bin, { recursive: true, force: true }));

// `clear` fails without a TERM, and under `set -e` that ended the install at the
// banner. Found on a clean Ubuntu through `ssh host command`.
it('gets past its banner when TERM is not set', () => {
  // No docker in this PATH, so the installer stops at the first thing it checks after the banner.
  for (const tool of ['cat', 'clear', 'grep', 'head']) {
    const path = Bun.which(tool);
    if (path) symlinkSync(path, join(bin, tool));
  }
  const run = Bun.spawnSync(
    [Bun.which('bash')!, INSTALLER, '--mode', 'docker', '--version', '0.0.0'],
    {
      env: { PATH: bin },
    },
  );
  expect(run.stderr.toString()).toContain('Docker mode requires Docker');
  expect(run.exitCode).toBe(1);
});
