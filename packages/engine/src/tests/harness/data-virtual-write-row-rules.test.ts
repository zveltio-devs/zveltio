/**
 * What a write to a virtual collection leaves behind is held to the caller's row
 * rules, as PostgreSQL's WITH CHECK holds a table's row. A create was sent to the
 * source with no rule asked, and an update was judged on the record as it was, so
 * a caller could write records in someone else's name and hand their own away.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, dataApiWriteDetached } from '../../lib/data/index.js';
import { toJsonb } from '../../lib/jsonb.js';
import { DEFAULT_TENANT_ID } from '../../lib/route-db.js';
import { invalidateRlsCache } from '../../lib/tenancy/rls.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';
import {
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const OWNED = `hvwrr_owned_${Date.now()}`;
const LEVELS = `hvwrr_level_${Date.now()}`;
const ID = '00000000-0000-4000-8000-000000000001';
// An address, not a name: where a name resolves, `safeFetch` dials what it resolved to.
const BASE = 'https://93.184.216.34/api';

d('virtual collection writes meet the row rules (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let me = { cookie: '', userId: '', email: '' };
  let blind = { cookie: '', userId: '', email: '' };
  const originalFetch = globalThis.fetch;
  /** The one record the source holds, under the source's own field names. */
  let stored: Record<string, unknown> = {};
  /** What a write answers instead of the stored record, when the source decides differently. */
  let answers: Record<string, unknown> | null = null;
  let writes: Array<{ method: string; body: unknown }> = [];

  const send = (method: string, cookie: string, body: unknown, collection = OWNED) =>
    app.request(`/api/data/${collection}${method === 'POST' ? '' : `/${ID}`}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const refused = async (res: Response) => {
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(JSON.parse(text).code).toBe('row_level_security_violation');
    // The refusal names no field: the caller may not be allowed to know of it.
    expect(text).not.toContain('owner');
    expect(writes).toEqual([]);
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const field = (name: string, type = 'text') => ({
      name,
      type,
      required: false,
      unique: false,
      indexed: false,
    });
    for (const [name, fields, rule] of [
      [OWNED, [field('title'), field('owner')], ['owner', 'eq', 'user_id']],
      [LEVELS, [field('title'), field('level', 'number')], ['level', 'neq', 'static:5']],
    ] as const) {
      await db
        .insertInto('zvd_collections')
        .values({
          name,
          display_name: name,
          singular_name: name,
          source_type: 'virtual',
          virtual_config: toJsonb({
            source_url: BASE,
            auth_type: 'none',
            field_mapping: name === OWNED ? { owner: 'usr' } : {},
            list_path: '$.items',
            id_field: 'id',
          }),
          fields: toJsonb(fields),
        })
        .execute();
      DDLManager.invalidateCache(name);
      await sql`
        INSERT INTO zvd_rls_policies (collection, role, filter_field, filter_op, filter_value_source, is_enabled)
        VALUES (${name}, '*', ${rule[0]}, ${rule[1]}, ${rule[2]}, true)`.execute(db);
      await invalidateRlsCache(name);
    }
    const every = ['create', 'read', 'update', 'delete'];
    me = await createMemberSession(app, db, {
      grants: [OWNED, LEVELS].map((collection) => ({ collection, actions: every })),
    });
    blind = await createMemberSession(app, db, {
      grants: [{ collection: OWNED, actions: ['create', 'update'] }],
    });
  });

  beforeEach(() => {
    stored = { id: ID, title: 'mine', usr: me.userId, level: 1 };
    answers = null;
    writes = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        writes.push({ method, body });
        stored = { ...(method === 'POST' ? { id: ID } : stored), ...body };
      }
      return Response.json(method === 'GET' ? stored : (answers ?? stored));
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    for (const name of [OWNED, LEVELS]) {
      await sql`DELETE FROM zvd_rls_policies WHERE collection = ${name}`.execute(db);
      await db.deleteFrom('zvd_collections').where('name', '=', name).execute();
      DDLManager.invalidateCache(name);
      await invalidateRlsCache(name);
    }
  });

  it("a create in another user's name is refused before the source is asked", async () => {
    await refused(await send('POST', me.cookie, { title: 'x', owner: 'someone-else' }));
  });

  it('a create is refused when the rule cannot be judged on what was sent', async () => {
    // Left out, empty, and a list whose text is the caller's id.
    for (const owner of [undefined, null, '', [me.userId], { id: me.userId }]) {
      await refused(await send('POST', me.cookie, { title: 'x', owner }));
    }
  });

  it("a create in the caller's own name reaches the source", async () => {
    const res = await send('POST', me.cookie, { title: 'x', owner: me.userId });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: ID, title: 'x', owner: me.userId });
    expect(writes).toEqual([{ method: 'POST', body: { title: 'x', usr: me.userId } }]);
  });

  for (const method of ['PUT', 'PATCH']) {
    it(`a ${method} may not give the record away`, async () => {
      for (const owner of ['someone-else', null, [me.userId]]) {
        await refused(await send(method, me.cookie, { title: 'x', owner }));
      }
    });

    it(`a ${method} that keeps the record in the rule reaches the source`, async () => {
      expect((await send(method, me.cookie, { title: 'renamed' })).status).toBe(200);
      expect((await send(method, me.cookie, { title: 'x', owner: me.userId })).status).toBe(200);
      expect(writes.map((w) => w.body)).toEqual([
        { title: 'renamed' },
        { title: 'x', usr: me.userId },
      ]);
    });
  }

  it("a field is not written by the source's name for it", async () => {
    for (const method of ['POST', 'PUT', 'PATCH']) {
      const res = await send(method, me.cookie, { owner: me.userId, usr: 'someone-else' });
      expect(res.status).toBe(422);
      expect(await res.text()).toContain('unknown_field');
    }
    expect(writes).toEqual([]);
  });

  it('a system column of the body is left out, as on a table', async () => {
    const res = await send('PATCH', me.cookie, { title: 'x', id: 'other', created_by: 'other' });
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ method: 'PATCH', body: { title: 'x' } }]);
  });

  it('data:view_all reads every record and writes under the rules', async () => {
    const read = await app.request(`/api/data/${OWNED}/${ID}`, { headers: { cookie: god } });
    expect(read.status).toBe(200);
    await refused(await send('POST', god, { title: 'x', owner: me.userId }));
    await refused(await send('PATCH', god, { title: 'x' }));
  });

  it('a negative rule is not passed by another spelling of its value', async () => {
    for (const level of [5, '5', '5.0', ' 5', true, [6]]) {
      await refused(await send('POST', me.cookie, { title: 'x', level }, LEVELS));
      await refused(await send('PATCH', me.cookie, { level }, LEVELS));
    }
    expect((await send('POST', me.cookie, { title: 'x', level: 6 }, LEVELS)).status).toBe(201);
    expect((await send('PATCH', me.cookie, { title: 'y' }, LEVELS)).status).toBe(200);
  });

  it('a caller who may write and not read is answered with the id alone', async () => {
    const made = await send('POST', blind.cookie, { title: 'x', owner: blind.userId });
    expect(made.status).toBe(201);
    expect(await made.json()).toEqual({ id: ID });
    const changed = await send('PATCH', blind.cookie, { title: 'y' });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ success: true, id: ID });
  });

  it('a record the source stored outside the rule is not read back through the answer', async () => {
    answers = { id: ID, title: 'x', usr: 'someone-else' };
    const made = await send('POST', me.cookie, { title: 'x', owner: me.userId });
    expect(made.status).toBe(201);
    expect(await made.json()).toEqual({ id: ID });
    const changed = await send('PATCH', me.cookie, { title: 'y' });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toEqual({ success: true, id: ID });
  });

  it("an extension's write, host.collections, takes the same path", async () => {
    const as = { id: me.userId, email: me.email } as never;
    const write = (op: 'create' | 'update', owner: string) =>
      withTenantIsolation(DEFAULT_TENANT_ID, (trx) =>
        dataApiWriteDetached(op, db, {
          collection: OWNED,
          id: op === 'create' ? '' : ID,
          body: async () => ({ title: 'x', owner }),
          user: as,
          authType: 'session',
          trx,
          tenantId: null,
        }),
      );
    await refused(await write('create', 'someone-else'));
    await refused(await write('update', 'someone-else'));
  });

  it('no other write or read door reaches the source or answers for it', async () => {
    const config = { filters: [], columns: [], sorts: [], limit: 10, page: 1 };
    const push = { collection: OWNED, recordId: ID, payload: { title: 'x', owner: 'other' } };
    let asked = 0;
    const source = globalThis.fetch;
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      asked++;
      return source(...args);
    }) as typeof fetch;
    for (const [method, path, body] of [
      ['POST', `/api/data/${OWNED}/bulk`, { records: [{ title: 'x', owner: 'other' }] }],
      ['PATCH', `/api/data/${OWNED}/bulk`, { records: [{ id: ID, owner: 'other' }] }],
      ['DELETE', `/api/data/${OWNED}/bulk`, { ids: [ID] }],
      ['POST', '/api/sync/push', { operations: [{ ...push, operation: 'create' }] }],
      ['POST', '/api/sync/push', { operations: [{ ...push, operation: 'update' }] }],
      ['POST', '/api/saved-queries/execute', { collection: OWNED, config }],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie: me.cookie },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      expect(res.status >= 400 || text.includes('"status":"error"')).toBe(true);
    }
    expect(asked).toBe(0);
  });
});
