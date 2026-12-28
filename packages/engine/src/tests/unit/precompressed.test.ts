/** The compressed copy of a built file goes only to a browser that takes it. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { precompressed } from '../../lib/precompressed.js';

let root = '';
const at = (path: string) => join(root, path);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'zv-precompressed-'));
  mkdirSync(at('_app/immutable'), { recursive: true });
  for (const f of ['both.js', 'both.js.br', 'both.js.gz', 'plain.woff2', 'gz.css', 'gz.css.gz']) {
    writeFileSync(at(`_app/immutable/${f}`), f);
  }
  for (const f of ['index.html', 'index.html.br']) writeFileSync(at(f), f);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sent = async (path: string, accept?: string) => {
  const found = await precompressed(at(path), accept);
  return found && [found.encoding, await found.file.text()];
};

describe('precompressed', () => {
  it('prefers brotli, then gzip', async () => {
    expect(await sent('_app/immutable/both.js', 'gzip, deflate, br, zstd')).toEqual([
      'br',
      'both.js.br',
    ]);
    expect(await sent('_app/immutable/both.js', 'gzip')).toEqual(['gzip', 'both.js.gz']);
    expect(await sent('_app/immutable/gz.css', 'br, gzip')).toEqual(['gzip', 'gz.css.gz']);
  });

  it('sends the file itself to a browser that takes neither, or has no copy', async () => {
    expect(await sent('_app/immutable/both.js')).toBeNull();
    expect(await sent('_app/immutable/both.js', 'identity')).toBeNull();
    expect(await sent('_app/immutable/both.js', 'br;q=0, gzip; q=0.0')).toBeNull();
    expect(await sent('_app/immutable/plain.woff2', 'br')).toBeNull();
  });

  it('leaves a page alone: its nonce is written into each answer', async () => {
    expect(await sent('index.html', 'br')).toBeNull();
  });
});
