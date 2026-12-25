/**
 * There has never been a stable 3.x release, so the live versions.json carries
 * `"latest": null`. `update` required that field and failed every run — even
 * `--channel beta` — as "Invalid versions response".
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInstallerFrom } from './update.js';

const server = Bun.serve({
  port: 0,
  fetch: () => Response.json({ latest: null, latest_beta: '99.0.0-beta.1', versions: [] }),
});
afterAll(() => server.stop(true));

// Async spawn: a synchronous one blocks this process, and the fake registry
// above lives in it. The install meta pins the current version, so the command
// never waits on an engine at localhost:3000.
const update = (...args: string[]) => updateFrom('1.0.0', ...args);

async function updateFrom(version: string, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'zv-update-'));
  writeFileSync(join(dir, '.zveltio-install.json'), JSON.stringify({ version }));
  const proc = Bun.spawn(
    ['bun', join(import.meta.dir, '../index.ts'), 'update', '--dir', dir, ...args],
    {
      env: { ...process.env, ZVELTIO_VERSIONS_URL: `${server.url}versions.json` },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  return { code: await proc.exited, out };
}

describe('zveltio update with no stable release', () => {
  test('--channel beta finds the beta', async () => {
    const r = await update('--channel', 'beta', '--check');
    expect(r.out).toContain('v99.0.0-beta.1');
    expect(r.out).not.toContain('Invalid versions response');
  });

  test('a later beta of the same version is an update, an earlier one is not', async () => {
    const older = await updateFrom('99.0.0-beta.0', '--channel', 'beta', '--check');
    expect(older.out).toContain('Update available: v99.0.0-beta.0');
    for (const v of ['99.0.0-beta.1', '99.0.0-beta.12', '99.0.0']) {
      expect((await updateFrom(v, '--channel', 'beta', '--check')).out).toContain(
        'Already up to date',
      );
    }
  });

  test('the stable channel says there is none and points at beta', async () => {
    const r = await update('--check');
    expect(r.code).toBe(1);
    expect(r.out).toContain('No stable release has been published yet');
  });
});

// It ran `/tmp/zveltio-update.sh`, a name any account on the machine could take
// first, with the rights of whoever ran `zveltio update`.
test('the downloaded installer runs from a folder only this user can enter', async () => {
  const out = join(mkdtempSync(join(tmpdir(), 'zv-update-')), 'ran');
  const script = `#!/bin/bash\nprintf '%s\\n' "$0" "$(ls -ld "$(dirname "$0")" | cut -c1-10)" "$@" > '${out}'\nexit 7\n`;
  const installer = Bun.serve({ port: 0, fetch: () => new Response(script) });
  try {
    expect(await runInstallerFrom(`${installer.url}install.sh`, ['--dir', '/opt/a b'])).toBe(7);
    const [path, mode, ...args] = readFileSync(out, 'utf8').trim().split('\n');
    expect(mode).toBe('drwx------');
    expect(args).toEqual(['--dir', '/opt/a b']);
    expect(existsSync(dirname(path!))).toBe(false);
  } finally {
    installer.stop(true);
  }
  expect(await runInstallerFrom('http://127.0.0.1:1/install.sh', [])).toBeNull();
});
