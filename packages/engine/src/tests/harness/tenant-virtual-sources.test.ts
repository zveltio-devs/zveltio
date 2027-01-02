/**
 * A source per tenant for a virtual collection (ADR 0088): each tenant's
 * administrator says where its records are, a tenant that has not is refused,
 * and nothing of one tenant's source answers another.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, encryptField } from '../../lib/data/index.js';
import { getVirtualConfig } from '../../lib/data/write-pipeline.js';
import { grantTenantMembership } from '../../lib/identity.js';
import { toJsonb } from '../../lib/jsonb.js';
import { rotateKeys } from '../../lib/rotate-keys.js';
import { fieldKeyId, generateApiKey, hashApiKey } from '../../lib/security/index.js';
import { getEnforcer, withTenantIsolation } from '../../lib/tenancy/index.js';
import { virtualAuthAad, virtualList } from '../../lib/virtual-collection-adapter.js';
import {
  asEveryTenant,
  createGodSession,
  createKeyCreator,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = Date.now().toString(36);
const NAME = `htvs_${SFX}`;
const SHARED = `htvs_shared_${SFX}`;
const URLS = '/api/tenants/current/virtual-sources';
// Addresses, not names: where a name resolves, `safeFetch` dials what it resolved to.
const A_URL = 'https://93.184.216.34/path-secret';
const B_URL = 'https://93.184.216.35/erp';
const P_URL = 'https://93.184.216.36/hq';

type Unit = { id: string; slug: string; admin: string; adminId: string };

d('a virtual source per tenant (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  const unit = (tag: string): Unit => ({
    id: crypto.randomUUID(),
    slug: `htvs-${tag}-${SFX}`,
    admin: '',
    adminId: '',
  });
  const [P, A, B, N] = [unit('p'), unit('a'), unit('b'), unit('n')];
  const units = [P, A, B, N];
  let member = '';
  let key = '';

  const originalFetch = globalThis.fetch;
  let asked: Array<{ host: string; method: string; auth: string | null }> = [];
  let answer: ((host: string) => Response) | null = null;
  /** Every source answers one record that says which source it is. */
  const serve = () => {
    asked = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const { host } = new URL(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? 'GET';
      asked.push({ host, method, auth: new Headers(init?.headers).get('authorization') });
      // Let another tenant's request in between.
      await Bun.sleep(Math.random() * 5);
      if (answer) return answer(host);
      const item = { id: '1', title: `of ${host}` };
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json(
        new URL(String(input)).pathname.endsWith('/1') || method === 'POST'
          ? item
          : { data: [item], total: 1 },
      );
    }) as unknown as typeof fetch;
  };

  const call = (
    method: string,
    path: string,
    who: { cookie?: string; slug?: string; key?: string },
    body?: unknown,
  ) =>
    app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who.cookie ? { cookie: who.cookie } : {}),
        ...(who.slug ? { 'x-tenant-slug': who.slug } : {}),
        ...(who.key ? { 'x-api-key': who.key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const as = (u: Unit) => ({ cookie: u.admin, slug: u.slug });
  const save = (u: Unit, body: unknown, name = NAME) => call('PUT', `${URLS}/${name}`, as(u), body);
  const code = async (res: Response) => ((await res.json()) as { code: string }).code;
  const titles = async (res: Response) => {
    const body = (await res.json()) as { records?: { title: string }[] };
    return body.records?.map((r) => r.title);
  };
  const sources = () =>
    asEveryTenant(db, (trx) =>
      sql<{ tenant_id: string; auth_value: string }>`
        SELECT tenant_id::text, auth_value FROM zv_virtual_sources
         WHERE collection = ${NAME}`.execute(trx),
    ).then((r) => r.rows);
  const mode = (source: 'shared' | 'tenant', extra: Record<string, unknown> = {}) =>
    call(
      'PUT',
      `/api/collections/${NAME}/virtual`,
      { cookie: god },
      { virtual_config: { source, ...extra } },
    );

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const u of units) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${u.id}::uuid, ${u.slug}, ${u.slug}, 'active',
                        ${u === A ? P.id : null}::uuid)`.execute(db);
      const s = await createMemberSession(app, db, { configWindow: true });
      u.admin = s.cookie;
      u.adminId = s.userId;
      // The parent's administrator reads its units too (ADR 0075).
      await grantTenantMembership(db, u, s.userId, 'admin', {
        reopen: true,
        ...(u === P
          ? { reach: { read_scope: 'subtree', scope_list: null, write_scope: 'self' } }
          : {}),
      });
    }
    const m = await createMemberSession(app, db, { configWindow: true });
    member = m.cookie;
    await grantTenantMembership(db, A, m.userId, 'member', { reopen: true });
    key = generateApiKey();
    await sql`INSERT INTO zv_api_keys
        (name, key_hash, key_prefix, scopes, rate_limit, is_active, tenant_id, created_by)
      VALUES ('htvs', ${await hashApiKey(key)}, 'zvk_', ${JSON.stringify([
        { collection: NAME, actions: ['read'] },
      ])}::jsonb, 1000, true, ${A.id}::uuid, ${await createKeyCreator(db, [A.id])})`.execute(db);
    await db
      .insertInto('zvd_collections')
      .values({
        name: SHARED,
        display_name: SHARED,
        singular_name: SHARED,
        source_type: 'virtual',
        virtual_config: toJsonb({ source_url: B_URL, auth_type: 'none', field_mapping: {} }),
        fields: toJsonb([{ name: 'title', type: 'text' }]),
      })
      .execute();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    answer = null;
  });

  afterAll(async () => {
    if (!db) return;
    await db.deleteFrom('zvd_collections').where('name', 'in', [NAME, SHARED]).execute();
    await sql`DELETE FROM zv_api_keys WHERE name = 'htvs'`.execute(db);
    for (const u of [A, P, B, N]) {
      await sql`DELETE FROM zv_tenants WHERE id = ${u.id}::uuid`.execute(db);
    }
    DDLManager.invalidateCache();
  });

  it('the instance administrator creates it, with no address and no credential', async () => {
    const create = (virtual_config: unknown, who: { cookie: string; slug?: string }) =>
      call('POST', '/api/collections', who, {
        name: NAME,
        source_type: 'virtual',
        fields: [{ name: 'title', type: 'text' }],
        virtual_config,
      });
    for (const given of [
      { source_url: A_URL },
      { auth_type: 'none' },
      { auth_value: 'x' },
      { source: 'parent' },
    ]) {
      expect((await create({ source: 'tenant', ...given }, { cookie: god })).status).toBe(400);
    }
    expect((await create({ source: 'tenant' }, as(A))).status).toBe(403);
    expect((await create({ source: 'tenant' }, { cookie: god })).status).toBe(201);
    const got = await call('GET', `/api/collections/${NAME}`, { cookie: god });
    const { collection } = (await got.json()) as { collection: { virtual_config: object } };
    expect(collection.virtual_config).toMatchObject({ source: 'tenant' });
    expect(collection.virtual_config).not.toHaveProperty('source_url');
    // A rule names a collection that exists.
    const e = await getEnforcer();
    await e.addPolicy('public', A.id, NAME, 'read');
    await e.addPolicy('public', N.id, NAME, 'read');
  });

  it('a tenant with no source is refused on every read and write', async () => {
    serve();
    const asks = [
      ['GET', ''],
      ['GET', '/1'],
      ['POST', '', { title: 'x' }],
      ['PATCH', '/1', { title: 'x' }],
      ['PUT', '/1', { title: 'x' }],
      ['DELETE', '/1'],
    ] as const;
    // A tenant's administrator, a visitor, and god in the default tenant.
    for (const who of [as(N), { cookie: god }]) {
      for (const [method, path, body] of asks) {
        const res = await call(method, `/api/data/${NAME}${path}`, who, body);
        expect(`${method}${path} ${res.status} ${await code(res)}`).toBe(
          `${method}${path} 409 virtual_source_missing`,
        );
      }
    }
    const visitor = await call('GET', `/api/data/${NAME}`, { slug: N.slug });
    expect(await code(visitor)).toBe('virtual_source_missing');
    const aggregate = await call('GET', `/api/data/${NAME}/aggregate?fn=count`, as(N));
    expect(aggregate.status).toBe(400);
    expect(asked).toEqual([]);
    const mine = (await (await call('GET', URLS, as(N))).json()) as {
      collections: { name: string; has_source: boolean }[];
    };
    expect(mine.collections.filter((c) => c.name.endsWith(SFX))).toEqual([
      { name: NAME, display_name: expect.anything(), has_source: false } as never,
    ]);
    const one = await call('GET', `${URLS}/${NAME}`, as(N));
    expect(await one.json()).toEqual({ source: null });
  });

  it('its administrator gives it one, sealed to the tenant and never read back', async () => {
    for (const [u, source_url, auth_value] of [
      [A, A_URL, 'token-of-a'],
      [B, B_URL, 'token-of-b'],
    ] as const) {
      const res = await save(u, { source_url, auth_type: 'bearer', auth_value });
      const text =
        (await res.text()) + (await (await call('GET', `${URLS}/${NAME}`, as(u))).text());
      expect(`${res.status} ${text}`).toStartWith('200 ');
      expect(text).toContain(source_url);
      expect(text).not.toContain('token-of');
      expect(text).not.toContain('enc:v2');
    }
    for (const row of await sources()) expect(row.auth_value).toStartWith('enc:v2:');
    const trail = await asEveryTenant(db, (trx) =>
      sql<{ m: string }>`SELECT metadata::text AS m FROM zv_audit_log
        WHERE resource_type = 'virtual_source' AND resource_id = ${NAME}
          AND tenant_id = ${A.id}::uuid`.execute(trx),
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0]!.m).toContain('https://93.184.216.34"');
    expect(trail.rows[0]!.m).not.toMatch(/path-secret|token-of/);
    for (const source_url of [
      'https://u:pw@93.184.216.34/',
      'https://93.184.216.34/?token=x',
      'https://93.184.216.34/#x',
      'file:///etc/passwd',
    ]) {
      expect((await save(A, { source_url })).status).toBe(400);
    }
  });

  it('its administrator tests one before saving it, with the stored credential or a new one', async () => {
    const before = await sources();
    const test = (u: Unit, body: unknown, name = NAME) =>
      call('POST', `${URLS}/${name}/test`, as(u), body);
    serve();
    const fresh = await test(N, {
      source_url: 'https://93.184.216.40/x',
      auth_type: 'bearer',
      auth_value: 'token-of-n',
    });
    expect(await fresh.json()).toEqual({ ok: true, total: 1 });
    // Left out, the credential is the stored one, and only for the server it was given for.
    const kept = await test(A, { source_url: `${A_URL}/other`, auth_type: 'bearer' });
    expect(await kept.json()).toEqual({ ok: true, total: 1 });
    expect(asked).toEqual([
      { host: '93.184.216.40', method: 'GET', auth: 'Bearer token-of-n' },
      { host: '93.184.216.34', method: 'GET', auth: 'Bearer token-of-a' },
    ]);
    asked = [];
    expect((await test(A, { source_url: B_URL, auth_type: 'bearer' })).status).toBe(400);
    expect((await test(A, { source_url: 'file:///etc/passwd' })).status).toBe(400);
    expect((await test(A, { source_url: A_URL }, SHARED)).status).toBe(404);
    expect(asked).toEqual([]);

    // The source repeats the credential encoded: the caller sees none of it.
    const secret = 'k/9 "ab+c=';
    const copies = [
      encodeURIComponent(secret),
      encodeURIComponent(secret).toLowerCase(),
      JSON.stringify(secret),
      Buffer.from(secret).toString('base64'),
    ];
    answer = () => new Response(copies.join(' | '), { status: 401 });
    const refused = (await (
      await test(A, { source_url: A_URL, auth_type: 'api_key', auth_value: secret })
    ).json()) as { ok: boolean; error: string };
    answer = null;
    expect(refused.ok).toBe(false);
    expect(refused.error).toBe('Virtual source returned 401');
    const served = (await (await call('GET', '/api/data', as(A))).json()) as {
      collections: { name: string; source_type?: string; virtual_config?: unknown }[];
    };
    const listed = served.collections.find((c) => c.name === NAME);
    expect([listed?.source_type, listed?.virtual_config]).toEqual(['virtual', undefined]);
    // A test stores nothing.
    expect(await sources()).toEqual(before);
  });

  it('nobody else reads or changes it', async () => {
    const before = await sources();
    for (const [who, status] of [
      [{ cookie: member, slug: A.slug }, 403],
      [{ cookie: B.admin, slug: A.slug }, 403],
      // A unit's administrator is not its parent's, nor the parent's the unit's.
      [{ cookie: A.admin, slug: P.slug }, 403],
      [{ cookie: P.admin, slug: A.slug }, 403],
      [{ key, slug: A.slug }, 403],
      [{ slug: A.slug }, 401],
    ] as const) {
      for (const [method, path] of [
        ['GET', URLS],
        ['GET', `${URLS}/${NAME}`],
        ['PUT', `${URLS}/${NAME}`],
        ['DELETE', `${URLS}/${NAME}`],
        ['POST', `${URLS}/${NAME}/test`],
      ] as const) {
        const res = await call(
          method,
          path,
          who,
          method === 'PUT' || method === 'POST' ? { source_url: B_URL } : undefined,
        );
        expect(`${JSON.stringify(who)} ${method} ${res.status}`).toBe(
          `${JSON.stringify(who)} ${method} ${status}`,
        );
      }
    }
    expect(await sources()).toEqual(before);
    // Which collections there are, and of what kind, is not told apart.
    const answers = await Promise.all(
      [SHARED, 'users', 'htvs_no_such'].map(async (name) => {
        const res = await save(A, { source_url: A_URL }, name);
        const { detail } = (await res.json()) as { detail: string };
        return `${res.status} ${detail.replace(name, '')}`;
      }),
    );
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toStartWith('404 ');
  });

  it('a change asks for the step-up window', async () => {
    const s = await createMemberSession(app, db);
    await grantTenantMembership(db, B, s.userId, 'admin', { reopen: true });
    const who = { cookie: s.cookie, slug: B.slug };
    expect((await call('GET', `${URLS}/${NAME}`, who)).status).toBe(200);
    for (const [method, body] of [['PUT', { source_url: B_URL }], ['DELETE']] as const) {
      const res = await call(method, `${URLS}/${NAME}`, who, body);
      expect(`${res.status} ${await code(res)}`).toStartWith('403 step_up_');
    }
  });

  it('two tenants asking at once each read and write their own source', async () => {
    serve();
    const rounds = Array.from({ length: 30 }, (_, i) => (i % 2 ? A : B));
    await Promise.all(
      rounds.map(async (u, i) => {
        const host = new URL(u === A ? A_URL : B_URL).host;
        const base = `/api/data/${NAME}`;
        if (i % 3 === 0)
          expect(await titles(await call('GET', base, as(u)))).toEqual([`of ${host}`]);
        else {
          const res =
            i % 3 === 1
              ? await call('GET', `${base}/1`, as(u))
              : await call('POST', base, as(u), { title: 'x' });
          expect(((await res.json()) as { title: string }).title).toBe(`of ${host}`);
        }
      }),
    );
    expect(new Set(asked.map((a) => `${a.host} ${a.auth}`))).toEqual(
      new Set(['93.184.216.34 Bearer token-of-a', '93.184.216.35 Bearer token-of-b']),
    );
  });

  it('a parent that reads its units is not given their source, nor a unit its parent’s', async () => {
    serve();
    expect(await code(await call('GET', `/api/data/${NAME}`, as(P)))).toBe(
      'virtual_source_missing',
    );
    expect(asked).toEqual([]);
    expect((await save(P, { source_url: P_URL })).status).toBe(200);
    // Its own alone, though its reach covers A.
    expect(await titles(await call('GET', `/api/data/${NAME}`, as(P)))).toEqual([
      'of 93.184.216.36',
    ]);
    // A create for another unit is refused, not written to the parent's source.
    asked = [];
    for (const tenant_id of [A.id, B.id]) {
      const res = await call('POST', `/api/data/${NAME}`, as(P), { title: 'x', tenant_id });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('unit_not_writable');
    }
    expect(asked).toEqual([]);
    const own = await call('POST', `/api/data/${NAME}`, as(P), { title: 'x', tenant_id: P.id });
    expect(own.status).toBe(201);
    // A, without its row, is not answered from P's.
    expect((await call('DELETE', `${URLS}/${NAME}`, as(A))).status).toBe(200);
    expect(await code(await call('GET', `/api/data/${NAME}`, as(A)))).toBe(
      'virtual_source_missing',
    );
    expect((await call('DELETE', `${URLS}/${NAME}`, as(A))).status).toBe(404);
    await save(A, { source_url: A_URL, auth_type: 'bearer', auth_value: 'token-of-a' });
  });

  it('a visitor, an API key and a job read the source of the tenant they are in', async () => {
    serve();
    const path = `/api/data/${NAME}`;
    for (const who of [{ slug: A.slug }, { slug: A.slug, key }]) {
      expect(await titles(await call('GET', path, who))).toEqual(['of 93.184.216.34']);
    }
    const inJob = (u: Unit) => withTenantIsolation(u.id, (trx) => getVirtualConfig(trx, NAME));
    expect(await inJob(A)).toMatchObject({ source_url: A_URL, auth_value: 'token-of-a' });
    expect(await inJob(B)).toMatchObject({ source_url: B_URL, auth_value: 'token-of-b' });
    // In no tenant there is none to ask for: not the default one, not any.
    await expect(getVirtualConfig(db, NAME)).rejects.toMatchObject({
      code: 'virtual_source_missing',
    });
  });

  it('a credential left out is kept for the same server, never for another', async () => {
    const moved = await save(A, { source_url: B_URL, auth_type: 'bearer' });
    expect(moved.status).toBe(400);
    expect(await moved.text()).toContain('auth_value');
    expect((await save(A, { source_url: A_URL, auth_type: 'bearer' })).status).toBe(200);
    serve();
    await call('GET', `/api/data/${NAME}`, as(A));
    expect(asked[0]!.auth).toBe('Bearer token-of-a');
    expect((await save(A, { source_url: A_URL, auth_type: 'none', auth_value: 'x' })).status).toBe(
      400,
    );
    const saved = process.env.FIELD_ENCRYPTION_KEY;
    delete process.env.FIELD_ENCRYPTION_KEY;
    try {
      const res = await save(A, { source_url: A_URL, auth_type: 'bearer', auth_value: 'y' });
      expect(`${res.status} ${await res.text()}`).toMatch(/^400 .*FIELD_ENCRYPTION_KEY/);
    } finally {
      process.env.FIELD_ENCRYPTION_KEY = saved;
    }
  });

  it('a row copied to another tenant or collection does not open', async () => {
    const mine = (await sources()).find((r) => r.tenant_id === A.id)!.auth_value;
    const plant = (value: string) =>
      asEveryTenant(db, async (trx) => {
        await sql`SELECT set_config('zveltio.current_tenant', ${B.id}, true)`.execute(trx);
        await sql`UPDATE zv_virtual_sources SET auth_value = ${value}
                   WHERE tenant_id = ${B.id}::uuid AND collection = ${NAME}`.execute(trx);
      });
    const own = (await sources()).find((r) => r.tenant_id === B.id)!.auth_value;
    serve();
    for (const value of [
      mine,
      await encryptField('token-of-b', virtualAuthAad(SHARED, B.id)),
      await encryptField('token-of-b', virtualAuthAad(NAME)),
    ]) {
      await plant(value);
      const res = await call('GET', `/api/data/${NAME}`, as(B));
      expect(res.status).toBe(500);
      expect(await res.text()).not.toMatch(/token-of|enc:v2/);
    }
    expect(asked).toEqual([]);
    await plant(own);
    expect((await call('GET', `/api/data/${NAME}`, as(B))).status).toBe(200);
  });

  it('an error of the source does not repeat its credential', async () => {
    serve();
    // Word for word, cut short, and in an encoding nobody would think of.
    const hex = Buffer.from('token-of-a').toString('hex');
    answer = () => new Response(`Bearer token-of-a, token-of…, ${hex}`, { status: 401 });
    const res = await call('GET', `/api/data/${NAME}`, as(A));
    const text = await res.text();
    expect(res.status).toBe(502);
    expect((JSON.parse(text) as { code: string }).code).toBe('virtual_source_failed');
    expect(text).toContain('Virtual source returned 401');
    for (const part of ['token', hex]) expect(text).not.toContain(part);
    const config = { source_url: A_URL, auth_type: 'basic', auth_value: 'joe:hunter2' } as const;
    const list = () =>
      virtualList(
        { ...config, field_mapping: {}, list_path: '$.data', id_field: 'id' },
        { page: 1, limit: 1 },
      );
    // Not in what the parser says of an answer that is not JSON either.
    answer = () => new Response('hunter2', { status: 200 });
    await expect(list()).rejects.toThrow(/^Virtual source did not answer with JSON$/);
  });

  it('rotate-keys reseals every tenant’s', async () => {
    const [list, k0] = [process.env.FIELD_ENCRYPTION_KEYS, process.env.FIELD_ENCRYPTION_KEY!];
    const k1 = 'ef'.repeat(32);
    process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k0}`;
    try {
      await rotateKeys(db);
      const sealed = (await sources()).filter((r) => r.auth_value);
      expect(sealed).toHaveLength(2);
      for (const r of sealed) expect(r.auth_value).toStartWith(`enc:v2:${fieldKeyId(k1)}:`);
      serve();
      await call('GET', `/api/data/${NAME}`, as(A));
      await call('GET', `/api/data/${NAME}`, as(B));
      expect(asked.map((a) => a.auth)).toEqual(['Bearer token-of-a', 'Bearer token-of-b']);
    } finally {
      // Back under the key the other files of this run hold.
      process.env.FIELD_ENCRYPTION_KEYS = `${k0},${k1}`;
      await rotateKeys(db);
      if (list === undefined) delete process.env.FIELD_ENCRYPTION_KEYS;
      else process.env.FIELD_ENCRYPTION_KEYS = list;
    }
  });

  it('the request role holds nothing on the table', async () => {
    const held = await sql<{ p: string }>`
      SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p
       WHERE has_table_privilege('zveltio_rls', 'zv_virtual_sources', p)`.execute(db);
    expect(held.rows).toEqual([]);
  });

  it('the mode stays while a tenant has a source, one being saved included', async () => {
    const stuck = await mode('shared', { source_url: B_URL });
    expect(`${stuck.status} ${await code(stuck)}`).toBe('409 virtual_source_in_use');
    // Other settings of the collection may change.
    expect((await mode('tenant', { max_page_size: 50 })).status).toBe(200);

    for (const u of [A, B, P]) await call('DELETE', `${URLS}/${NAME}`, as(u));
    // A save that has not committed: the change waits for it, then counts it.
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked = () => {};
    const ready = new Promise<void>((r) => {
      locked = r;
    });
    const saving = db.transaction().execute(async (trx) => {
      await sql`SELECT 1 FROM zvd_collections WHERE name = ${NAME} FOR SHARE`.execute(trx);
      await sql`INSERT INTO zv_virtual_sources (tenant_id, collection, source_url, auth_type)
                VALUES (${A.id}::uuid, ${NAME}, ${A_URL}, 'none')`.execute(trx);
      locked();
      await held;
    });
    await ready;
    let done = false;
    const change = Promise.resolve(mode('shared', { source_url: B_URL })).then((r) => {
      done = true;
      return r;
    });
    await Bun.sleep(300);
    expect(done).toBe(false);
    release();
    await saving;
    expect((await change).status).toBe(409);

    expect((await call('DELETE', `${URLS}/${NAME}`, as(A))).status).toBe(200);
    expect((await mode('shared')).status).toBe(400);
    expect((await mode('shared', { source_url: B_URL })).status).toBe(200);
    expect((await save(A, { source_url: A_URL })).status).toBe(404);
    serve();
    expect(await titles(await call('GET', `/api/data/${NAME}`, as(A)))).toEqual([
      'of 93.184.216.35',
    ]);
    expect((await mode('tenant')).status).toBe(200);
    expect(await code(await call('GET', `/api/data/${NAME}`, as(A)))).toBe(
      'virtual_source_missing',
    );
  });

  it('a source goes with its tenant and with its collection', async () => {
    for (const [u, url] of [
      [N, P_URL],
      [B, B_URL],
    ] as const) {
      expect((await save(u, { source_url: url })).status).toBe(200);
    }
    await sql`DELETE FROM zv_tenants WHERE id = ${N.id}::uuid`.execute(db);
    expect((await sources()).map((r) => r.tenant_id)).toEqual([B.id]);
    expect((await call('DELETE', `/api/collections/${NAME}`, { cookie: god })).status).toBe(200);
    expect(await sources()).toEqual([]);
  });
});
