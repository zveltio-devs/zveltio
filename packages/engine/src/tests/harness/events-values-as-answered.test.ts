/**
 * A write tells its webhooks, flows, streams and extension listeners the values
 * `GET /api/data` answers. They carried what the driver read: a number as text,
 * a location as `(lng,lat)`, a vector as `[1,2,3]` in quotes. A saved query did too.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { engineEvents } from '../../lib/runtime/index.js';
import { _sseConnectionsForTests } from '../../routes/realtime.js';
import {
  asDefaultTenant,
  createGodSession,
  createMemberSession,
  drainWebhookJobs,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `evvals_${Date.now()}`;
const VALUES = {
  amount: 1250.5,
  stock: 7,
  // Past what a JSON number holds: the digits, as REST answers them.
  serial: '9007199254740993',
  place: { lat: 44.4268, lng: 26.1025 },
  embedding: [1, 2, 3],
  // The driver reads midnight UTC.
  day: '2026-12-28',
};

d('an event carries the values the API answers', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let webhookId = '';
  const originalFetch = globalThis.fetch;
  const delivered: Record<string, unknown>[] = [];

  const send = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const field = (name: string, type: string, options?: object) => ({
      name,
      type,
      options,
      required: false,
      unique: false,
      indexed: false,
    });
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        field('amount', 'number'),
        field('stock', 'integer'),
        field('serial', 'integer'),
        field('place', 'location'),
        field('embedding', 'vector', { dimensions: 3 }),
        field('day', 'date'),
      ],
    } as never);
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body));
      if (sent.collection === C) delivered.push(sent);
      return new Response('ok');
    }) as unknown as typeof fetch;
    const hook = await send('/api/webhooks', {
      name: C,
      // An address: CI has no name to resolve, and an unresolved one is refused.
      url: 'https://93.184.216.34/hook',
      events: ['insert'],
      collections: [C],
    });
    const body = (await hook.json()) as { id?: string; webhook?: { id: string } };
    webhookId = body.id ?? body.webhook!.id;
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (!db) return;
    await asDefaultTenant(
      db,
      sql`DELETE FROM zvd_webhook_deliveries WHERE webhook_id = ${webhookId}`,
    ).catch(() => {});
    await asDefaultTenant(db, sql`DELETE FROM zvd_webhooks WHERE id = ${webhookId}`).catch(
      () => {},
    );
    await DDLManager.dropCollection(db, C, { force: true }).catch(() => {});
  });

  it('to a webhook and an extension listener', async () => {
    const heard: Record<string, unknown>[] = [];
    const listen = (e: { collection: string; record: Record<string, unknown> }) => {
      if (e.collection === C) heard.push(e.record);
    };
    engineEvents.on('record.created', listen);
    try {
      expect((await send(`/api/data/${C}`, VALUES)).status).toBe(201);
    } finally {
      engineEvents.off('record.created', listen);
    }
    await drainWebhookJobs(db);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject(VALUES);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.data).toMatchObject(VALUES);
  });

  it('to a stream, whose filter compares them as the list does', async () => {
    const received: Record<string, string[]> = {};
    for (const [name, filter] of Object.entries({
      number: { stock: 7 },
      text: { stock: { in: ['7'] } },
      other: { stock: 8 },
      not: { stock: { neq: 7 } },
    })) {
      const member = await createMemberSession(app, db, {
        role: 'member',
        grants: [{ collection: C, actions: ['read', 'list'] }],
      });
      const query = new URLSearchParams({ collection: C, filter: JSON.stringify(filter) });
      const res = await app.request(`/api/realtime/stream?${query}`, {
        headers: { cookie: member.cookie },
      });
      expect(res.status).toBe(200);
      await res.body!.getReader().read();
      const sub = [..._sseConnectionsForTests().get(member.userId)!][0]!;
      received[name] = [];
      sub.stream.writeSSE = (async (msg: { data: string }) => {
        received[name]!.push(msg.data);
      }) as typeof sub.stream.writeSSE;
    }
    expect((await send(`/api/data/${C}`, VALUES)).status).toBe(201);
    for (let i = 0; i < 40 && !(received.number!.length && received.text!.length); i++) {
      await Bun.sleep(25);
    }
    expect(JSON.parse(received.number![0]!).data).toMatchObject(VALUES);
    expect(received.text).toHaveLength(1);
    expect(received.other).toHaveLength(0);
    expect(received.not).toHaveLength(0);
  });

  it('and a saved query answers them', async () => {
    const res = await send('/api/saved-queries/execute', {
      collection: C,
      config: { columns: Object.keys(VALUES), filters: [], sorts: [], limit: 20, page: 1 },
    });
    expect(res.status).toBe(200);
    const { records } = (await res.json()) as { records: Record<string, unknown>[] };
    expect(records[0]).toMatchObject(VALUES);
  });
});
