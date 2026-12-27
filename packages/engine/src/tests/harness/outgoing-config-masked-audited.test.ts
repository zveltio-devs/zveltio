/**
 * What sends a tenant's records out, or runs code for it: webhooks, edge
 * functions, flow steps, RPC registrations.
 *
 * A webhook's custom headers and a function's variables often hold API keys, so
 * the API answers their names and a mask, and a mask sent back keeps the stored
 * value. Each change leaves an audit entry that names who made it, and holds
 * none of those values.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { MASK } from '../../lib/security/index.js';
import {
  asAuditOwner,
  asDefaultTenant,
  createSteppedUpGod,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const KEY = `k3y-${STAMP}`;

d('outgoing configuration is masked and audited', () => {
  let app: Hono;
  let db: Database;
  let god: Awaited<ReturnType<typeof createSteppedUpGod>>;
  let godId = '';
  const made: { webhook?: string; fn?: string; flow?: string } = {};

  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };
  const entries = async (id: string) =>
    (
      await asAuditOwner(db, (trx) =>
        sql<{ event_type: string; user_id: string; metadata: Record<string, unknown> }>`
          SELECT event_type, user_id, metadata FROM zv_audit_log
           WHERE resource_id = ${id} AND event_type <> 'god_action' ORDER BY created_at
        `.execute(trx),
      )
    ).rows;
  const actions = async (id: string) => (await entries(id)).map((e) => e.metadata.action);
  const stored = async (table: string, id: string): Promise<any> =>
    (await asDefaultTenant(db, sql`SELECT * FROM ${sql.table(table)} WHERE id = ${id}`)).rows[0];

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createSteppedUpGod(app, db);
    godId = (await sql<{ id: string }>`SELECT id FROM "user" WHERE role = 'god'`.execute(db))
      .rows[0]!.id;
  });

  afterAll(async () => {
    if (!db) return;
    if (made.webhook) await call('DELETE', `/api/webhooks/${made.webhook}`);
    if (made.fn) await call('DELETE', `/api/edge-functions/${made.fn}`);
    if (made.flow) await call('DELETE', `/api/flows/${made.flow}`);
    await sql`DELETE FROM zvd_rpc_functions WHERE function_name = 'zveltio_user_barred'`.execute(
      db,
    );
  });

  it("a webhook's header values are answered masked, and a mask keeps the stored one", async () => {
    const created = await call('POST', '/api/webhooks', {
      name: `Masked ${STAMP}`,
      url: 'https://example.test/hook',
      events: ['insert'],
      collections: ['*'],
      headers: { 'X-Api-Key': KEY, 'Content-Type': 'application/json' },
    });
    expect(created.status).toBe(201);
    const id = created.body.webhook.id;
    made.webhook = id;
    const shown = { 'X-Api-Key': MASK, 'Content-Type': 'application/json' };
    expect(created.body.webhook.headers).toEqual(shown);
    const one = await call('GET', `/api/webhooks/${id}`);
    expect(one.body.webhook.headers).toEqual(shown);
    expect((await call('GET', '/api/webhooks')).text).not.toContain(KEY);

    const patched = await call('PATCH', `/api/webhooks/${id}`, {
      headers: { ...shown, 'X-Team': 'ops' },
    });
    expect(patched.status).toBe(200);
    expect(patched.text).not.toContain(KEY);
    expect((await stored('zvd_webhooks', id)).headers).toEqual({
      'X-Api-Key': KEY,
      'Content-Type': 'application/json',
      'X-Team': 'ops',
    });

    // Under another name there is nothing to keep: the mask itself would be sent as the key.
    const renamed = await call('PATCH', `/api/webhooks/${id}`, { headers: { 'X-Other': MASK } });
    expect(renamed.status).toBe(400);
    expect(renamed.text).toContain('X-Other');

    // On another server a kept value is entered again, or left out; on the same one it stays.
    const move = (body: Record<string, unknown>) => call('PATCH', `/api/webhooks/${id}`, body);
    const elsewhere = 'https://other.example.test/hook';
    for (const body of [
      { url: elsewhere },
      { url: elsewhere, headers: shown },
      { url: 'http://example.test/hook' },
    ]) {
      const refused = await move(body);
      expect(refused.status).toBe(400);
      expect(refused.text).toContain('X-Api-Key');
    }
    expect((await stored('zvd_webhooks', id)).url).toBe('https://example.test/hook');
    expect((await move({ url: 'https://example.test/moved' })).status).toBe(200);
    expect((await stored('zvd_webhooks', id)).headers['X-Api-Key']).toBe(KEY);
    const open = { 'Content-Type': 'application/json' };
    expect((await move({ url: elsewhere, headers: open })).status).toBe(200);
    expect((await stored('zvd_webhooks', id)).headers).toEqual(open);
    expect((await move({ url: 'https://example.test/hook' })).status).toBe(200);

    await call('POST', `/api/webhooks/${id}/rotate-secret`);
    await call('DELETE', `/api/webhooks/${id}`);
    made.webhook = undefined;
    expect(await actions(id)).toEqual([
      'create',
      ...Array(4).fill('update'),
      'rotate_secret',
      'delete',
    ]);
    const log = await entries(id);
    expect(log.every((e) => e.user_id === godId)).toBe(true);
    expect(JSON.stringify(log)).not.toContain(KEY);
  });

  it("an edge function's variables are answered masked, but for the public flag", async () => {
    const created = await call('POST', '/api/edge-functions', {
      name: `masked-${STAMP}`,
      env_vars: { API_KEY: KEY, ZVELTIO_PUBLIC: 'true' },
    });
    expect(created.status).toBe(201);
    const id = created.body.function.id;
    made.fn = id;
    const shown = { API_KEY: MASK, ZVELTIO_PUBLIC: 'true' };
    expect(created.body.function.env_vars).toEqual(shown);
    const read = await call('GET', `/api/edge-functions/${id}`);
    expect(read.body.function.env_vars).toEqual(shown);

    const patched = await call('PATCH', `/api/edge-functions/${id}`, {
      env_vars: { API_KEY: MASK, REGION: 'eu' },
    });
    expect(patched.status).toBe(200);
    expect(patched.text).not.toContain(KEY);
    expect((await stored('zv_edge_functions', id)).env_vars).toEqual({
      API_KEY: KEY,
      REGION: 'eu',
    });
    const renamed = await call('PATCH', `/api/edge-functions/${id}`, { env_vars: { KEY2: MASK } });
    expect(renamed.status).toBe(400);

    const log = await entries(id);
    expect(log.map((e) => e.event_type)).toEqual([
      'edge_function.created',
      'edge_function.updated',
    ]);
    expect(log.every((e) => e.user_id === godId)).toBe(true);
    expect(JSON.stringify(log)).not.toContain(KEY);
  });

  it('a step written on its own is recorded on its flow', async () => {
    const flow = await call('POST', '/api/flows', {
      name: `Audited ${STAMP}`,
      trigger: { type: 'manual' },
      steps: [],
    });
    expect(flow.status).toBe(201);
    const id = flow.body.flow.id;
    made.flow = id;
    const step = await call('POST', `/api/flows/${id}/steps`, {
      type: 'webhook',
      config: { url: `https://example.test/?key=${KEY}`, method: 'POST' },
    });
    expect(step.status).toBe(201);
    const at = `/api/flows/${id}/steps/${step.body.step.id}`;
    expect((await call('PUT', at, { name: 'Send' })).status).toBe(200);
    expect((await call('DELETE', at)).status).toBe(200);
    expect(await actions(id)).toEqual(['create', 'step_create', 'step_update', 'step_delete']);
    expect(JSON.stringify(await entries(id))).not.toContain(KEY);
  });

  it('a database function made callable, changed and removed is recorded', async () => {
    const entry = await call('POST', '/api/rpc', {
      function_name: 'zveltio_user_barred',
      required_role: 'admin',
    });
    expect(entry.status).toBe(201);
    const id = entry.body.function.id;
    expect((await call('PATCH', `/api/rpc/${id}`, { required_role: 'member' })).status).toBe(200);
    expect((await call('DELETE', `/api/rpc/${id}`)).status).toBe(200);
    const log = await entries(id);
    expect(log.map((e) => [e.metadata.action, e.metadata.required_role])).toEqual([
      ['create', 'admin'],
      ['update', 'member'],
      ['delete', 'member'],
    ]);
    expect(log.every((e) => e.user_id === godId)).toBe(true);
  });
});
