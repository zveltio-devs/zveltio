import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emitCollectionTypes, type CollectionShape } from '../schema-codegen.js';
import { generateTypes } from '../schema-watcher.js';

const out = join(tmpdir(), `zv-watcher-types-${process.pid}.d.ts`);
afterEach(async () => {
  await rm(out, { force: true });
});

// The field types where the watcher's own map disagreed with the CLI and the
// engine (`/api/admin/types`), plus a snake_case name and a multiple file.
const collections: CollectionShape[] = [
  {
    name: 'order_lines',
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'meta', type: 'json' },
      { name: 'photo', type: 'image' },
      { name: 'docs', type: 'file', options: { multiple: true } },
      { name: 'secret', type: 'secret' },
      { name: 'shape', type: 'geometry' },
      { name: 'custom', type: 'ext_only_type' },
    ],
  },
  { name: 'tags', fields: [{ name: 'label', type: 'text', required: true }] },
];

async function watcherFile(): Promise<string> {
  const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ collections })),
  );
  const logSpy = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await generateTypes('http://engine.test', out);
  } finally {
    fetchSpy.mockRestore();
    logSpy.mockRestore();
  }
  return readFile(out, 'utf8');
}

describe('schema watcher types', () => {
  it('writes the same interfaces as `zveltio generate-types`', async () => {
    const file = await watcherFile();
    for (const col of collections) expect(file).toContain(emitCollectionTypes(col));
  });

  it('maps each collection to its record interface', async () => {
    const file = await watcherFile();
    expect(file).toContain(`export type CollectionName = 'order_lines' | 'tags';`);
    expect(file).toContain('  order_lines: Order_lines;\n  tags: Tags;');
    expect(file).toContain('export type ZveltioSchema = CollectionTypeMap;');
  });
});
