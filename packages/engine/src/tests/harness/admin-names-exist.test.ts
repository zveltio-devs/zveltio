/**
 * What an administrator names must exist. A row rule, a column permission or a
 * webhook on `session` or on a misspelt collection was stored, listed as enabled
 * and did nothing; a function could ask for a role nobody can hold; and
 * `enable-rls` answered 500 with Postgres's own sentence. And `/api/tenants/me`
 * names the default unit to who works in it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `named_${String(Date.now()).slice(-7)}`;
const FN = `named_fn_${String(Date.now()).slice(-7)}`;

d('what an administrator names exists', () => {
  let app: Hono;
  let db: Database;
  let god = '';

  const call = async (method: string, path: string, body?: unknown, cookie = god) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const rule = (collection: string) => ({
    collection,
    role: 'member',
    filter_field: 'title',
    filter_value_source: 'static:x',
  });
  const column = (collection_name: string) => ({
    collection_name,
    column_name: 'title',
    role: 'member',
    can_read: false,
  });
  const hook = (collections: string[]) => ({
    name: C,
    url: 'https://example.com/hook',
    events: ['insert'],
    collections,
  });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, { name: C, fields: [{ name: 'title', type: 'text' }] });
    await sql
      .raw(`CREATE FUNCTION public.${FN}() RETURNS int LANGUAGE sql AS 'SELECT 1'`)
      .execute(db);
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zvd_rpc_functions WHERE function_name = ${FN}`.execute(db);
    await sql.raw(`DROP FUNCTION IF EXISTS public.${FN}()`).execute(db);
    await dropTestCollection(db, C);
  });

  for (const name of ['session', 'user', 'account', 'no_such_thing']) {
    it(`refuses a rule, a column permission and a webhook on "${name}"`, async () => {
      for (const [path, body] of [
        ['/api/admin/rls', rule(name)],
        ['/api/admin/column-permissions', column(name)],
        ['/api/webhooks', hook([C, name])],
      ] as const) {
        const r = await call('POST', path, body);
        expect(r.status, path).toBe(400);
        expect(r.body.code).toBe('collection_not_found');
        expect(r.body.detail).toBe(`No collection "${name}".`);
      }
    });
  }

  it('takes a collection that exists and "*", and refuses an edit to one that does not', async () => {
    const made = await call('POST', '/api/admin/rls', rule(C));
    expect(made.status).toBe(201);
    const every = await call('POST', '/api/admin/rls', { ...rule('*'), role: `${C}_nobody` });
    expect(every.status).toBe(201);
    const perm = await call('POST', '/api/admin/column-permissions', column(C));
    expect(perm.status).toBe(201);
    const web = await call('POST', '/api/webhooks', hook([C]));
    expect(web.status).toBe(201);
    const all = await call('POST', '/api/webhooks', hook(['*']));
    expect(all.status).toBe(201);
    for (const [method, path, body] of [
      ['PATCH', `/api/admin/rls/${made.body.policy.id}`, { collection: 'nope' }],
      [
        'PUT',
        `/api/admin/column-permissions/${perm.body.column_permission.id}`,
        { collection_name: 'nope' },
      ],
      ['PATCH', `/api/webhooks/${web.body.webhook.id}`, { collections: ['nope'] }],
    ] as const) {
      expect((await call(method, path, body)).status, path).toBe(400);
    }
    // An edit that names no collection is not held to one.
    expect(
      (await call('PATCH', `/api/webhooks/${web.body.webhook.id}`, { active: false })).status,
    ).toBe(200);
    for (const id of [made.body.policy.id, every.body.policy.id]) {
      expect((await call('DELETE', `/api/admin/rls/${id}`)).status).toBe(200);
    }
    await call('DELETE', `/api/admin/column-permissions/${perm.body.column_permission.id}`);
    // Through the API: a DELETE on the bare pool is a no-op where RLS binds the
    // owner, and a webhook left on "*" answers every later suite's writes.
    for (const { body } of [web, all]) {
      expect((await call('DELETE', `/api/webhooks/${body.webhook.id}`)).status).toBe(200);
    }
  });

  it('an edit keeps the name of a collection dropped since, and takes no other', async () => {
    const gone = `${C}_gone`;
    await DDLManager.createCollection(db, {
      name: gone,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    const made = await call('POST', '/api/webhooks', hook([C, gone]));
    expect(made.status).toBe(201);
    await dropTestCollection(db, gone);
    const path = `/api/webhooks/${made.body.webhook.id}`;
    const same = await call('PATCH', path, { active: false, collections: [C, gone] });
    expect(same.status).toBe(200);
    expect(same.body.webhook.active).toBe(false);
    expect((await call('PATCH', path, { collections: [C, gone, 'nope'] })).status).toBe(400);
    expect((await call('PATCH', path, { collections: [C] })).status).toBe(200);
    // Taken off, it is a name like any other that does not exist.
    expect((await call('PATCH', path, { collections: [C, gone] })).status).toBe(400);
    expect((await call('DELETE', path)).status).toBe(200);
  });

  it('enable-rls answers 404 for a collection that does not exist', async () => {
    const r = await call('POST', `/api/tenants/${DEFAULT_TENANT_ID}/enable-rls/nope`);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('collection_not_found');
    // An engine table is no collection either.
    const engine = await call('POST', `/api/tenants/${DEFAULT_TENANT_ID}/enable-rls/zvd_webhooks`);
    expect(engine.status).toBe(404);
  });

  it('a function asks for a role that exists', async () => {
    const entry = (required_role: string) => ({ function_name: FN, required_role });
    const refused = await call('POST', '/api/rpc', entry('no_such_role'));
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('role_not_found');
    const made = await call('POST', '/api/rpc', entry('member'));
    expect(made.status).toBe(201);
    const at = `/api/rpc/${made.body.function.id}`;
    for (const [role, status] of [
      ['no_such_role', 400],
      ['tenant_viewer', 200],
      ['god', 200],
      ['public', 200],
      ['*', 200],
    ] as const) {
      expect((await call('PATCH', at, { required_role: role })).status, role).toBe(status);
    }
  });

  it('GET /api/tenants/me names the default unit to who works in it', async () => {
    const { cookie, userId } = await createMemberSession(app, db);
    const mine = () => call('GET', '/api/tenants/me', undefined, cookie);
    expect((await mine()).body.tenants).toMatchObject([{ id: DEFAULT_TENANT_ID, role: 'member' }]);
    // Withdrawn from it: every assignment there has ended.
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, valid_from, valid_to)
              VALUES (${DEFAULT_TENANT_ID}, ${userId}, 'member', now() - interval '2 days', now() - interval '1 day')`.execute(
      db,
    );
    expect((await mine()).body.tenants ?? []).toEqual([]);
  });
});
