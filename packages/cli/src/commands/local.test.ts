// The parts of `zveltio local` that need no Docker: which files are seed files and in what
// order, and how a record names another. The command itself runs in CI (`scripts/local-instance.sh`).
import { afterAll, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePeriod, seedFiles, seedGroups, type SeedNames } from './local.js';

const dir = mkdtempSync(join(tmpdir(), 'zv-cli-local-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('reads the files in the order of their numbers', () => {
  for (const f of ['10-orders.json', '2-customers.json', 'cities.json', 'notes.md']) {
    writeFileSync(join(dir, f), '[]');
  }
  expect(seedFiles(dir).map((f) => f.collection)).toEqual(['customers', 'orders', 'cities']);
  expect(seedFiles(join(dir, 'none'))).toEqual([]);
});

const relation = (name: string, type: string, to: string) => ({
  name,
  type,
  options: { related_collection: to },
});

it('gives a relation the id the engine gave the record it names', () => {
  const names: SeedNames = { customers: { ana: 'u1', ion: 'u2' } };
  const fields = [relation('customer', 'm2o', 'customers'), relation('also', 'm2m', 'customers')];
  const [group, ...rest] = seedGroups(
    'orders',
    [{ id: 'first', customer: 'ana', also: ['ion', 'a-real-id'], note: 'ana' }, { customer: null }],
    [...fields, { name: 'note', type: 'text' }],
    names,
  );
  expect(rest).toEqual([]);
  expect(group?.ids).toEqual(['first', undefined]);
  expect(group?.records).toEqual([
    // A text that happens to be a name stays a text.
    { customer: 'u1', also: ['u2', 'a-real-id'], note: 'ana' },
    { customer: null },
  ]);
});

it('sends a record after the one of its own file it names', () => {
  const names: SeedNames = { pages: {} };
  const sent: unknown[][] = [];
  for (const g of seedGroups(
    'pages',
    [{ id: 'home' }, { id: 'about', parent: 'home' }, { id: 'team', parent: 'about' }, {}],
    [relation('parent', 'm2o', 'pages')],
    names,
  )) {
    sent.push(g.records);
    g.ids.forEach((n, i) => {
      if (n) names.pages![n] = `id-${n}-${i}`;
    });
  }
  expect(sent).toEqual([[{}], [{ parent: 'id-home-0' }], [{ parent: 'id-about-0' }, {}]]);
});

it('never uses an authenticator code twice', () => {
  const now = 1_800_000_015_000;
  const period = 60_000_000;
  expect(freePeriod(undefined, now)).toBe(period);
  expect(freePeriod(period - 3, now)).toBe(period);
  expect(freePeriod(period, now)).toBe(period + 1);
  expect(freePeriod(period + 1, now)).toBe(period + 2);
});

it('sends at most what one bulk request takes', () => {
  const many = Array.from({ length: 1001 }, (_, i) => ({ n: i }));
  expect([...seedGroups('a', many, [], {})].map((g) => g.records.length)).toEqual([500, 500, 1]);
});
