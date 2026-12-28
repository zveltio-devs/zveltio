/**
 * ADR 0106: `GET /api/data/:collection/:id/files/:field` opens the file a record
 * owns to whoever may read the record, a visitor included, at an address that
 * stays the same while the file behind it changes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createZveltioClient } from '@zveltio/sdk';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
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
  let ruleId = '';
  const made: string[] = [];

  /** A file of `writer`, shared with the tenant unless `personal`. */
  const make = async (text: string, visibility: 'tenant' | 'personal' = 'tenant') => {
    const stored = await asTenant(db, DEFAULT_TENANT_ID, async (trx) => {
      const s = await storeFile(
        trx,
        {
          tenantId: DEFAULT_TENANT_ID,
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
