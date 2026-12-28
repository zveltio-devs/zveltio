/**
 * A bundle that no longer matches its manifest — or its source — must not pass
 * validate. Before this check, `publish --no-pack` archived and signed a stale
 * `engine/index.js` and said nothing.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { checkBundleIntegrity } from './extension-validate.js';
import { jobsEntryMissing } from '../lib/bundle-sources.js';
import { extensionPackCommand, hashEngineSources } from './extension-pack.js';

function fixture(opts: { bundle: string; source: string }): {
  dir: string;
  integrity: { engineSha256: string; sourceSha256: string };
} {
  const dir = mkdtempSync(join(tmpdir(), 'zv-integrity-'));
  mkdirSync(join(dir, 'engine'), { recursive: true });
  writeFileSync(join(dir, 'engine', 'index.ts'), opts.source);
  writeFileSync(join(dir, 'engine', 'index.js'), opts.bundle);
  return {
    dir,
    integrity: {
      engineSha256: createHash('sha256').update(opts.bundle).digest('hex'),
      sourceSha256: hashEngineSources(dir),
    },
  };
}

describe('checkBundleIntegrity', () => {
  test('passes when bundle and source both match what pack recorded', () => {
    const f = fixture({ bundle: 'export default 1;', source: 'export default 1;' });
    expect(checkBundleIntegrity(f.dir, { integrity: f.integrity })).toEqual([]);
  });

  test('flags a bundle whose bytes changed after pack', () => {
    const f = fixture({ bundle: 'export default 1;', source: 'export default 1;' });
    writeFileSync(join(f.dir, 'engine', 'index.js'), 'export default 2;');
    const codes = checkBundleIntegrity(f.dir, { integrity: f.integrity }).map((e) => e.code);
    expect(codes).toContain('BUNDLE_HASH_MISMATCH');
  });

  test('flags a packed bundle that was deleted', () => {
    const f = fixture({ bundle: 'export default 1;', source: 'export default 1;' });
    rmSync(join(f.dir, 'engine', 'index.js'));
    const codes = checkBundleIntegrity(f.dir, { integrity: f.integrity }).map((e) => e.code);
    expect(codes).toEqual(['BUNDLE_MISSING']);
  });

  test('flags a source edited after the last pack', () => {
    const f = fixture({ bundle: 'export default 1;', source: 'export default 1;' });
    writeFileSync(join(f.dir, 'engine', 'index.ts'), 'export default 1; // security fix');
    const errors = checkBundleIntegrity(f.dir, { integrity: f.integrity });
    expect(errors.map((e) => e.code)).toEqual(['BUNDLE_OLDER_THAN_SOURCE']);
    expect(errors[0]?.severity).not.toBe('warning');
  });

  // `content/pages/engine/index.ts` bundles `../client/icons.ts`; the hash
  // covered `engine/` only, so an edit there left validate and the gate green
  // over a bundle that did not have it.
  test('flags an edit to a file outside engine/ that the bundle imports', () => {
    const f = fixture({
      bundle: 'export default 1;',
      source: "import { ICONS } from '../client/icons.js';\nexport default ICONS;\n",
    });
    mkdirSync(join(f.dir, 'client'));
    writeFileSync(join(f.dir, 'client', 'icons.ts'), 'export const ICONS = 1;');
    writeFileSync(join(f.dir, 'client', 'unused.ts'), 'export const U = 1;');
    const packed = { ...f.integrity, sourceSha256: hashEngineSources(f.dir) };
    expect(checkBundleIntegrity(f.dir, { integrity: packed })).toEqual([]);

    // `--dir content/pages`: imports resolve to absolute paths, the folder's own files did not.
    expect(hashEngineSources(relative(process.cwd(), f.dir))).toBe(packed.sourceSha256);

    writeFileSync(join(f.dir, 'client', 'unused.ts'), 'export const U = 2;'); // not bundled
    expect(checkBundleIntegrity(f.dir, { integrity: packed })).toEqual([]);

    writeFileSync(join(f.dir, 'client', 'icons.ts'), "export const ICONS = 1; // 'zz-new'");
    const codes = checkBundleIntegrity(f.dir, { integrity: packed }).map((e) => e.code);
    expect(codes).toEqual(['BUNDLE_OLDER_THAN_SOURCE']);
  });

  // Following imports must not move the hash of an extension whose imports stay
  // in engine/: 54 of the 55 packed first-party bundles. The digest is the one
  // the engine/-only rule gave for this tree.
  test('keeps the recorded hash of a bundle that imports nothing outside engine/', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zv-integrity-'));
    mkdirSync(join(dir, 'engine', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'engine', 'migrations'));
    writeFileSync(
      join(dir, 'engine', 'index.ts'),
      "import { a } from './lib/a.js';\nexport default a;\n",
    );
    writeFileSync(join(dir, 'engine', 'lib', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'engine', 'lib', 'a.test.ts'), 'test\n');
    writeFileSync(join(dir, 'engine', 'index.js'), 'x\n');
    writeFileSync(join(dir, 'engine', 'migrations', '001.sql'), 'select 1;\n');
    expect(hashEngineSources(dir)).toBe(
      'd2d4ae370188315000b4c83107fee5adb98ab5862c810efb85e8deb5e11536bf',
    );
  });

  test('warns, does not fail, when an older CLI recorded no source hash', () => {
    const f = fixture({ bundle: 'export default 1;', source: 'export default 1;' });
    const errors = checkBundleIntegrity(f.dir, {
      integrity: { engineSha256: f.integrity.engineSha256 },
    });
    expect(errors.map((e) => e.code)).toEqual(['BUNDLE_SOURCE_UNRECORDED']);
    expect(errors[0]?.severity).toBe('warning');
  });

  test('is silent for an extension that ships no bundle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zv-integrity-'));
    expect(checkBundleIntegrity(dir, { integrity: { engineSha256: 'x' } })).toEqual([]);
  });
});

describe('jobs declared and nowhere to run them from', () => {
  const manifest = { name: 'a/b', version: '1.0.0', jobs: [{ name: 'send' }] };

  test('no engine/jobs.ts is said, with what to write', () => {
    const f = fixture({ bundle: '', source: 'export default { jobs: { async send() {} } };' });
    expect(jobsEntryMissing(f.dir, manifest)).toContain('`export default { send }`');
    writeFileSync(join(f.dir, 'engine', 'jobs.ts'), 'export default { async send() {} };');
    expect(jobsEntryMissing(f.dir, manifest)).toBeNull();
  });

  test('a manifest without jobs asks for nothing', () => {
    const f = fixture({ bundle: '', source: 'export default {};' });
    expect(jobsEntryMissing(f.dir, { jobs: [] })).toBeNull();
    expect(jobsEntryMissing(f.dir, null)).toBeNull();
  });

  test('pack refuses it', async () => {
    const f = fixture({ bundle: '', source: 'export default {};' });
    writeFileSync(join(f.dir, 'manifest.json'), JSON.stringify(manifest));
    await expect(extensionPackCommand({ dir: f.dir })).rejects.toThrow('no engine/jobs.ts');
  });
});
