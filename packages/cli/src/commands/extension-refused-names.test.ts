// ADR 0108: a manifest key or permission that was removed, or never was one, is
// refused by `pack`, before it writes anything, and by `validate`.
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'index.ts');
let root: string;
let dir: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zv-names-'));
  dir = join(root, 'names');
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(join(dir, 'engine', 'index.ts'), 'export default { actions: {} };\n');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const good = {
  name: 'names',
  displayName: 'Names',
  category: 'custom',
  description: 'd',
  version: '1.0.0',
};

function run(command: 'pack' | 'validate') {
  const proc = Bun.spawnSync(['bun', CLI, 'extension', command, '--dir', dir]);
  return { out: `${proc.stdout}${proc.stderr}`, code: proc.exitCode };
}

it('pack and validate refuse the names the engine refuses, and say what to do', () => {
  const manifest = join(dir, 'manifest.json');
  const bad = JSON.stringify({
    ...good,
    permision: [],
    permissions: ['db:admin'],
    contributes: { studio: true },
    engine: { entry: 'engine/index.js', bundled: true, isolation: 'worker' },
    integrity: { engineSha256: 'a'.repeat(64) },
  });
  writeFileSync(manifest, bad);
  for (const command of ['pack', 'validate'] as const) {
    const r = run(command);
    expect(r.code, command).toBe(1);
    expect(r.out).toContain('unknown key "permision": take it out, or correct its spelling');
    expect(r.out).toContain('"contributes.studio" was removed: take it out');
    expect(r.out).toContain('"engine.isolation" was removed: take it out');
    expect(r.out).toContain('permission "db:admin" was removed');
  }
  expect(readFileSync(manifest, 'utf8')).toBe(bad);
  expect(existsSync(join(dir, 'engine', 'index.js'))).toBe(false);

  writeFileSync(manifest, JSON.stringify(good));
  expect(run('pack').code).toBe(0);
  const packed = run('validate');
  expect(packed.out).not.toContain('MANIFEST_');
  expect(packed.code).toBe(0);
}, 60_000);
