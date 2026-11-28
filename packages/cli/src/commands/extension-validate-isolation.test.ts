// v2 entry 14: `engine.isolation` is gone — the engine decides where an extension
// runs (ADR 0062). `extension validate` refuses a manifest that still declares it.
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'index.ts');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function validate(engine: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'zv-iso-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(join(dir, 'engine', 'index.ts'), 'export default { name: "iso" };\n');
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      name: 'iso',
      displayName: 'Iso',
      category: 'auth',
      description: 'd',
      version: '1.0.0',
      engine,
    }),
  );
  const proc = Bun.spawnSync(['bun', CLI, 'extension', 'validate', '--dir', dir]);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colour codes
  const out = (proc.stdout.toString() + proc.stderr.toString()).replace(/\x1b\[[0-9;]*m/g, '');
  return { out, code: proc.exitCode };
}

describe('extension validate: engine.isolation', () => {
  it('refuses a manifest that declares it, for either value', () => {
    for (const isolation of ['worker', 'inline']) {
      const r = validate({ entry: 'engine/index.js', bundled: true, isolation });
      expect(r.code).toBe(1);
      expect(r.out).toContain('engine.isolation is not part of the manifest');
    }
  }, 60_000);

  it('does not refuse a manifest without it for that reason', () => {
    const r = validate({ entry: 'engine/index.js', bundled: true });
    expect(r.out).not.toContain('engine.isolation');
  }, 60_000);
});
