import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownExtensions, signedCopy, trustedKeys } from './local-extensions.js';

const made: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'zv-local-ext-'));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const put = (root: string, path: string, manifest: Record<string, unknown>) => {
  mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, path, 'manifest.json'), JSON.stringify(manifest));
};

describe('the extensions of ./extensions', () => {
  it('are found at any category depth, each after the ones it needs', () => {
    const root = temp();
    put(root, 'business/a', { name: 'business/a', dependencies: [{ name: 'z' }, { name: 'crm' }] });
    put(root, 'z', { name: 'z' });
    put(root, 'z/node_modules/x', { name: 'x' });
    expect(ownExtensions(root).map((x) => x.name)).toEqual(['z', 'business/a']);
    expect(ownExtensions(join(root, 'none'))).toEqual([]);
  });

  it('refuses a name that is no path, and one used twice', () => {
    const root = temp();
    put(root, 'a', { name: "../a'; rm -rf /" });
    expect(() => ownExtensions(root)).toThrow('"name" must be');
    put(root, 'a', { name: 'same' });
    put(root, 'b', { name: 'same' });
    expect(() => ownExtensions(root)).toThrow('"same" is both');
  });
});

it('trusts one key for the instance, beside the ones already trusted', async () => {
  const dir = temp();
  const other = { keyId: 'mine', publicKeyHex: 'ab' };
  const first = await trustedKeys(dir, JSON.stringify([other]));
  expect(JSON.parse(first)).toMatchObject([other, { keyId: 'zveltio-local' }]);
  expect(await trustedKeys(dir, first)).toBe(first);
});

it('signs a copy, whose digest moves with a file and only then', async () => {
  const [root, dir] = [temp(), temp()];
  put(root, 'notes', {
    name: 'notes',
    version: '1.0.0',
    contributes: { engine: false },
    collections: ['notes_items'],
  });
  mkdirSync(join(root, 'notes/schema/collections'), { recursive: true });
  const file = join(root, 'notes/schema/collections/notes_items.json');
  writeFileSync(file, '{"name":"notes_items","fields":[]}');
  const [x] = ownExtensions(root);
  const one = await signedCopy(dir, x!);
  expect(JSON.parse(readFileSync(join(one.copy, 'signature.json'), 'utf8'))).toMatchObject({
    keyId: 'zveltio-local',
    tier: 'private',
  });
  // The project's own files hold no signature that only this machine trusts.
  expect(existsSync(join(root, 'notes/signature.json'))).toBe(false);
  expect((await signedCopy(dir, x!)).digest).toBe(one.digest);
  writeFileSync(file, '{"name":"notes_items","fields":[{"name":"a","type":"text"}]}');
  expect((await signedCopy(dir, x!)).digest).not.toBe(one.digest);
});
