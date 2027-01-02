/**
 * `filters` on `POST /api/sync/pull` (ADR 0084 slice b): a device holds the rows
 * that match, and is told when one it may hold stops matching.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const COLL = `hsfilt_${STAMP}`;
const TAGS = `hsftag_${STAMP}`;
const ROOT = '00000000-0000-0000-0000-000000000001';

type Page = {
  changes: Array<{ id: string; operation: string; data: Record<string, unknown> | null }>;
  cursors: Record<string, string>;
  resync: Record<string, boolean>;
  hasMore: boolean;
  detail?: string;
};

d('sync pull holds what matches a filter (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let tag = '';

  const send = (method: string, path: string, body: object) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });
  const make = async (coll: string, body: object) => {
    const res = await send('POST', `/api/data/${coll}`, body);
    expect(res.status).toBe(201);
    const out = (await res.json()) as { id?: string; data?: { id: string } };
    return (out.data?.id ?? out.id)!;
  };
  const change = async (id: string, body: object) =>
    expect((await send('PATCH', `/api/data/${COLL}/${id}`, body)).status).toBe(200);

  /** A device: what it holds after each pull, the removals it was sent counted. */
  function device(filter?: Record<string, unknown>) {
    const rows = new Map<string, unknown>();
    let cursors: Record<string, string> = {};
    const self = {
      rows,
      removals: 0,
      filter,
      page: async (): Promise<Page & { status: number }> => {
        const res = await send('POST', '/api/sync/pull', {
          collections: [COLL],
          cursors,
          ...(self.filter ? { filters: { [COLL]: self.filter } } : {}),
        });
        return { status: res.status, ...((await res.json()) as Page) };
      },
      once: async () => {
        const p = await self.page();
        expect(p.status).toBe(200);
        if (p.resync[`zvd_${COLL}`]) rows.clear();
        for (const ch of p.changes) {
          if (ch.operation === 'delete') {
            rows.delete(ch.id);
            self.removals++;
          } else rows.set(ch.id, ch.data);
        }
        cursors = { ...cursors, ...p.cursors };
        return p;
      },
      /** Pull until the device holds exactly `ids`: an open transaction elsewhere delays rows. */
      settles: async (ids: string[]) => {
        const want = [...ids].sort();
        for (let i = 0; i < 40; i++) {
          const p = await self.once();
          if (!p.hasMore && Bun.deepEquals([...rows.keys()].sort(), want)) return;
          if (!p.hasMore) await Bun.sleep(50);
        }
        expect([...rows.keys()].sort()).toEqual(want);
      },
    };
    return self;
  }

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: TAGS,
      fields: [{ name: 'name', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        { name: 'status', type: 'text', required: false, unique: false, indexed: false },
        { name: 'amount', type: 'number', required: false, unique: false, indexed: false },
        { name: 'pin', type: 'password', required: false, unique: false, indexed: false },
      ],
    } as never);
    const rel = await send('POST', '/api/relations', {
      name: 'tags',
      type: 'm2m',
      source_collection: COLL,
      source_field: 'tags',
      target_collection: TAGS,
    });
    expect(rel.status).toBeLessThan(300);
    tag = await make(TAGS, { name: 'urgent' });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DROP TABLE IF EXISTS ${sql.id(`zvd_jnc_${COLL}_${TAGS}`)}`.execute(db);
    await sql`DELETE FROM zvd_relations WHERE source_collection = ${COLL}`.execute(db);
    for (const name of [COLL, TAGS]) await dropTestCollection(db, name);
  });

  it('takes groups, and removes a row that leaves every one of them', async () => {
    const mark = `g${STAMP}`;
    const byStatus = await make(COLL, { status: mark, amount: 1 });
    // No status: a comparison with NULL in one branch does not undo the other.
    const byAmount = await make(COLL, { amount: 777 });
    await make(COLL, { status: 'other', amount: 1 });
    const phone = device({ _or: [{ status: mark }, { amount: 777 }] });
    await phone.settles([byStatus, byAmount]);
    await change(byAmount, { amount: 2 });
    await phone.settles([byStatus]);
    expect(phone.removals).toBe(1);
  });

  it('brings the rows that match, and removes one that stops matching', async () => {
    const [a, b, none] = [
      await make(COLL, { status: 'open', amount: 5 }),
      await make(COLL, { status: 'open', amount: 50 }),
      await make(COLL, { amount: 5 }),
    ];
    const closed = await make(COLL, { status: 'closed', amount: 5 });
    const phone = device({ status: 'open', amount: { lt: 10 } });
    await phone.settles([a]);
    // It never had the others, and is not told of them.
    expect(phone.removals).toBe(0);

    await change(b, { amount: 1 });
    await phone.settles([a, b]);
    await change(a, { status: 'closed' });
    await change(none, { amount: 6 });
    await phone.settles([b]);
    await change(closed, { status: 'open' });
    await phone.settles([b, closed]);
    expect((await send('DELETE', `/api/data/${COLL}/${closed}`, {})).status).toBe(200);
    await phone.settles([b]);
  });

  it('follows the links of an m2m field', async () => {
    const id = await make(COLL, { status: 'linked', tags: [tag] });
    const other = await make(COLL, { status: 'linked' });
    const phone = device({ tags: tag });
    await phone.settles([id]);
    await change(other, { tags: { add: [tag] } });
    await change(id, { tags: { remove: [tag] } });
    await phone.settles([other]);
  });

  it('starts from nothing under another filter', async () => {
    const x = await make(COLL, { status: 'first' });
    const y = await make(COLL, { status: 'second' });
    const phone = device({ status: 'first' });
    await phone.settles([x]);
    phone.filter = { status: 'second' };
    expect((await phone.once()).resync).toEqual({ [`zvd_${COLL}`]: true });
    await phone.settles([y]);
    phone.filter = undefined;
    expect((await phone.once()).resync).toEqual({ [`zvd_${COLL}`]: true });
    expect(phone.rows.size).toBeGreaterThan(2);
  });

  it('pages a large set without naming a row left out, and does not read them again', async () => {
    await asDefaultTenant(
      db,
      sql`INSERT INTO ${sql.table(`zvd_${COLL}`)} (tenant_id, status, amount)
          SELECT ${ROOT}::uuid, CASE WHEN g % 2 = 0 THEN 'bulk' ELSE 'noise' END, g
            FROM generate_series(1, 4200) g`,
    );
    // Pulled while a transaction older than the insert is open, the device is
    // caught up before these rows, and is told of every one that does not match.
    for (let i = 0; i < 100 && (await device({ status: 'bulk' }).page()).changes.length === 0; i++)
      await Bun.sleep(50);
    const phone = device({ status: 'bulk' });
    for (let i = 0; i < 60 && phone.rows.size < 2100; i++) {
      if (!(await phone.once()).hasMore) await Bun.sleep(50);
    }
    expect(phone.rows.size).toBe(2100);
    expect(phone.removals).toBe(0);
    await phone.once();
    // Everything that does not match changes: each is named once.
    await asDefaultTenant(
      db,
      sql`UPDATE ${sql.table(`zvd_${COLL}`)} SET status = 'gone' WHERE status = 'noise'`,
    );
    for (let i = 0; i < 60 && phone.removals < 2100; i++) {
      if (!(await phone.once()).hasMore) await Bun.sleep(50);
    }
    expect(phone.removals).toBe(2100);
    expect(phone.rows.size).toBe(2100);
  }, 30_000);

  it('compares what the device holds under the same filter', async () => {
    const id = await make(COLL, { status: 'held' });
    const groups = [id.slice(0, 2)];
    const ask = async (filter: object) =>
      (await (
        await send('POST', '/api/sync/held', { collection: COLL, groups, filter })
      ).json()) as { ids?: string[]; detail?: string };
    expect((await ask({ status: 'held' })).ids).toEqual([id]);
    expect((await ask({ status: 'nowhere' })).ids).toEqual([]);
    expect((await ask({ nope: 1 })).detail).toContain("Unknown filter field: 'nope'");
  });

  it('refuses a filter it cannot apply, naming the collection', async () => {
    for (const [filter, message] of [
      [{ nope: 1 }, `${COLL}: Unknown filter field: 'nope'`],
      [{ status: { resembles: 'x' } }, `${COLL}: `],
      [{ pin: 'x' }, `${COLL}: Unknown filter field: 'pin'`],
    ] as const) {
      const p = await device(filter).page();
      expect(p.status).toBe(400);
      expect(p.detail).toStartWith(message);
    }
    for (const filters of [[], 'x', { [COLL]: 'open' }, { [COLL]: ['open'] }]) {
      const res = await send('POST', '/api/sync/pull', { collections: [COLL], filters });
      expect(res.status).toBe(400);
    }
  });
});
