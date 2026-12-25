import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'index.ts');

describe('zveltio keys', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'zv-keys-'));
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  // A process of its own: the keys folder is under the home directory, which a
  // running process has already read.
  const keys = (...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, CLI, 'keys', ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    return { code: p.exitCode, out: `${p.stdout}${p.stderr}` };
  };

  it('writes a key only its owner can read, and exports its public half', () => {
    expect(keys('generate', '--id', 'my-org.2026').code).toBe(0);
    const file = join(home, '.zveltio', 'keys', 'my-org.2026.json');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const { out } = keys('export', 'my-org.2026');
    expect(JSON.parse(out)[0].keyId).toBe('my-org.2026');
    expect(out).not.toContain('"d"');
  });

  it.each(['../../escaped', '/abs', 'a/b', '..', ''])('refuses %p as an id', (id) => {
    const { code, out } = keys('generate', '--id', id);
    expect(code).not.toBe(0);
    expect(out).toContain('cannot be a key id');
    expect(existsSync(join(home, 'escaped.json'))).toBe(false);
    expect(readdirSync(join(home, '.zveltio', 'keys'))).toEqual(['my-org.2026.json']);
  });
});
