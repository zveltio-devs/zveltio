/**
 * A write to a virtual collection starts the webhooks of its collection, with
 * the record as the source left it (`announceVirtual`, handlers/single.ts).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, jobQueue } from '../../lib/data/index.js';
import { toJsonb } from '../../lib/jsonb.js';
import { _setBossForTests } from '../../lib/data/ddl-queue.js';
import { DEFAULT_RUN_AS_ROLE, getEnforcer } from '../../lib/tenancy/index.js';
import { engineEvents } from '../../lib/runtime/index.js';
import {
  asDefaultTenant,
  createGodSession,
  drainFlowJobs,
  drainWebhookJobs,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hvevents_${Date.now()}`;
const HOOK = 'https://93.184.215.14/virtual-hook';

type Item = Record<string, unknown>;
type Hook = { event: string; collection: string; data: Item };

d('virtual write events (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let webhookId = '';
  const originalFetch = globalThis.fetch;
  /** The source: `sku` is its id, `name` the collection's `title`. */
  const items = new Map<string, Item>();
  let readable = true;
  let hooks: Hook[] = [];
  const records: { event: string; record: Item }[] = [];
  const offs: (() => void)[] = [];

  const json = (body: unknown, status = 200) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await db
      .insertInto('zvd_collections')
      .values({
        name: COLLECTION,
        display_name: COLLECTION,
        icon: 'Table',
        route_group: 'private',
        is_permissioned: true,
        is_managed: true,
        is_system: false,
        schema_locked: false,
        sort: 99,
        singular_name: COLLECTION,
        source_type: 'virtual',
        virtual_config: toJsonb({
          source_url: 'https://93.184.215.14/items',
          auth_type: 'none',
          field_mapping: { title: 'name' },
          list_path: '$.items',
          id_field: 'sku',
        }),
        fields: toJsonb([
          { name: 'title', type: 'text', required: false, unique: false, indexed: false },
          { name: 'stock', type: 'integer', required: false, unique: false, indexed: false },
        ]),
      })
      .execute();
    DDLManager.invalidateCache(COLLECTION);
    // A webhook delivers what its role may read.
    await (await getEnforcer()).addPolicy(DEFAULT_RUN_AS_ROLE, '*', COLLECTION, 'read');

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Item) : {};
      if (url === HOOK || 'event' in body) {
        hooks.push(body as unknown as Hook);
        return json({});
      }
      const id = url.split('/items/')[1];
      if (method === 'POST') {
        // The source's own keys: one that is an engine column, one undeclared.
        const item = { ...body, sku: 'A 1', tenant_id: crypto.randomUUID(), cost: 3 };
        items.set('A%201', item);
        return json(item, 201);
      }
      const item = items.get(id!);
      if (method === 'DELETE') {
        items.delete(id!);
        return json(null, 204);
      }
      if (!item) return json({}, 404);
      if (method === 'PATCH') {
        Object.assign(item, body);
        return json(item);
      }
      return readable ? json(item) : json({}, 405);
    }) as unknown as typeof fetch;

    const wh = await app.request('/api/webhooks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        name: `Virtual ${Date.now()}`,
        url: HOOK,
        events: ['insert', 'update', 'delete'],
        collections: [COLLECTION],
      }),
    });
    const made = (await wh.json()) as { id?: string; webhook?: { id: string } };
    webhookId = made.id ?? made.webhook!.id;

    for (const event of ['record.created', 'record.updated', 'record.deleted'] as const) {
      const listen = (p: { collection: string }) => {
        const { record } = p as { record?: Item };
        if (p.collection === COLLECTION) records.push({ event, record: record! });
      };
      engineEvents.on(event, listen);
      offs.push(() => engineEvents.off(event, listen));
    }
  });

  beforeEach(() => {
    items.clear();
    readable = true;
    hooks = [];
    records.length = 0;
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    for (const off of offs) off();
    if (!db) return;
    await (await getEnforcer()).removePolicy(DEFAULT_RUN_AS_ROLE, '*', COLLECTION, 'read');
    await asDefaultTenant(
      db,
      sql`DELETE FROM zvd_webhook_deliveries WHERE webhook_id = ${webhookId}`,
    ).catch(() => {});
    await asDefaultTenant(db, sql`DELETE FROM zvd_webhooks WHERE id = ${webhookId}`).catch(
      () => {},
    );
    await db.deleteFrom('zvd_collections').where('name', '=', COLLECTION).execute();
    DDLManager.invalidateCache(COLLECTION);
  });

  const write = (method: string, path = '', body?: Item) =>
    app.request(`/api/data/${COLLECTION}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  it('sends the record of a create, a change and a delete, declared fields only', async () => {
    expect((await write('POST', '', { title: 'Lamp', stock: 2 })).status).toBe(201);
    await drainWebhookJobs(db);
    expect((await write('PATCH', '/A%201', { stock: 1 })).status).toBe(200);
    await drainWebhookJobs(db);
    expect((await write('DELETE', '/A%201')).status).toBe(200);
    await drainWebhookJobs(db);

    expect(hooks.map(({ event, collection, data }) => ({ event, collection, data }))).toEqual([
      { event: 'insert', collection: COLLECTION, data: { id: 'A 1', title: 'Lamp', stock: 2 } },
      { event: 'update', collection: COLLECTION, data: { id: 'A 1', title: 'Lamp', stock: 1 } },
      { event: 'delete', collection: COLLECTION, data: { id: 'A 1', title: 'Lamp', stock: 1 } },
    ]);
    expect(records.map((r) => r.event)).toEqual([
      'record.created',
      'record.updated',
      'record.deleted',
    ]);
  });

  it('runs the flow of a new record, with the record as the source left it', async () => {
    const { flowId } = await asDefaultTenant(db, (trx) =>
      trx
        .insertInto('zv_flows')
        .values({
          name: `virtual-flow-${COLLECTION}`,
          trigger_type: 'on_create',
          trigger_config: toJsonb({ collection: COLLECTION }),
          is_active: true,
        } as never)
        .returning('id as flowId')
        .executeTakeFirstOrThrow(),
    );
    try {
      expect((await write('POST', '', { title: 'Lamp', stock: 2 })).status).toBe(201);
      await drainFlowJobs(db);
      await drainWebhookJobs(db);
      const runs = await asDefaultTenant(
        db,
        sql<{ status: string; trigger_data: unknown }>`
          SELECT status, trigger_data FROM zv_flow_runs WHERE flow_id = ${flowId}`,
      );
      expect(runs.rows.map((r) => r.status)).toEqual(['success']);
      expect(runs.rows[0]!.trigger_data).toMatchObject({
        record: { id: 'A 1', title: 'Lamp', stock: 2 },
      });
    } finally {
      await asDefaultTenant(db, async (trx) => {
        await sql`DELETE FROM zv_flow_runs WHERE flow_id = ${flowId}`.execute(trx);
        await sql`DELETE FROM zv_flows WHERE id = ${flowId}`.execute(trx);
      });
    }
  });

  it('a source that cannot serve the record still deletes it, and the event names it', async () => {
    items.set('9', { sku: '9', name: 'Desk' });
    readable = false;
    expect((await write('DELETE', '/9')).status).toBe(200);
    expect(records).toEqual([{ event: 'record.deleted', record: { id: '9' } }]);
    await drainWebhookJobs(db);
    expect(hooks.map((h) => h.data)).toEqual([{ id: '9' }]);
  });

  it('a record the source does not have, and a write it refuses, send nothing', async () => {
    expect((await write('DELETE', '/none')).status).toBe(200);
    expect((await write('PATCH', '/none', { stock: 1 })).status).toBe(502);
    expect((await write('POST', '', { stock: 'many' })).status).toBe(422);
    await drainWebhookJobs(db);
    expect(hooks).toEqual([]);
    expect(records).toEqual([]);
  });

  it('an event that cannot be queued does not deny a write the source has made', async () => {
    const real = jobQueue();
    _setBossForTests(null);
    try {
      expect((await write('POST', '', { title: 'Shelf' })).status).toBe(201);
    } finally {
      _setBossForTests(real);
    }
    expect(items.size).toBe(1);
    await drainWebhookJobs(db);
    expect(hooks).toEqual([]);
  });

  it('keeps a revision of each write, which an administrator reads and goes back to', async () => {
    type Rev = { id: string; action: string; record_id: string; data: Item; delta: Item | null };
    const history = async () => {
      const res = await app.request(
        `/api/revisions?collection=${COLLECTION}&record_id=${encodeURIComponent('A 1')}`,
        { headers: { cookie } },
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { revisions: Rev[] }).revisions;
    };
    await asDefaultTenant(db, sql`DELETE FROM zv_revisions WHERE collection = ${COLLECTION}`);
    expect((await write('POST', '', { title: 'Chair', stock: 4 })).status).toBe(201);
    expect((await write('PATCH', '/A%201', { stock: 3 })).status).toBe(200);
    const two = await history();
    expect(two.map(({ action, data, delta }) => ({ action, data, delta }))).toEqual([
      { action: 'update', data: { id: 'A 1', title: 'Chair', stock: 3 }, delta: { stock: 3 } },
      { action: 'create', data: { id: 'A 1', title: 'Chair', stock: 4 }, delta: null },
    ]);

    const back = await app.request(`/api/revisions/${two[1]!.id}/revert`, {
      method: 'POST',
      headers: { cookie },
    });
    expect(back.status).toBe(200);
    expect(items.get('A%201')).toMatchObject({ name: 'Chair', stock: 4 });
    expect((await write('DELETE', '/A%201')).status).toBe(200);
    expect((await history()).map((r) => r.action)).toEqual([
      'delete',
      'update',
      'update',
      'create',
    ]);
    // A list over every collection reads it too.
    expect((await app.request('/api/revisions', { headers: { cookie } })).status).toBe(200);
  });
});
