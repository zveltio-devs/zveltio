/**
 * `testHost` (`@zveltio/sdk/testing`) stands in for the engine in the tests of
 * extensions, so it is held to it: the same records and the same questions, asked
 * of the data API and of `testHost`, must be answered the same.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataApiReadQuery, HostCollections } from '@zveltio/sdk/extension';
import { ActionRefusal } from '@zveltio/sdk/extension';
import { type TestHostOptions, testHost } from '@zveltio/sdk/testing';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `thost_${Date.now()}`;
const FIELDS = [
  { name: 'title', type: 'text', required: true },
  { name: 'code', type: 'text', unique: true },
  { name: 'qty', type: 'integer' },
  { name: 'price', type: 'decimal' },
  { name: 'due', type: 'date' },
  { name: 'done', type: 'boolean', defaultValue: false },
  { name: 'status', type: 'text', defaultValue: 'draft' },
];
// Every title starts with a capital: the database's locale decides whether
// `bob` comes before `Cip`.
const ROWS = [
  { title: 'Ana', code: 'a', qty: 2, price: 12.5, due: '2026-01-05', done: true },
  { title: 'Bob', code: 'b', qty: 10, price: '0.30', due: '2026-01-04' },
  { title: 'Cip', qty: 9, price: '12345678901234567.25', status: 'sent' },
  { title: 'Dan', code: 'd', due: '2026-02-01' },
];
type Row = Record<string, unknown>;
type Call = (c: HostCollections) => Promise<unknown>;

const dir = mkdtempSync(join(tmpdir(), 'zv-test-host-'));
mkdirSync(join(dir, 'schema/collections'), { recursive: true });
writeFileSync(
  join(dir, `schema/collections/${C}.json`),
  JSON.stringify({ name: C, fields: FIELDS }),
);
const id = { type: 'object', required: ['n'], properties: { n: { type: 'integer', default: 1 } } };
writeFileSync(
  join(dir, 'manifest.json'),
  JSON.stringify({
    name: 'thost',
    actions: [
      { name: 'do', reads: [C], writes: [C], enqueues: ['later'] },
      { name: 'typed', input: { ...id, additionalProperties: false } },
      { name: 'calls', calls: ['thost.typed'], reads: [] },
    ],
    jobs: [
      { name: 'later', input: id, writes: [C], mail: true, enqueues: ['out'] },
      { name: 'out', writes: [C], egress: ['api.example.com'] },
    ],
  }),
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `call` as the action `do`, on `ROWS` unless told otherwise. */
const inHost = (call: Call, o: Partial<TestHostOptions> = {}) =>
  testHost({
    dir,
    rows: { [C]: ROWS },
    actions: { do: (_, h) => call(h.collections) },
    ...o,
  }).action('do');

d('testHost answers as the engine', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const ask = async (method: string, path = '', body?: unknown) => {
    const res = await app.request(`/api/data/${C}${path}`, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Row };
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, { name: C, fields: FIELDS } as never);
    for (const row of ROWS) expect((await ask('POST', '', row)).status).toBe(201);
  }, 60_000);
  afterAll(async () => {
    if (db) await DDLManager.dropCollection(db, C).catch(() => undefined);
  });

  const asked: DataApiReadQuery[] = [
    {},
    { sort: 'title' },
    { sort: 'qty', order: 'asc' },
    { sort: 'qty' },
    { sort: 'due', order: 'asc', limit: 2, page: 2 },
    { limit: 3, count: 'none' },
    { limit: 0 },
    { limit: 501 },
    { sort: 'nothing' },
    ...[
      { status: 'draft' },
      { status: { neq: 'draft' } },
      { code: { neq: 'a' } },
      { code: { null: true } },
      { code: { not_null: true } },
      { code: null },
      { code: { in: ['a', 'd'] } },
      { code: { not_in: ['a'] } },
      { qty: { gte: 9, lt: 10 } },
      { qty: '10' },
      { due: { lte: '2026-01-05' } },
      { title: { contains: 'A' } },
      { title: { not_contains: 'a' } },
      { title: { starts_with: 'b' } },
      { done: true },
      { _or: [{ title: 'Ana' }, { _and: [{ status: 'sent' }, { qty: 9 }] }] },
      { title: { constructor: 'x' } },
      { nothing: 1 },
      [],
    ].map((filter) => ({ filter: filter as never, sort: 'title', order: 'asc' as const })),
  ];
  for (const query of asked) {
    it(`list ${JSON.stringify(query)}`, async () => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query))
        params.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      const real = await ask('GET', `?${params}`);
      const told = await inHost((c) => c.list(C, query)).then(
        (body) => ({ status: 200, body: body as Row }),
        (e) => ({ status: (e as { status: number }).status, body: {} as Row }),
      );
      expect(told.status).toBe(real.status);
      if (real.status !== 200) return;
      const seen = ({ body }: { body: Row }) => ({
        // Every own value, as it is served: a number, or text where a double would lose a digit.
        records: (body.records as Row[]).map((r) => FIELDS.map((f) => r[f.name])),
        pagination: body.pagination,
        more: body.next_cursor !== null && body.next_cursor !== undefined,
      });
      expect(seen(told)).toEqual(seen(real));
    });
  }

  it('writes: a default, a field unknown, one missing, one taken', async () => {
    const writes: Row[] = [
      { title: 'Eva', qty: 3, price: 0.1 },
      { title: 'x', nope: 1 },
      { qty: 1 },
      { title: 'y', code: 'a' },
    ];
    for (const data of writes) {
      const real = await ask('POST', '', data);
      const told = await inHost((c) => c.insert(C, data)).then(
        (body) => ({ status: 201, body: body as Row }),
        (e) => ({ status: (e as { status: number }).status, body: e as Row }),
      );
      expect(told.status).toBe(real.status);
      if (real.status === 201) {
        const own = (r: Row) => FIELDS.map((f) => r[f.name]);
        expect(own(told.body)).toEqual(own(real.body));
        await ask('DELETE', `/${real.body.id}`);
      } else if (real.status === 422) {
        const at = (e: unknown) => (e as { pointer: string }[]).map((x) => x.pointer);
        expect(at(told.body.errors)).toEqual(at(real.body.errors));
      }
    }
  });
});

describe('testHost', () => {
  it('holds an action to its manifest: collections, input, jobs, calls', async () => {
    const run = (name: string, input: unknown, o: Partial<TestHostOptions>) =>
      testHost({ dir, ...o }).action(name, input);
    expect(inHost((c) => c.list('contacts'))).rejects.toThrow('does not list in reads');
    expect(inHost((c) => c.delete('contacts', 'x'))).rejects.toThrow('does not list in writes');
    const typed = async (input: unknown) => input;
    expect(await run('typed', {}, { actions: { typed } })).toEqual({ n: 1 });
    expect(run('typed', { n: 'x' }, { actions: { typed } })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    const other = {
      do: (_: unknown, h: { enqueue(j: string, i: unknown): Promise<string> }) =>
        h.enqueue('out', {}),
    };
    expect(run('do', {}, { actions: other })).rejects.toThrow('does not list it in enqueues');
    const calls = (to: string): Partial<TestHostOptions> => ({
      actions: { calls: (_, h) => h.actions!.run('thost', to, { n: 3 }) },
      with: [{ dir, actions: { typed } }],
    });
    expect(await run('calls', {}, calls('typed'))).toEqual({ n: 3 });
    expect(run('calls', {}, calls('do'))).rejects.toThrow('does not list in calls');
  });

  it('a refusal undoes the records and the queue; what a job with egress wrote stays', async () => {
    const t = testHost({
      dir,
      rows: { [C]: ROWS },
      actions: {
        do: async (_, h) => {
          const { records } = await h.collections.list(C);
          await h.collections.update(C, (records as Row[])[0]!.id as string, { qty: 99 });
          await h.enqueue('later', {});
          throw new ActionRefusal(409, 'no', 'no');
        },
      },
      jobs: {
        out: async (_, h) => {
          await h.collections.insert(C, { title: 'kept' });
          await h.fetch!('https://api.example.com');
        },
      },
    });
    expect(await t.action('do').catch((e) => e.code)).toBe('no');
    expect(t.queued).toEqual([]);
    expect(t.rows(C).some((r) => r.qty === 99)).toBe(false);
    expect(await t.job('out').catch((e) => e.message)).toContain('was given no fetch');
    expect(t.rows(C)).toHaveLength(ROWS.length + 1);
  });

  it('runs what is queued, keeps the mail, and lets another write land first', async () => {
    let raced = false;
    const t = testHost({
      dir,
      rows: { [C]: [{ id: 'one', title: 'Ana', qty: 1 }] },
      actions: {
        do: async (_, h) => {
          await h.enqueue('later', { n: 7 });
          await h.collections.update(C, 'one', { qty: 5 }, { expect: { qty: [1] } });
        },
      },
      jobs: {
        later: async (input, h) => {
          await h.collections.insert(C, { title: String((input as { n: number }).n) });
          await h.mail.send({ to: ['a@example.com'], subject: 's', text: 't' });
          await h.enqueue('out', {});
          expect(h.enqueue('later', { n: 1 })).rejects.toThrow('does not list it in enqueues');
        },
        out: async (_, h) => {
          await h.collections.insert(C, { title: 'out' });
        },
      },
      beforeWrite: ({ op, rows }) => {
        if (op === 'update' && raced) rows(C)[0]!.qty = 2;
      },
    });
    await t.action('do');
    await t.runQueued();
    expect(t.rows(C).map((r) => r.title)).toEqual(['Ana', '7', 'out']);
    expect(t.mail).toHaveLength(1);
    raced = true;
    expect(t.action('do')).rejects.toMatchObject({ status: 409, code: 'precondition_failed' });
  });
});
