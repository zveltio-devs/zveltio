/**
 * The collection files that extension-api v2 promises to keep reading
 * (`packages/sdk/extension-api/samples/collections`, ADR 0108), created for
 * real: every key and field type in them becomes tables, rules and grants, and
 * the next load owes nothing. `unit/extension-api-v2.test.ts` checks that they
 * use all of the format.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { applyDeclaredCollections } from '../../lib/extensions/declared-collections.js';
import { planExtensionSchema } from '../../lib/schema-artifact/apply.js';
import { dropTestCollection, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const EXT = 'operations/sample-v2';
const DIR = join(import.meta.dir, '../../../../sdk/extension-api/samples/collections');

d('extension-api v2: the sample collections on a real database', () => {
  let db: Database;
  // Under names of their own, so they meet no other test's collections.
  const names = [...new Bun.Glob('*.json').scanSync(DIR)].map((f) => f.slice(0, -5));
  const own = (n: string) => `v2s_${n}`;
  const files: Record<string, string> = {};

  beforeAll(async () => {
    ({ db } = await getTestApp());
    const rename = (key: string, v: unknown) =>
      ['target', 'related_collection'].includes(key) && typeof v === 'string'
        ? own(v)
        : key === 'related_collections'
          ? (v as string[]).map(own)
          : v;
    // CI's harness servers have no PostGIS, so a `geometry` field is created only
    // where the server has it.
    const has = (
      await sql<{ name: string }>`SELECT name FROM pg_available_extensions`.execute(db)
    ).rows.map((r) => r.name);
    const needs: Record<string, string> = { geometry: 'postgis', vector: 'vector' };
    for (const n of names) {
      const c = JSON.parse(await Bun.file(join(DIR, `${n}.json`)).text());
      c.fields = c.fields.filter(
        (f: { type: string }) => !needs[f.type] || has.includes(needs[f.type] as string),
      );
      files[`collections/${own(n)}.json`] = JSON.stringify({ ...c, name: own(n) }, rename);
    }
  }, 60_000);

  afterAll(async () => {
    if (db) for (const n of names) await dropTestCollection(db, own(n));
  });

  it('are created, and the next load owes nothing', async () => {
    await applyDeclaredCollections(db, EXT, files, true);
    expect(await planExtensionSchema(db, EXT, files)).toEqual([]);
  }, 120_000);
});
