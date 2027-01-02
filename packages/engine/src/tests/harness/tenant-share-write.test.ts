/**
 * ADR 0080 slice d: a `read_write` share writes. Tree ROOT -> {A (IT), B
 * (Sales), C}. B shares EMP with A; AST is never shared, TAG is EMP's m2m
 * target. A inserts into, updates and deletes B's EMP rows on every write path
 * (single, bulk, sync push, the host's `expect` update, comments, m2m links,
 * owned files), each in B's unit window: the row, its revision and its seal in
 * B, the revision's `actor_tenant_id` A, B's validation rules binding it.
 * Casbin stays A's. A `read` share, no share, an expired share and an unshared
 * collection write nothing, as before.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { dataApiWriteDetached } from '../../lib/data/api-write.js';
import { DDLManager } from '../../lib/data/index.js';
import type { RequestUser } from '../../lib/data/types.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import {
  ALL_COLLECTIONS_ACTOR,
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const EMP = `t80demp_${SFX}`;
const AST = `t80dast_${SFX}`;
const TAG = `t80dtag_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t80d-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const C = unit('c');
const TENANTS = [ROOT, A, B, C];
type Unit = { id: string; slug: string };
type Member = { cookie: string; userId: string };
type SyncResult = { recordId: string; status: string; error?: string };
const text = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
  ...extra,
});

d('a read_write share writes the owner unit (ADR 0080 d)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let uA: Member;
  let uB: Member;
  let uC: Member;
  /** In A: EMP read/create/update, no delete. */
  let uNoDel: Member;
  /** In A: EMP create/update/delete, no read. */
  let uBlind: Member;

  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const admin = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: god, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const share = async (access: 'read' | 'read_write', expires_at?: string) => {
    const res = await admin('POST', `/api/tenants/${B.id}/shares`, {
      grantee_tenant_id: A.id,
      collection: EMP,
      access,
      ...(expires_at ? { expires_at } : {}),
    });
    expect(res.status).toBeLessThan(300);
  };
  const create = async (u: Member, t: Unit, coll: string, body: Record<string, unknown>) => {
    const res = await call(u, t, 'POST', `/api/data/${coll}`, body);
    const out = (await res.json()) as { id: string };
    expect({ coll, status: res.status, out }).toMatchObject({ status: 201 });
    return out.id;
  };
  const stored = (id: string, coll = EMP) =>
    asEveryTenant(db, (trx) =>
      sql<{ name: string; t: string }>`
        SELECT name, tenant_id::text AS t FROM ${sql.table(`zvd_${coll}`)} WHERE id = ${id}`.execute(
        trx,
      ),
    ).then((r): { name: string; t: string } | null => r.rows[0] ?? null);
  const revisions = (id: string) =>
    asEveryTenant(db, (trx) =>
      sql<{ action: string; t: string; actor: string | null }>`
        SELECT action, tenant_id::text AS t, actor_tenant_id::text AS actor FROM zv_revisions
         WHERE collection = ${EMP} AND record_id = ${id} ORDER BY created_at, id`.execute(trx),
    ).then((r) => r.rows);
  const last = async (id: string) => (await revisions(id)).at(-1);
  const push = async (u: Member, operations: Record<string, unknown>[], coll = EMP) => {
    const res = await call(u, A, 'POST', '/api/sync/push', {
      operations: operations.map((op) => ({ collection: coll, ...op })),
    });
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as { results: SyncResult[] };
    return Object.fromEntries(results.map((r) => [r.recordId, r.status]));
  };
  /** Every way A could write B's row `id` of `coll`: none may land. */
  const writesNothing = async (u: Member, coll: string, id: string) => {
    const before = await stored(id, coll);
    const out = {
      patch: (await call(u, A, 'PATCH', `/api/data/${coll}/${id}`, { name: 'x' })).status,
      put: (await call(u, A, 'PUT', `/api/data/${coll}/${id}`, { name: 'x' })).status,
      insert: (await call(u, A, 'POST', `/api/data/${coll}`, { name: 'x', tenant_id: B.id }))
        .status,
      bulk: (await call(u, A, 'PATCH', `/api/data/${coll}/bulk`, { records: [{ id, name: 'x' }] }))
        .status,
      del: (await call(u, A, 'DELETE', `/api/data/${coll}/${id}`)).status,
      bulkDel: (await call(u, A, 'DELETE', `/api/data/${coll}/bulk`, { ids: [id] })).status,
      sync: await push(
        u,
        [
          { recordId: id, operation: 'update', payload: { name: 'x' } },
          { recordId: crypto.randomUUID(), operation: 'create', payload: { tenant_id: B.id } },
        ],
        coll,
      ).then((r) => Object.values(r).every((s) => s !== 'ok')),
    };
    expect(await stored(id, coll)).toEqual(before);
    return out;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, { name: TAG, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, { name: AST, fields: [text('name')] } as never);
    await DDLManager.createCollection(db, {
      name: EMP,
      fields: [
        text('name'),
        text('note', { encrypted: true }),
        text('code', { unique: true }),
        { ...text('doc'), type: 'file', ownsFile: true },
        { name: 'tags', type: 'm2m', required: false, options: { related_collection: TAG } },
      ],
    } as never);
    const all = ['read', 'create', 'update', 'delete'];
    const grants = [EMP, AST, TAG].map((collection) => ({ collection, actions: all }));
    const enrol = async (t: Unit, g = grants) => {
      const m = await createMemberSession(app, db, { grants: g });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', 'self')`.execute(db);
      return m;
    };
    uA = await enrol(A);
    uB = await enrol(B);
    uC = await enrol(C);
    uNoDel = await enrol(A, [{ collection: EMP, actions: ['read', 'create', 'update'] }]);
    uBlind = await enrol(A, [{ collection: EMP, actions: ['create', 'update', 'delete'] }]);
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${EMP}`
      .execute(db)
      .catch(() => {});
    invalidateRulesCache(EMP);
    for (const c of [EMP, AST, TAG]) await dropTestCollection(db, c).catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    for (const t of TENANTS) {
      await asTenant(db, t.id, (trx) =>
        sql`DELETE FROM zv_media_files WHERE tenant_id = ${t.id}::uuid`.execute(trx),
      ).catch(() => {});
    }
    await sql`DELETE FROM zv_revisions WHERE collection = ANY(${[EMP, AST, TAG]}::text[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  it('1. no share and a read share write nothing of B; comments neither', async () => {
    const id = await create(uB, B, EMP, { name: 'b-1' });
    const refused = {
      patch: 404,
      put: 404,
      insert: 403,
      bulk: 422,
      del: 404,
      bulkDel: 422,
      sync: true,
    };
    expect(await writesNothing(uA, EMP, id)).toMatchObject(refused);
    await share('read');
    expect(await writesNothing(uA, EMP, id)).toMatchObject({ ...refused, bulk: 422 });
    const said = await call(uA, A, 'POST', `/api/revisions/record/${EMP}/${id}/comments`, {
      comment: 'a-on-b',
    });
    expect(said.status).toBe(403);
  });

  it("2. read_write: A updates and deletes B's row in B, A the writer, sealed to B", async () => {
    await share('read_write');
    const id = await create(uB, B, EMP, { name: 'b-2' });
    const res = await call(uA, A, 'PATCH', `/api/data/${EMP}/${id}`, {
      name: 'a-edited',
      note: 'sealed-by-a',
    });
    expect(res.status).toBe(200);
    expect(await stored(id)).toEqual({ name: 'a-edited', t: B.id });
    expect(await revisions(id)).toEqual([
      { action: 'create', t: B.id, actor: null },
      { action: 'update', t: B.id, actor: A.id },
    ]);
    const read = await call(uB, B, 'GET', `/api/data/${EMP}/${id}`);
    expect(((await read.json()) as { note: string }).note).toBe('sealed-by-a');
    expect((await call(uA, A, 'PUT', `/api/data/${EMP}/${id}`, { name: 'a-put' })).status).toBe(
      200,
    );
    expect(await stored(id)).toEqual({ name: 'a-put', t: B.id });
    expect((await call(uA, A, 'DELETE', `/api/data/${EMP}/${id}`)).status).toBe(200);
    expect(await stored(id)).toBeNull();
    expect(await last(id)).toEqual({ action: 'delete', t: B.id, actor: A.id });
  });

  it('3. A inserts naming B (B the unit, A the writer); naming C is unit_not_writable', async () => {
    const res = await call(uA, A, 'POST', `/api/data/${EMP}`, {
      name: 'a-into-b',
      note: 'n',
      tenant_id: B.id.toUpperCase(),
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    expect(await stored(id)).toEqual({ name: 'a-into-b', t: B.id });
    expect(await revisions(id)).toEqual([{ action: 'create', t: B.id, actor: A.id }]);
    const intoC = await call(uA, A, 'POST', `/api/data/${EMP}`, { name: 'x', tenant_id: C.id });
    expect(intoC.status).toBe(403);
    expect(JSON.stringify(await intoC.json())).toContain('unit_not_writable');
  });

  it("3b. an upsert naming B finds B's row, one naming no unit its own", async () => {
    const id = await create(uB, B, EMP, { name: 'b-up', code: 'K' });
    const upsert = async (body: Record<string, unknown>, bulk = false) => {
      const res = await call(
        uA,
        A,
        'POST',
        `/api/data/${EMP}${bulk ? '/bulk' : ''}?on=code`,
        bulk ? { records: [body] } : body,
      );
      const out = (await res.json()) as { id: string; records?: { id: string }[] };
      return [res.status, bulk ? out.records?.[0]?.id : out.id];
    };
    const mine = await upsert({ name: 'a-own', code: 'K' });
    expect(mine[0]).toBe(201);
    expect(await stored(String(mine[1]))).toEqual({ name: 'a-own', t: A.id });
    expect(await upsert({ name: 'a-up', code: 'K', tenant_id: B.id })).toEqual([200, id]);
    expect(await last(id)).toEqual({ action: 'update', t: B.id, actor: A.id });
    expect(await upsert({ name: 'a-bulk', code: 'K', tenant_id: B.id }, true)).toEqual([200, id]);
    expect(await stored(id)).toEqual({ name: 'a-bulk', t: B.id });
    expect((await upsert({ name: 'x', code: 'K', tenant_id: C.id }))[0]).toBe(403);
  });

  it("4. B's validation and transition rules bind A's writes", async () => {
    const id = await create(uB, B, EMP, { name: 'm' });
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${EMP}, 'name', 'maxLength', ${JSON.stringify({ value: 5 })}::jsonb,
                      'B: at most 5', TRUE, ${B.id}::uuid),
                     (${EMP}, 'name', 'transition',
                      ${JSON.stringify({ expression: 'value >= previous' })}::jsonb,
                      'B: names only move forward', TRUE, ${B.id}::uuid)`.execute(db);
    invalidateRulesCache(EMP);
    try {
      const patch = async (name: string) =>
        (await call(uA, A, 'PATCH', `/api/data/${EMP}/${id}`, { name })).status;
      expect({
        long: await patch('zzzzzzzz'),
        back: await patch('a'),
        ok: await patch('z'),
      }).toEqual({ long: 422, back: 422, ok: 200 });
      const insert = async (tenant_id: string) =>
        (await call(uA, A, 'POST', `/api/data/${EMP}`, { name: 'too-long-name', tenant_id }))
          .status;
      // B's rule binds the row A puts in B, not A's own rows.
      expect({ b: await insert(B.id), a: await insert(A.id) }).toEqual({ b: 422, a: 201 });
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${EMP}`.execute(db);
      invalidateRulesCache(EMP);
    }
  });

  it('5. bulk insert, update and delete mixing A and B; a row of C refuses the batch', async () => {
    const ins = await call(uA, A, 'POST', `/api/data/${EMP}/bulk`, {
      records: [{ name: 'bulk-a' }, { name: 'bulk-b', tenant_id: B.id }],
    });
    expect(ins.status).toBe(201);
    const [a, b] = ((await ins.json()) as { records: { id: string }[] }).records.map((r) => r.id);
    expect([await stored(a!), await stored(b!)]).toEqual([
      { name: 'bulk-a', t: A.id },
      { name: 'bulk-b', t: B.id },
    ]);
    const up = await call(uA, A, 'PATCH', `/api/data/${EMP}/bulk`, {
      records: [
        { id: a, name: 'a2' },
        { id: b, name: 'b2' },
      ],
    });
    expect(up.status).toBe(200);
    expect(await last(b!)).toEqual({ action: 'update', t: B.id, actor: A.id });
    expect(await last(a!)).toEqual({ action: 'update', t: A.id, actor: null });
    const intoC = await call(uA, A, 'POST', `/api/data/${EMP}/bulk`, {
      records: [
        { name: 'bulk-b2', tenant_id: B.id },
        { name: 'bulk-c', tenant_id: C.id },
      ],
    });
    expect(intoC.status).toBe(422);
    expect(JSON.stringify(await intoC.json())).toContain('unit_not_writable');
    const del = await call(uA, A, 'DELETE', `/api/data/${EMP}/bulk`, { ids: [a, b] });
    expect(del.status).toBe(200);
    expect([await stored(a!), await stored(b!)]).toEqual([null, null]);
    expect(await last(b!)).toEqual({ action: 'delete', t: B.id, actor: A.id });
  });

  it('6. sync push creates, updates and deletes in B', async () => {
    const made = crypto.randomUUID();
    const id = await create(uB, B, EMP, { name: 'sync-b' });
    expect(
      await push(uA, [
        { recordId: made, operation: 'create', payload: { name: 'sync-new', tenant_id: B.id } },
        { recordId: id, operation: 'update', payload: { name: 'sync-edit' } },
      ]),
    ).toEqual({ [made]: 'ok', [id]: 'ok' });
    expect([await stored(made), await stored(id)]).toEqual([
      { name: 'sync-new', t: B.id },
      { name: 'sync-edit', t: B.id },
    ]);
    expect(await last(id)).toEqual({ action: 'update', t: B.id, actor: A.id });
    expect(await push(uA, [{ recordId: id, operation: 'delete' }])).toEqual({ [id]: 'ok' });
    expect(await stored(id)).toBeNull();
    expect(
      await push(uA, [
        { recordId: crypto.randomUUID(), operation: 'create', payload: { tenant_id: C.id } },
      ]).then((r) => Object.values(r)),
    ).toEqual(['error']);
  });

  it("7. the host's update with `expect` locks and writes B's row in B", async () => {
    const id = await create(uB, B, EMP, { name: 'exp-1' });
    const session = await app.request('/api/auth/get-session', { headers: { cookie: uA.cookie } });
    const user = ((await session.json()) as { user: RequestUser }).user;
    const patch = (expected: string) =>
      withTenantIsolation(
        A.id,
        (trx) =>
          dataApiWriteDetached('update', db, {
            collection: EMP,
            id,
            body: async () => ({ name: 'exp-2' }),
            user,
            authType: 'session',
            trx,
            tenantId: A.id,
            expect: { name: [expected] },
          }),
        {
          userId: user.id,
          identity: { ...ALL_COLLECTIONS_ACTOR, userId: user.id, anonymous: false },
        },
      );
    expect((await patch('nope')).status).toBe(409);
    expect((await patch('exp-1')).status).toBe(200);
    expect(await stored(id)).toEqual({ name: 'exp-2', t: B.id });
  });

  it('8. comments, m2m links and the owned file of a B row, all in B', async () => {
    const bTag = await create(uB, B, TAG, { name: 'b-tag' });
    const id = await create(uB, B, EMP, { name: 'links' });
    const cm = await call(uA, A, 'POST', `/api/revisions/record/${EMP}/${id}/comments`, {
      comment: 'a-on-b',
    });
    expect(cm.status).toBe(201);
    expect(((await cm.json()) as { comment: { tenant_id: string } }).comment.tenant_id).toBe(B.id);
    // The share is of EMP: B's tags are not A's to read, so not to link (ADR 0102).
    const refused = await call(uA, A, 'PATCH', `/api/data/${EMP}/${id}`, { tags: [bTag] });
    expect(refused.status).toBe(422);
    const aTag = await create(uA, A, TAG, { name: 'a-tag' });
    const linked = await call(uA, A, 'PATCH', `/api/data/${EMP}/${id}`, { tags: [aTag] });
    expect(linked.status).toBe(200);
    const row = (await (await call(uB, B, 'GET', `/api/data/${EMP}/${id}`)).json()) as {
      tags: string[];
    };
    expect(row.tags).toEqual([aTag]);

    const form = new FormData();
    form.append('file', new File([`doc-${SFX}`], 'doc.txt', { type: 'text/plain' }));
    const up = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie: uB.cookie, 'x-tenant-slug': B.slug },
      body: form,
    });
    expect(up.status).toBe(201);
    const file = ((await up.json()) as { file: { id: string } }).file.id;
    const owner = await create(uB, B, EMP, { name: 'owns', doc: { id: file } });
    const fileThere = () =>
      asEveryTenant(db, (trx) =>
        sql<{
          t: string;
        }>`SELECT tenant_id::text AS t FROM zv_media_files WHERE id = ${file}::uuid`.execute(trx),
      ).then((r) => r.rows.map((x) => x.t));
    expect(await fileThere()).toEqual([B.id]);
    expect((await call(uA, A, 'DELETE', `/api/data/${EMP}/${owner}`)).status).toBe(200);
    expect(await fileThere()).toEqual([]);
  });

  it('8b. a grantee uploads a file for a B row, whole and in parts, and only for the shared collection', async () => {
    await share('read_write');
    const bytes = new TextEncoder().encode(`for-b-${SFX}`);
    const upload = async (u: Member, named: Record<string, string>) => {
      const form = new FormData();
      form.append('file', new File([bytes], 'doc.txt', { type: 'text/plain' }));
      for (const [k, v] of Object.entries(named)) form.append(k, v);
      const res = await app.request('/api/storage/upload', {
        method: 'POST',
        headers: { cookie: u.cookie, 'x-tenant-slug': A.slug },
        body: form,
      });
      return { status: res.status, body: (await res.json()) as { file: { id: string } } };
    };
    const at = `tenant_id=${B.id}&collection=${EMP}`;
    const unitOf = (file: string) =>
      asEveryTenant(db, (trx) =>
        sql<{ t: string }>`
          SELECT tenant_id::text AS t FROM zv_media_files WHERE id = ${file}::uuid`.execute(trx),
      ).then((r) => r.rows.map((x) => x.t));

    // No collection, one without an owned file, another unit's, and a person
    // who may not write the collection: as any unit that is not theirs.
    const uNoEmp = await createMemberSession(app, db, {
      grants: [{ collection: EMP, actions: ['read'] }],
    });
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
              VALUES (${A.id}::uuid, ${uNoEmp.userId}, 'member', 'self')`.execute(db);
    for (const [u, named] of [
      [uA, { tenant_id: B.id }],
      [uA, { tenant_id: B.id, collection: AST }],
      [uA, { tenant_id: B.id, collection: 'nope' }],
      [uA, { tenant_id: C.id, collection: EMP }],
      [uNoEmp, { tenant_id: B.id, collection: EMP }],
    ] as Array<[Member, Record<string, string>]>) {
      expect({ named, status: (await upload(u, named)).status }).toEqual({ named, status: 403 });
    }

    const row = await create(uB, B, EMP, { name: 'takes-a-file' });
    const whole = await upload(uA, { tenant_id: B.id, collection: EMP });
    expect(whole.status).toBe(201);
    const first = whole.body.file.id;
    expect(await unitOf(first)).toEqual([B.id]);
    expect((await call(uA, A, 'GET', `/api/storage/${first}?${at}`)).status).toBe(200);
    expect((await call(uA, A, 'GET', `/api/storage/${first}`)).status).toBe(404);
    const attach = async (id: string) =>
      (await call(uA, A, 'PATCH', `/api/data/${EMP}/${row}`, { doc: { id } })).status;
    expect(await attach(first)).toBe(200);

    // In parts: each step names the unit and the collection.
    const b64 = (v: string) => Buffer.from(v).toString('base64');
    const tus = (method: string, path: string, headers: Record<string, string>, body?: BodyInit) =>
      app.request(`/api/storage/uploads${path}`, {
        method,
        headers: {
          cookie: uA.cookie,
          'x-tenant-slug': A.slug,
          'Tus-Resumable': '1.0.0',
          ...headers,
        },
        body,
      });
    const opened = await tus('POST', '', {
      'Upload-Length': String(bytes.length),
      'Upload-Metadata': `filename ${b64('two.txt')},tenant_id ${b64(B.id)},collection ${b64(EMP)}`,
    });
    expect(opened.status).toBe(201);
    const address = opened.headers.get('location')!;
    expect(address).toEndWith(`?${at}`);
    const second = address.split('/').pop()!.split('?')[0]!;
    expect((await tus('HEAD', `/${second}`, {})).status).toBe(404);
    expect((await tus('HEAD', `/${second}?${at}`, {})).headers.get('upload-offset')).toBe('0');
    const sent = await tus(
      'PATCH',
      `/${second}?${at}`,
      { 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
      bytes,
    );
    expect(sent.status).toBe(204);
    expect(await unitOf(second)).toEqual([B.id]);
    // The record takes it and lets the first one go, in B.
    expect(await attach(second)).toBe(200);
    expect(await unitOf(first)).toEqual([]);

    // A new row of B's takes one too.
    const third = (await upload(uA, { tenant_id: B.id, collection: EMP })).body.file.id;
    const made = await call(uA, A, 'POST', `/api/data/${EMP}`, {
      name: 'born-with-a-file',
      tenant_id: B.id,
      doc: { id: third },
    });
    expect(made.status).toBe(201);

    // One that was not attached is the uploader's to delete; a share to read opens nothing.
    const spare = (await upload(uA, { tenant_id: B.id, collection: EMP })).body.file.id;
    expect((await call(uA, A, 'DELETE', `/api/storage/${spare}?${at}`)).status).toBe(200);
    await share('read');
    expect((await upload(uA, { tenant_id: B.id, collection: EMP })).status).toBe(403);
    await share('read_write');
  });

  it("9. Casbin is still A's: no delete grant refuses; a write-only grantee writes", async () => {
    const id = await create(uB, B, EMP, { name: 'casbin' });
    expect((await call(uNoDel, A, 'DELETE', `/api/data/${EMP}/${id}`)).status).toBe(403);
    expect(
      (await call(uNoDel, A, 'PATCH', `/api/data/${EMP}/${id}`, { name: 'nodel' })).status,
    ).toBe(200);
    expect(
      (await call(uBlind, A, 'PATCH', `/api/data/${EMP}/${id}`, { name: 'blind' })).status,
    ).toBe(200);
    expect(await stored(id)).toEqual({ name: 'blind', t: B.id });
    expect((await call(uBlind, A, 'DELETE', `/api/data/${EMP}/${id}`)).status).toBe(200);
    expect(await stored(id)).toBeNull();
  });

  it('10. an unshared collection and a unit without the share write nothing', async () => {
    const ast = await create(uB, B, AST, { name: 'b-ast' });
    expect(await writesNothing(uA, AST, ast)).toMatchObject({ insert: 403, patch: 404, del: 404 });
    const emp = await create(uB, B, EMP, { name: 'b-for-c' });
    for (const [method, body] of [
      ['PATCH', { name: 'c' }],
      ['DELETE', undefined],
    ] as const) {
      expect((await call(uC, C, method, `/api/data/${EMP}/${emp}`, body)).status).toBe(404);
    }
    expect(
      (await call(uC, C, 'POST', `/api/data/${EMP}`, { name: 'c', tenant_id: B.id })).status,
    ).toBe(403);
    expect(await stored(emp)).toEqual({ name: 'b-for-c', t: B.id });
  });

  it('11. an expired share writes nothing', async () => {
    const id = await create(uB, B, EMP, { name: 'expiring' });
    await share('read_write', new Date(Date.now() + 1500).toISOString());
    expect((await call(uA, A, 'PATCH', `/api/data/${EMP}/${id}`, { name: 'live' })).status).toBe(
      200,
    );
    await Bun.sleep(1600);
    expect(await writesNothing(uA, EMP, id)).toMatchObject({ insert: 403, patch: 404, del: 404 });
    expect(await stored(id)).toEqual({ name: 'live', t: B.id });
  });
});
