/**
 * ADR 0106: `GET /api/data/:collection/:id/files/:field` opens the file a record
 * owns to whoever may read the record, a visitor included, at an address that
 * stays the same while the file behind it changes. Only from a field an
 * administrator opened, and to an API key only with `$storage` `read`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createZveltioClient } from '@zveltio/sdk';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { applySchema, planExtensionSchema } from '../../lib/schema-artifact/apply.js';
import { getStorage } from '../../lib/storage/index.js';
import { storeFile } from '../../lib/stored-files.js';
import {
  DEFAULT_TENANT_ID,
  getEnforcer,
  invalidateAllPermissionCaches,
  invalidateRlsCache,
} from '../../lib/tenancy/index.js';
import {
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `recfile_${Date.now()}`;

d('the file of a record, for whoever reads the record (ADR 0106)', () => {
  let app: Hono;
  let db: Database;
  let writer: { cookie: string; userId: string };
  let stranger: { cookie: string; userId: string };
  let god = '';
  let ruleId = '';
  const keys: string[] = [];
  const made: string[] = [];

  /** A file of `writer`, shared with the tenant unless `personal`. */
  const make = async (
    text: string,
    visibility: 'tenant' | 'personal' = 'tenant',
    tenantId: string = DEFAULT_TENANT_ID,
  ) => {
    const stored = await asTenant(db, tenantId, async (trx) => {
      const s = await storeFile(
        trx,
        {
          tenantId,
          principalId: writer.userId,
          author: writer.userId,
          apiKeyRow: null,
          seesAll: false,
        },
        { name: 'price-list.txt', bytes: new TextEncoder().encode(text) },
      );
      if ('file' in s)
        await trx
          .updateTable('zv_media_files')
          .set({ visibility })
          .where('id', '=', s.file.id)
          .execute();
      return s;
    });
    if (!('file' in stored)) throw new Error(`fixture refused: ${stored.body.error}`);
    made.push(stored.file.id);
    return { id: stored.file.id, name: 'price-list.txt' };
  };
  const send = async (method: string, path: string, body: unknown) => {
    const res = await app.request(`/api/data/${C}${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie: writer.cookie },
      body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return ((await res.json()) as { id: string }).id;
  };
  const open = (id: string, field = 'doc', headers: Record<string, string> = {}) =>
    app.request(`/api/data/${C}/${id}/files/${field}`, { headers });
  /** What the address leads to, read as the browser would: with nothing but the link. */
  const follow = async (res: Response) => {
    expect(res.status, await res.clone().text()).toBe(302);
    const to = new URL(res.headers.get('location')!);
    const file = await app.request(to.pathname + to.search);
    expect(file.status).toBe(200);
    return file.text();
  };
  const asGod = (method: string, path: string, body: unknown) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json', cookie: god },
      body: JSON.stringify(body),
    });
  /** The administrator's switch on one field. */
  const opens = async (field: string, on: boolean, collection = C): Promise<Response> => {
    const permits = '/api/admin/field-permits';
    const permit = { collection_name: collection, field_name: field, permit: 'open_file' };
    if (on) return asGod('POST', permits, permit);
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM zv_field_permits
       WHERE collection_name = ${collection} AND field_name = ${field}`.execute(db);
    return asGod('DELETE', `${permits}/${rows[0]?.id}`, {});
  };
  /** The fields of `collection` that open their files. */
  const opened = async (collection = C) =>
    (
      await sql<{ f: string }>`SELECT field_name AS f FROM zv_field_permits
                                WHERE collection_name = ${collection} ORDER BY 1`.execute(db)
    ).rows.map((x) => x.f);
  const visitors = async (on: boolean) => {
    const e = await getEnforcer();
    if (on) await e.addPolicy('public', DEFAULT_TENANT_ID, C, 'read');
    else await e.removePolicy('public', DEFAULT_TENANT_ID, C, 'read');
    await invalidateAllPermissionCaches();
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'status', type: 'text' },
        { name: 'doc', type: 'file', ownsFile: true },
        { name: 'annexes', type: 'file', ownsFile: true, options: { multiple: true } },
        { name: 'attachment', type: 'file' },
      ],
    } as never);
    writer = await createMemberSession(app, db, {
      grants: [{ collection: C, actions: ['create', 'read', 'update', 'delete'] }],
    });
    stranger = await createMemberSession(app, db, { grants: [] });
    god = await createGodSession(app, db);
    for (const field of ['doc', 'annexes']) {
      const res = await opens(field, true);
      expect(res.status, await res.clone().text()).toBe(201);
    }
    const rule = await sql<{ id: string }>`
      INSERT INTO zvd_rls_policies (collection, role, filter_field, filter_op, filter_value_source)
      VALUES (${C}, 'public', 'status', 'eq', 'static:published') RETURNING id`.execute(db);
    ruleId = rule.rows[0]!.id;
    await invalidateRlsCache(C);
    await visitors(true);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await visitors(false).catch(() => {});
    await sql`DELETE FROM zvd_rls_policies WHERE id = ${ruleId}::uuid`.execute(db).catch(() => {});
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${C}`.execute(db);
    await invalidateRlsCache(C);
    await dropTestCollection(db, C);
    if (keys.length) await db.deleteFrom('zv_api_keys').where('id', 'in', keys).execute();
    if (made.length === 0) return;
    const left = await asEveryTenant(db, (trx) =>
      trx.deleteFrom('zv_media_files').where('id', 'in', made).returning('storage_path').execute(),
    );
    for (const { storage_path } of left)
      await getStorage()
        .delete(storage_path)
        .catch(() => {});
  });

  it('opens to a visitor, and follows the record: replaced, withdrawn, published again', async () => {
    const id = await send('POST', '', { status: 'published', doc: await make('first') });
    const first = await open(id);
    expect(first.headers.get('cache-control')).toContain('no-store');
    expect(await follow(first)).toBe('first');

    await send('PATCH', `/${id}`, { doc: await make('second') });
    expect(await follow(await open(id))).toBe('second');

    await send('PATCH', `/${id}`, { status: 'draft' });
    expect((await open(id)).status).toBe(404);
    expect(await follow(await open(id, 'doc', { cookie: writer.cookie }))).toBe('second');

    await send('PATCH', `/${id}`, { status: 'published' });
    expect(await follow(await open(id))).toBe('second');
  });

  it('opens nothing until an administrator opens the field, and nothing once they close it', async () => {
    const id = await send('POST', '', { status: 'published', doc: await make('closed') });
    expect((await opens('doc', false)).status).toBe(200);
    // For everyone: the field is closed, not the reader refused.
    for (const cookie of ['', writer.cookie, god])
      expect((await open(id, 'doc', cookie ? { cookie } : {})).status).toBe(404);
    expect(await opened()).toEqual(['annexes']);
    expect((await opens('doc', true)).status).toBe(201);
    expect(await follow(await open(id))).toBe('closed');

    // Not by a member, and only on a field that owns its files.
    const member = await app.request('/api/admin/field-permits', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: writer.cookie },
      body: JSON.stringify({ collection_name: C, field_name: 'doc', permit: 'open_file' }),
    });
    expect(member.status).toBe(403);
    for (const field of ['attachment', 'status', 'nothing'])
      expect((await opens(field, true)).status, field).toBe(422);
    expect(await opened()).toEqual(['annexes', 'doc']);
  });

  it('keeps each of two changes made at the same moment', async () => {
    for (let round = 0; round < 6; round++) {
      const closed = await Promise.all([opens('doc', false), opens('annexes', false)]);
      expect(closed.map((x) => x.status)).toEqual([200, 200]);
      expect(await opened()).toEqual([]);
      const one = await Promise.all([opens('doc', true), opens('annexes', true)]);
      expect(one.map((x) => x.status)).toEqual([201, 201]);
      expect(await opened()).toEqual(['annexes', 'doc']);
      // One closes while the other is opened: neither writes the other back.
      const both = await Promise.all([opens('doc', false), opens('annexes', true)]);
      expect(both.map((x) => x.status)).toEqual([200, 201]);
      expect(await opened()).toEqual(['annexes']);
      expect((await opens('doc', true)).status).toBe(201);
    }
  });

  it('asks an API key for the storage scope as well', async () => {
    const id = await send('POST', '', { status: 'published', doc: await make('for a key') });
    const makeKey = async (...more: { collection: string; actions: string[] }[]) => {
      const res = await asGod('POST', '/api/api-keys', {
        name: `record file ${more.length}`,
        scopes: [{ collection: C, actions: ['read'] }, ...more],
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const made = (await res.json()) as { id: string; key: string };
      keys.push(made.id);
      return { 'x-api-key': made.key };
    };
    const reader = await makeKey();
    expect((await app.request(`/api/data/${C}/${id}`, { headers: reader })).status).toBe(200);
    expect((await open(id, 'doc', reader)).status).toBe(403);
    const files = await makeKey({ collection: '$storage', actions: ['read'] });
    expect(await follow(await open(id, 'doc', files))).toBe('for a key');
  });

  it('on an extension’s collection: the administrator’s alone, and kept by its updates', async () => {
    const EXT = 'test/record-file';
    const name = `${C}_ext`;
    const files = (doc: Record<string, unknown> = {}, more: unknown[] = []) => ({
      [`collections/${name}.json`]: JSON.stringify({
        name,
        fields: [{ name: 'doc', type: 'file', ownsFile: true, ...doc }, ...more],
      }),
    });
    const load = (f: Record<string, string>) => applySchema(db, f, undefined, { owner: EXT });
    const isOpen = async () => (await opened(name)).includes('doc');
    try {
      const permits = { fieldPermits: [{ field: 'doc', permit: 'open_file' }] };
      const granting = Object.fromEntries(
        Object.entries(files()).map(([path, f]) => [
          path,
          JSON.stringify({ ...JSON.parse(f), ...permits }),
        ]),
      );
      await expect(load(granting)).rejects.toThrow('fieldPermits');
      await load(files());
      expect(await isOpen()).toBe(false);
      // Asked along with a change of its structure, which is refused: nothing opens.
      for (const extra of [{ opens_file: true }, { opensFile: true }, permits]) {
        const refused = await asGod('PATCH', `/api/collections/${name}/fields/doc`, {
          new_name: 'paper',
          ...extra,
        });
        expect(refused.status).toBe(409);
        expect(await isOpen()).toBe(false);
      }
      const on = await opens('doc', true, name);
      expect(on.status, await on.clone().text()).toBe(201);
      expect(await isOpen()).toBe(true);

      expect(await planExtensionSchema(db, EXT, files())).toEqual([]);
      await load(files({ label: 'Document' }, [{ name: 'title', type: 'text' }]));
      expect(await isOpen()).toBe(true);
    } finally {
      await dropTestCollection(db, name);
    }
  }, 60_000);

  it('opens nothing the record itself does not', async () => {
    const id = await send('POST', '', { status: 'published', doc: await make('x') });
    expect((await open(id, 'doc', { cookie: stranger.cookie })).status).toBe(403);
    expect((await open(crypto.randomUUID())).status).toBe(404);
    expect((await open('not-an-id')).status).toBe(404);
    expect((await open(id, 'doc', { 'x-api-key': 'zvk_refused' })).status).toBe(401);
    await visitors(false);
    expect((await open(id)).status).toBe(403);
    await visitors(true);
  });

  it('only an owning field, only a file shared with the tenant', async () => {
    const id = await send('POST', '', {
      status: 'published',
      doc: await make('private', 'personal'),
      attachment: await make('not owned'),
    });
    // The uploader reads their own private file; nobody else does through the record.
    expect(await follow(await open(id, 'doc', { cookie: writer.cookie }))).toBe('private');
    expect((await open(id)).status).toBe(404);
    for (const field of ['attachment', 'status', 'nothing', 'annexes'])
      expect((await open(id, field)).status, field).toBe(404);
  });

  it('opens nothing of another tenant: not its record, nor its file named in one’s own', async () => {
    const B = { id: crypto.randomUUID(), slug: `recfile-b-${Date.now()}` };
    try {
      await sql`INSERT INTO zv_tenants (id, slug, name, status)
                VALUES (${B.id}::uuid, ${B.slug}, 'record file', 'active')`.execute(db);
      const other = await createMemberSession(app, db);
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
                VALUES (${B.id}::uuid, ${other.userId}, 'member')`.execute(db);
      await (await getEnforcer()).addPolicy(other.userId, B.id, C, 'read');
      await invalidateAllPermissionCaches();
      const theirs = await make('of the other tenant', 'tenant', B.id);
      // Past the write's own check, so that the read is what answers.
      const plant = async (tenant: string) =>
        (
          await asTenant(db, tenant, (trx) =>
            sql<{ id: string }>`
              INSERT INTO ${sql.id(`zvd_${C}`)} (tenant_id, status, doc)
              VALUES (${tenant}::uuid, 'published', ${JSON.stringify(theirs)}::jsonb)
              RETURNING id::text`.execute(trx),
          )
        ).rows[0]!.id;
      const [inB, inOwn] = [await plant(B.id), await plant(DEFAULT_TENANT_ID)];

      const asB = { cookie: other.cookie, 'x-tenant-slug': B.slug };
      expect(await follow(await open(inB, 'doc', asB))).toBe('of the other tenant');
      const mine = { cookie: writer.cookie };
      for (const id of [inB, inOwn]) {
        expect((await open(id, 'doc', mine)).status).toBe(404);
        expect((await open(id)).status).toBe(404);
      }
    } finally {
      await asTenant(db, B.id, (trx) => sql`DELETE FROM ${sql.id(`zvd_${C}`)}`.execute(trx));
      await asTenant(db, B.id, (trx) =>
        sql`DELETE FROM zv_media_files WHERE tenant_id = ${B.id}::uuid`.execute(trx),
      );
      await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${B.id}::uuid`.execute(db);
      await sql`DELETE FROM zv_tenants WHERE id = ${B.id}::uuid`.execute(db);
    }
  });

  it('follows the row across the units of one tree, and not into another tree', async () => {
    const REG = `${C}_reg`;
    const unit = (k: string) => ({ id: crypto.randomUUID(), slug: `recfile-${k}-${Date.now()}` });
    const [root, a, b, far] = [unit('root'), unit('a'), unit('b'), unit('far')];
    const units = [root, a, b, far];
    try {
      for (const t of units)
        await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                  VALUES (${t.id}::uuid, ${t.slug}, 'record file', 'active',
                          ${t === a || t === b ? root.id : null}::uuid)`.execute(db);
      await DDLManager.createCollection(db, {
        name: REG,
        readReach: 'tree',
        fields: [{ name: 'doc', type: 'file', ownsFile: true }],
      } as never);
      const enrol = async (t: { id: string; slug: string }, actions = ['read']) => {
        const m = await createMemberSession(app, db, {
          grants: actions.length ? [{ collection: REG, actions }] : [],
        });
        await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
                  VALUES (${t.id}::uuid, ${m.userId}, 'member')`.execute(db);
        return { cookie: m.cookie, 'x-tenant-slug': t.slug };
      };
      const shared = await make('of unit a', 'tenant', a.id);
      const { rows } = await asTenant(db, a.id, (trx) =>
        sql<{ id: string }>`
          INSERT INTO ${sql.id(`zvd_${REG}`)} (tenant_id, doc)
          VALUES (${a.id}::uuid, ${JSON.stringify(shared)}::jsonb) RETURNING id::text`.execute(trx),
      );
      const ask = (headers: Record<string, string>) =>
        app.request(`/api/data/${REG}/${rows[0]!.id}/files/doc`, { headers });
      const readers = [await enrol(a), await enrol(b), await enrol(root)];
      for (const who of readers) expect((await ask(who)).status).toBe(404);
      expect((await opens('doc', true, REG)).status).toBe(201);
      for (const who of readers) expect(await follow(await ask(who))).toBe('of unit a');
      expect((await ask(await enrol(far))).status).toBe(404);
      expect((await ask(await enrol(b, []))).status).toBe(403);
    } finally {
      await dropTestCollection(db, REG).catch(() => {});
      await asTenant(db, a.id, (trx) =>
        sql`DELETE FROM zv_media_files WHERE tenant_id = ${a.id}::uuid`.execute(trx),
      );
      for (const t of [a, b, root, far]) {
        await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${t.id}::uuid`.execute(db);
        await sql`DELETE FROM zv_tenants WHERE id = ${t.id}::uuid`.execute(db);
      }
    }
  }, 60_000);

  it('the SDK names the address', async () => {
    const [a, b] = [await make('one'), await make('two')];
    const id = await send('POST', '', { status: 'published', annexes: [a, b] });
    const records = createZveltioClient({ baseUrl: 'http://zveltio.test/' }).collection(C);
    const ask = (url: string) => app.request(url.slice('http://zveltio.test'.length));
    expect(await follow(await ask(records.fileUrl(id, 'annexes')))).toBe('one');
    expect(await follow(await ask(records.fileUrl(id, 'annexes', b.id)))).toBe('two');
  });

  it('one file of several, by its id, and none the record does not hold', async () => {
    const [a, b, other] = [await make('a'), await make('b'), await make('other')];
    const id = await send('POST', '', { status: 'published', annexes: [a, b] });
    expect(await follow(await open(id, 'annexes'))).toBe('a');
    expect(await follow(await open(id, `annexes?file=${b.id}`))).toBe('b');
    expect((await open(id, `annexes?file=${other.id}`)).status).toBe(404);
  });

  it('a field hidden from the visitor holds no file for them', async () => {
    const id = await send('POST', '', { status: 'published', doc: await make('hidden') });
    await sql`INSERT INTO zvd_column_permissions (collection_name, column_name, role, can_read, can_write)
              VALUES (${C}, 'doc', 'public', false, false)`.execute(db);
    await invalidateAllPermissionCaches();
    expect((await open(id)).status).toBe(404);
    expect(await follow(await open(id, 'doc', { cookie: writer.cookie }))).toBe('hidden');
  });
});
