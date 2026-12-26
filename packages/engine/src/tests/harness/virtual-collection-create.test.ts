/**
 * A virtual collection from the API alone: created, read, changed, deleted.
 * `POST /api/collections` refused one, since nothing could store it.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, isEncryptedValue } from '../../lib/data/index.js';
import { listKnownResources, materializeDefaultGrants } from '../../lib/tenancy/index.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const NAME = `hvnew_${Date.now()}`;
const FIELDS = [{ name: 'title', type: 'text' }];
const SOURCE = {
  source_url: 'https://93.184.216.34/api',
  auth_type: 'bearer',
  auth_value: 'source-token',
  list_path: '$.items',
  id_field: 'sku',
  field_mapping: { title: 'name' },
};

d('creating a virtual collection (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  const originalFetch = globalThis.fetch;
  let asked: Array<{ url: string; auth: string | null }> = [];

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    ({ cookie: member } = await createMemberSession(app, db));
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  afterAll(async () => {
    await db?.deleteFrom('zvd_collections').where('name', '=', NAME).execute();
    DDLManager.invalidateCache(NAME);
  });

  const call = (method: string, path: string, body?: unknown, cookie = god) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = (over: Record<string, unknown> = {}, source: Record<string, unknown> = {}) =>
    call('POST', '/api/collections', {
      name: NAME,
      fields: FIELDS,
      source_type: 'virtual',
      virtual_config: { ...SOURCE, ...source },
      ...over,
    });
  const answer = (body: unknown) => {
    asked = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      asked.push({
        url: String(input instanceof Request ? input.url : input),
        auth: new Headers(init?.headers).get('authorization'),
      });
      return Response.json(body);
    }) as unknown as typeof fetch;
  };
  const row = () =>
    db
      .selectFrom('zvd_collections')
      .select(['source_type', 'virtual_config', 'fields'])
      .where('name', '=', NAME)
      .executeTakeFirst();

  it('what it could not serve is refused, and leaves nothing behind', async () => {
    const field = (f: Record<string, unknown>) => ({ fields: [{ name: 'title', ...f }] });
    const refused = await Promise.all([
      create({ virtual_config: undefined }),
      create({}, { source_url: 'file:///etc/passwd' }),
      create({}, { auth_value: undefined }),
      create({}, { auth_type: 'none' }),
      create({}, { nonsense: 1 }),
      create({}, { get_endpoint: '/items' }),
      create({}, { field_mapping: { other: 'x' } }),
      create(field({ type: 'm2o', options: { related_collection: 'users' } })),
      create(field({ type: 'password' })),
      create(field({ type: 'text', encrypted: true })),
      create({ readReach: 'tree' }),
    ]);
    expect(refused.map((r) => r.status)).toEqual(refused.map(() => 400));
    expect(await row()).toBeUndefined();
  });

  it('is created at once, without a table, its credential sealed', async () => {
    const res = await create();
    const text = await res.text();
    expect(res.status).toBe(201);
    expect(text).not.toContain('source-token');
    const stored = await row();
    expect(stored?.source_type).toBe('virtual');
    expect(isEncryptedValue((stored!.virtual_config as { auth_value: string }).auth_value)).toBe(
      true,
    );
    expect(await DDLManager.tableExists(db, NAME)).toBe(false);
    expect((await create()).status).toBe(409);
  });

  it('serves its records to an administrator, and to nobody else unasked', async () => {
    answer({ items: [{ sku: 7, name: 'Lamp' }], total: 1 });
    const res = await call('GET', `/api/data/${NAME}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { records: unknown[] }).records).toEqual([
      { sku: 7, id: '7', title: 'Lamp' },
    ]);
    expect(asked[0]!.auth).toBe('Bearer source-token');
    asked = [];
    expect((await call('GET', `/api/data/${NAME}`, undefined, member)).status).toBe(403);
    expect(asked).toEqual([]);
  });

  it('a restart gives access to nobody, and keeps what an administrator gave', async () => {
    const grants = async () =>
      (
        await sql<{ v0: string; v3: string }>`
          SELECT v0, v3 FROM zvd_permissions WHERE v2 = ${NAME}`.execute(db)
      ).rows;
    // The collection half of the boot reconcile.
    const boot = async () => materializeDefaultGrants(db, await listKnownResources(db));
    await boot();
    expect(await grants()).toEqual([]);

    const given = { subject: 'tenant_member', resource: NAME, action: 'read' };
    expect((await call('POST', '/api/permissions/policies', given)).status).toBeLessThan(300);
    await boot();
    expect(await grants()).toEqual([{ v0: 'tenant_member', v3: 'read' }]);
  });

  it('a change keeps the credential for the same server, never for another', async () => {
    const { auth_value: _, ...rest } = SOURCE;
    const put = (config: unknown, fields?: unknown) =>
      call('PUT', `/api/collections/${NAME}/virtual`, { virtual_config: config, fields });
    const moved = await put({ ...rest, source_url: 'https://evil.example/api' });
    expect(moved.status).toBe(400);
    expect(await moved.text()).toContain('auth_value');

    const fields = [...FIELDS, { name: 'price', type: 'number' }];
    const ok = await put({ ...rest, list_endpoint: '/products' }, fields);
    expect(ok.status).toBe(200);
    expect(await ok.text()).not.toContain('source-token');
    answer({ items: [{ sku: 7, name: 'Lamp', price: 3 }] });
    const list = await call('GET', `/api/data/${NAME}?filter={"price":3}`);
    expect(list.status).toBe(200);
    expect(asked[0]!.auth).toBe('Bearer source-token');
    expect(asked[0]!.url).toStartWith('https://93.184.216.34/api/products?');
    expect((await put({ ...rest, auth_type: 'none' })).status).toBe(200);
    expect((await row())?.virtual_config).not.toHaveProperty('auth_value');
    expect((await call('PUT', `/api/collections/${NAME}/virtual`, {}, member)).status).toBe(403);
  });

  it('its fields are not altered as columns', async () => {
    const path = `/api/collections/${NAME}/fields`;
    expect((await call('POST', path, { name: 'extra', type: 'text' })).status).toBe(409);
    expect((await call('PATCH', `${path}/title`, { new_name: 'label' })).status).toBe(409);
    expect((await call('DELETE', `${path}/title`)).status).toBe(409);
    // A label is metadata, and needs no table.
    const label = await call('PATCH', `${path}/title`, {
      translations: { ro: { label: 'Titlu' } },
    });
    expect(await label.json()).toEqual({ success: true });
  });

  it('the screens and jobs that walk every collection pass over it', async () => {
    for (const path of [
      '/api/collections',
      `/api/collections/${NAME}`,
      '/api/data',
      '/api/admin/collections',
      '/api/admin/schema/export',
      '/api/relations',
    ]) {
      expect(`${path} ${(await call('GET', path)).status}`).toBe(`${path} 200`);
    }
    // At boot: it threw on the missing table, and no later collection was looked at.
    expect(await DDLManager.reconcileSearchTriggers(db)).toBeGreaterThanOrEqual(0);
    const patch = await call('PATCH', `/api/collections/${NAME}`, { displayName: 'Shop' });
    expect(patch.status).toBe(200);
  });

  it('is deleted like any other', async () => {
    expect((await call('DELETE', `/api/collections/${NAME}`)).status).toBe(200);
    expect(await row()).toBeUndefined();
    const grants = await sql`SELECT 1 FROM zvd_permissions WHERE v2 = ${NAME}`.execute(db);
    expect(grants.rows).toEqual([]);
  });
});
