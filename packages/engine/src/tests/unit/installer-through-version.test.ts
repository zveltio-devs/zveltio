// A version after 3.0.0-beta.160 refuses a database that did not run the whole
// beta chain. The updater stops the engine before it migrates, so without this
// check an older instance was refused and left down.
import { expect, it } from 'bun:test';
import { join } from 'node:path';

const root = join(import.meta.dir, '../../../../..');
const block = async (script: string) =>
  (await Bun.file(join(root, script)).text()).match(
    /# >>> through beta\.160[\s\S]*# <<< through beta\.160/,
  )?.[0];

it('is the same in the three scripts', async () => {
  const updater = await block('install/update.sh');
  expect(updater).toContain('require_through_version()');
  expect(await block('install/install.sh')).toBe(updater as string);
  expect(await block('scripts/install.sh')).toBe(updater as string);
});

it('refuses only an older beta going past 3.0.0-beta.160', async () => {
  const code = (await block('install/update.sh')) as string;
  const allowed = (from: string, to: string) =>
    Bun.spawnSync([
      'bash',
      '-euo',
      'pipefail',
      '-c',
      `${code}\nrequire_through_version "$1" "$2"`,
      'bash',
      from,
      to,
    ]).exitCode === 0;
  for (const [from, to, want] of [
    ['v3.0.0-beta.159', 'v3.0.0-rc.1', false],
    ['3.0.0-beta.99', '3.0.0', false],
    ['v3.0.0-beta.159', 'v3.0.0-beta.161', false],
    ['v3.0.0-beta.159', 'v3.0.0-beta.160', true],
    ['v3.0.0-beta.160', 'v3.0.0-rc.1', true],
    ['v3.0.0-rc.1', 'v3.0.0', true],
    ['v3.0.0', 'v3.0.1', true],
    ['unknown', 'v3.0.0-rc.1', true],
    ['v3.0.0-beta.159', 'master', true],
  ] as const)
    expect([from, to, allowed(from, to)]).toEqual([from, to, want]);
});

it('runs before the updater stops the engine', async () => {
  const updater = await Bun.file(join(root, 'install/update.sh')).text();
  const check = updater.indexOf('if ! require_through_version');
  expect(check).toBeGreaterThan(0);
  expect(check).toBeLessThan(updater.indexOf('systemctl stop zveltio'));
  expect(check).toBeLessThan(updater.indexOf('docker compose up -d'));
});
