/**
 * ADR 0075 decision 9, slice 7b: a `write_scope: "subtree"` person updates and
 * deletes data rows of the units below their own, through the data API (single
 * and bulk). ROOT holds HQ and S (HQ's sibling); HQ holds A and B.
 *
 * W reads and writes HQ's subtree; WO reads the whole org and writes HQ's
 * subtree; R reads the subtree and writes `self`; SELF is a plain HQ member; WN
 * writes the subtree but holds only `read` on the collection. RADM is HQ's
 * tenant admin reading the subtree and writing `self`. UA, UB, US are members of
 * A, B, S.
 *
 * Every refusal here is what the same request answered before write scope
 * existed: a row of another unit is not written (404, the own-node policy).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { readdir } from 'node:fs/promises';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { localRoot } from '../../lib/storage/index.js';
import { storeFile } from '../../lib/stored-files.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/index.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import {
  reconcileExtensionTenantRLS,
  withTenantIsolation,
} from '../../lib/tenancy/tenant-manager.js';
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
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const MEM = `t75ws_${SFX}`;
const TREE = `t75wt_${SFX}`;
const UNQ = `t75wu_${SFX}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t75ws-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const HQ = unit('hq');
const A = unit('a');
const B = unit('b');
const S = unit('s');
const TENANTS = [ROOT, HQ, A, B, S];
const PARENT = new Map([
  [HQ, ROOT],
  [S, ROOT],
  [A, HQ],
  [B, HQ],
]);
type Member = { cookie: string; userId: string };
type Unit = { id: string; slug: string };

d('write scope: update and delete below the own unit (ADR 0075 d9)', () => {
  let app: Hono;
  let db: Database;
  let W: Member;
  let WO: Member;
  let R: Member;
  let SELF: Member;
  let WN: Member;
  let UA: Member;
  let UB: Member;
  let US: Member;
  let LAPSED: Member;
  let WW: Member;
  let WQ: Member;
  let ADM: Member;
  let RADM: Member;
  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (u: Member, t: Unit, name: string) => {
    const res = await call(u, t, 'POST', `/api/data/${MEM}`, { name });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const stored = (id: string, coll = MEM) =>
    asEveryTenant(db, (trx) =>
      sql<{ name: string; t: string }>`
        SELECT name, tenant_id::text AS t FROM ${sql.table(`zvd_${coll}`)} WHERE id = ${id}`.execute(
        trx,
      ),
    ).then((r): { name: string; t: string } | null => r.rows[0] ?? null);
  const named = (name: string) =>
    asEveryTenant(db, (trx) =>
      sql<{ t: string }>`
        SELECT tenant_id::text AS t FROM ${sql.table(`zvd_${MEM}`)} WHERE name = ${name}`.execute(
        trx,
      ),
    ).then((r) => r.rows.map((x) => x.t));
  const revisions = (id: string) =>
    asEveryTenant(db, (trx) =>
      sql<{ action: string; t: string; actor: string | null }>`
        SELECT action, tenant_id::text AS t, actor_tenant_id::text AS actor FROM zv_revisions
         WHERE collection = ${MEM} AND record_id = ${id} ORDER BY created_at, id`.execute(trx),
    ).then((r) => r.rows);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await createGodSession(app, db);
    // As boot does (`reconcileExtensionTenantRLS`): the own-node UPDATE/DELETE
    // policies on `zv_media_files`, so a file write of another unit is proven in
    // its unit window whatever ran before this file.
    await reconcileExtensionTenantRLS(db, ['zv_media_files']);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${PARENT.get(t)?.id ?? null}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: MEM,
      fields: [
        { name: 'name', type: 'text', required: false, unique: false, indexed: false },
        {
          name: 'note',
          type: 'text',
          required: false,
          unique: false,
          indexed: false,
          encrypted: true,
        },
        { name: 'doc', type: 'file', ownsFile: true },
      ],
    } as never);
    await DDLManager.createCollection(db, {
      name: TREE,
      readReach: 'tree',
      writeReach: 'tree',
      fields: [{ name: 'name', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await DDLManager.createCollection(db, {
      name: UNQ,
      fields: [{ name: 'code', type: 'text', required: false, unique: true, indexed: false }],
    } as never);
    const all = [MEM, TREE, UNQ].map((collection) => ({
      collection,
      actions: ['read', 'create', 'update', 'delete'],
    }));
    const enrol = async (t: Unit, read: string, write: string, grants = all) => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, write_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', ${read}, ${write})`.execute(db);
      return m;
    };
    W = await enrol(HQ, 'subtree', 'subtree');
    WO = await enrol(HQ, 'org', 'subtree');
    R = await enrol(HQ, 'subtree', 'self');
    SELF = await enrol(HQ, 'self', 'self');
    WN = await enrol(HQ, 'subtree', 'subtree', [{ collection: MEM, actions: ['read'] }]);
    UA = await enrol(A, 'self', 'self');
    UB = await enrol(B, 'self', 'self');
    US = await enrol(S, 'self', 'self');
    LAPSED = await enrol(HQ, 'subtree', 'subtree');
    WW = await enrol(HQ, 'subtree', 'subtree', [
      { collection: MEM, actions: ['create', 'update', 'delete'] },
    ]);
    WQ = await enrol(HQ, 'subtree', 'subtree');
    // HQ's tenant admin, in HQ's domain alone: no admin of A.
    ADM = await enrol(HQ, 'subtree', 'subtree');
    // HQ's tenant admin who reads the subtree and writes HQ alone.
    RADM = await enrol(HQ, 'subtree', 'self');
    for (const m of [ADM, RADM]) {
      await (await getEnforcer()).addRoleForUser(m.userId, 'admin', HQ.id);
      await invalidateUserPermCache(m.userId);
    }
    await sql`UPDATE zv_tenant_users SET valid_from = now() - interval '2 days',
                                         valid_to = now() - interval '1 day'
               WHERE user_id = ${LAPSED.userId}`.execute(db);
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await dropTestCollection(db, MEM).catch(() => {});
    await dropTestCollection(db, TREE).catch(() => {});
    await dropTestCollection(db, UNQ).catch(() => {});
    await sql`DELETE FROM zv_storage_quotas WHERE user_id = ${WQ?.userId ?? ''}`
      .execute(db)
      .catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${[...ids].reverse()}::uuid[])`
      .execute(db)
      .catch(() => {});
  });

  it("updates a child's row in the child's unit, history there with HQ as the writer", async () => {
    const id = await create(UA, A, 'a-own');
    const res = await call(W, HQ, 'PATCH', `/api/data/${MEM}/${id}`, {
      name: 'hq-edited',
      note: 'sealed-by-hq',
    });
    expect(res.status).toBe(200);
    expect(await stored(id)).toEqual({ name: 'hq-edited', t: A.id });
    expect(await revisions(id)).toEqual([
      { action: 'create', t: A.id, actor: null },
      { action: 'update', t: A.id, actor: HQ.id },
    ]);
    // Sealed to the row's unit: A's own member reads the value HQ wrote.
    const read = await call(UA, A, 'GET', `/api/data/${MEM}/${id}`);
    expect(((await read.json()) as { note: string }).note).toBe('sealed-by-hq');
    // PUT is the same update.
    const put = await call(W, HQ, 'PUT', `/api/data/${MEM}/${id}`, { name: 'hq-put' });
    expect(put.status).toBe(200);
    expect(await stored(id)).toEqual({ name: 'hq-put', t: A.id });
  });

  it("deletes a child's row, the delete in the child's history", async () => {
    const id = await create(UA, A, 'a-doomed');
    const res = await call(W, HQ, 'DELETE', `/api/data/${MEM}/${id}`);
    expect(res.status).toBe(200);
    expect(await stored(id)).toBeNull();
    expect((await revisions(id)).at(-1)).toEqual({ action: 'delete', t: A.id, actor: HQ.id });
  });

  it("comments on a child's row it writes, in the child's unit; a reader cannot", async () => {
    const id = await create(UA, A, 'a-commented');
    const say = (u: Member) =>
      call(u, HQ, 'POST', `/api/revisions/record/${MEM}/${id}/comments`, { comment: 'hq' });
    const w = await say(W);
    expect(w.status).toBe(201);
    expect(((await w.json()) as { comment: { tenant_id: string } }).comment.tenant_id).toBe(A.id);
    expect((await say(R)).status).toBe(403);
  });

  it("the child's validation rules bind HQ's update", async () => {
    const id = await create(UA, A, 'a-ruled');
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${MEM}, 'name', 'maxLength', ${JSON.stringify({ value: 5 })}::jsonb,
                      'A: at most 5', TRUE, ${A.id}::uuid)`.execute(db);
    invalidateRulesCache(MEM);
    try {
      const patch = async (n: number) =>
        (await call(W, HQ, 'PATCH', `/api/data/${MEM}/${id}`, { name: 'x'.repeat(n) })).status;
      expect({ within: await patch(4), past: await patch(9) }).toEqual({ within: 200, past: 422 });
      expect((await stored(id))?.name).toBe('xxxx');
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${MEM}`.execute(db);
      invalidateRulesCache(MEM);
    }
  });

  it("the child's transition rules bind HQ's update, the row locked in the child's unit", async () => {
    const id = await create(UA, A, 'm');
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${MEM}, 'name', 'transition',
                      ${JSON.stringify({ expression: 'value >= previous' })}::jsonb,
                      'A: names only move forward', TRUE, ${A.id}::uuid)`.execute(db);
    invalidateRulesCache(MEM);
    try {
      const patch = async (name: string) =>
        (await call(W, HQ, 'PATCH', `/api/data/${MEM}/${id}`, { name })).status;
      expect({ back: await patch('a'), forward: await patch('z') }).toEqual({
        back: 422,
        forward: 200,
      });
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${MEM}`.execute(db);
      invalidateRulesCache(MEM);
    }
  });

  it("releases the file a child's row owned in the child's unit", async () => {
    const file = await asTenant(db, A.id, async (trx) => {
      const r = await storeFile(
        trx,
        {
          tenantId: A.id,
          principalId: UA.userId,
          author: UA.userId,
          apiKeyRow: null,
          seesAll: false,
        },
        { name: 'doc.txt', bytes: new Uint8Array(5).fill(7) },
      );
      if (!('file' in r)) throw new Error(`fixture refused: ${r.body.error}`);
      return r.file.id;
    });
    const res = await call(UA, A, 'POST', `/api/data/${MEM}`, {
      name: 'a-doc',
      doc: { id: file, name: 'doc.txt' },
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const held = () =>
      asEveryTenant(db, (trx) =>
        trx.selectFrom('zv_media_files').select('id').where('id', '=', file).executeTakeFirst(),
      );
    expect(await held()).toBeDefined();
    expect((await call(W, HQ, 'PATCH', `/api/data/${MEM}/${id}`, { doc: null })).status).toBe(200);
    expect(await held()).toBeUndefined();

    // HQ's own file cannot become A's row's: A's release would never find it.
    const hqFile = await asTenant(db, HQ.id, async (trx) => {
      const r = await storeFile(
        trx,
        {
          tenantId: HQ.id,
          principalId: W.userId,
          author: W.userId,
          apiKeyRow: null,
          seesAll: false,
        },
        { name: 'hq.txt', bytes: new Uint8Array(3).fill(1) },
      );
      if (!('file' in r)) throw new Error(`fixture refused: ${r.body.error}`);
      return r.file.id;
    });
    const claim = await call(W, HQ, 'PATCH', `/api/data/${MEM}/${id}`, {
      doc: { id: hqFile, name: 'hq.txt' },
    });
    expect(claim.status).toBe(403);
    expect(JSON.stringify(await claim.json())).toContain('file_not_claimable');
  });

  it('a reader without write scope, a self writer and a unit outside the subtree are refused as before', async () => {
    const a = await create(UA, A, 'a-kept');
    const s = await create(US, S, 's-kept');
    const status = async (u: Member, method: string, id: string) =>
      (
        await call(
          u,
          HQ,
          method,
          `/api/data/${MEM}/${id}`,
          method === 'PATCH' ? { name: 'nope' } : undefined,
        )
      ).status;
    expect({
      readerPatch: await status(R, 'PATCH', a),
      readerDelete: await status(R, 'DELETE', a),
      selfPatch: await status(SELF, 'PATCH', a),
      selfDelete: await status(SELF, 'DELETE', a),
      outsidePatch: await status(WO, 'PATCH', s),
      outsideDelete: await status(WO, 'DELETE', s),
      noGrantPatch: await status(WN, 'PATCH', a),
      noGrantDelete: await status(WN, 'DELETE', a),
    }).toEqual({
      readerPatch: 404,
      readerDelete: 404,
      selfPatch: 404,
      selfDelete: 404,
      outsidePatch: 404,
      outsideDelete: 404,
      noGrantPatch: 403,
      noGrantDelete: 403,
    });
    expect(await stored(a)).toEqual({ name: 'a-kept', t: A.id });
    expect(await stored(s)).toEqual({ name: 's-kept', t: S.id });
    // An `org` reader writes HQ's subtree, not the org.
    expect((await call(WO, HQ, 'PATCH', `/api/data/${MEM}/${a}`, { name: 'wo' })).status).toBe(200);
  });

  it('bulk: rows of several units each written in their own unit; one outside refuses the batch', async () => {
    const h = await create(W, HQ, 'h-bulk');
    const a = await create(UA, A, 'a-bulk');
    const b = await create(UB, B, 'b-bulk');
    const up = await call(W, HQ, 'PATCH', `/api/data/${MEM}/bulk`, {
      records: [
        { id: h, name: 'h2' },
        { id: a, name: 'a2' },
        { id: b, name: 'b2' },
      ],
    });
    expect(up.status).toBe(200);
    expect([await stored(h), await stored(a), await stored(b)]).toEqual([
      { name: 'h2', t: HQ.id },
      { name: 'a2', t: A.id },
      { name: 'b2', t: B.id },
    ]);
    expect((await revisions(b)).at(-1)).toEqual({ action: 'update', t: B.id, actor: HQ.id });
    expect((await revisions(h)).at(-1)).toEqual({ action: 'update', t: HQ.id, actor: null });

    // S is visible to WO and outside what it writes: the batch is refused whole.
    const s = await create(US, S, 's-bulk');
    const mixed = await call(WO, HQ, 'PATCH', `/api/data/${MEM}/bulk`, {
      records: [
        { id: a, name: 'a3' },
        { id: s, name: 's3' },
      ],
    });
    expect(mixed.status).not.toBe(200);
    expect([(await stored(a))?.name, (await stored(s))?.name]).toEqual(['a2', 's-bulk']);

    // A bulk delete naming a row the caller reads but does not write is refused
    // whole, and says so: nothing is answered deleted that is still there.
    for (const [who, ids] of [
      [WO, [a, s]],
      [R, [a]],
    ] as const) {
      const refused = await call(who, HQ, 'DELETE', `/api/data/${MEM}/bulk`, { ids });
      expect(refused.status).toBe(422);
    }
    expect([await stored(a), await stored(s)].map((r) => r?.name)).toEqual(['a2', 's-bulk']);

    const del = await call(W, HQ, 'DELETE', `/api/data/${MEM}/bulk`, { ids: [h, a, b] });
    expect(del.status).toBe(200);
    expect([await stored(h), await stored(a), await stored(b)]).toEqual([null, null, null]);
    expect((await revisions(a)).at(-1)).toEqual({ action: 'delete', t: A.id, actor: HQ.id });
    expect((await revisions(h)).at(-1)).toEqual({ action: 'delete', t: HQ.id, actor: null });
  });

  // Slice 7c: an insert names its target unit in `tenant_id`.
  it("inserts into a child's unit: the row, its history and its seal there, HQ the writer", async () => {
    const res = await call(W, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'into-a',
      note: 'sealed-for-a',
      tenant_id: A.id,
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    expect(await stored(id)).toEqual({ name: 'into-a', t: A.id });
    expect(await revisions(id)).toEqual([{ action: 'create', t: A.id, actor: HQ.id }]);
    // Sealed to A: A's own member reads the value HQ wrote.
    const read = await call(UA, A, 'GET', `/api/data/${MEM}/${id}`);
    expect(read.status).toBe(200);
    expect(((await read.json()) as { note: string }).note).toBe('sealed-for-a');
    // Naming the own unit, or none, is the insert it always was.
    for (const body of [{ name: 'own-named', tenant_id: HQ.id }, { name: 'own-unnamed' }]) {
      const own = await call(W, HQ, 'POST', `/api/data/${MEM}`, body);
      expect(own.status).toBe(201);
      const ownId = ((await own.json()) as { id: string }).id;
      expect(await stored(ownId)).toEqual({ name: body.name, t: HQ.id });
      expect(await revisions(ownId)).toEqual([{ action: 'create', t: HQ.id, actor: null }]);
    }
    // A uuid in upper case names the same unit, as Postgres reads it.
    const upper = await call(W, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'into-a-upper',
      tenant_id: A.id.toUpperCase(),
    });
    expect(upper.status).toBe(201);
    const upperId = ((await upper.json()) as { id: string }).id;
    expect(await stored(upperId)).toEqual({ name: 'into-a-upper', t: A.id });
  });

  it("the target unit's validation rules bind the insert, not the writer's", async () => {
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${MEM}, 'name', 'maxLength', ${JSON.stringify({ value: 5 })}::jsonb,
                      'A: at most 5', TRUE, ${A.id}::uuid)`.execute(db);
    invalidateRulesCache(MEM);
    try {
      const post = async (name: string, t?: Unit) =>
        (
          await call(W, HQ, 'POST', `/api/data/${MEM}`, {
            name,
            ...(t ? { tenant_id: t.id } : {}),
          })
        ).status;
      expect({
        aShort: await post('ok-a', A),
        aLong: await post('too-long-for-a', A),
        hqLong: await post('long-is-fine-in-hq'),
      }).toEqual({ aShort: 201, aLong: 422, hqLong: 201 });
      expect(await named('too-long-for-a')).toEqual([]);
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${MEM}`.execute(db);
      invalidateRulesCache(MEM);
    }
  });

  it('an insert naming a unit outside the write set is refused, whoever asks', async () => {
    const post = async (u: Member, name: string, t: string) =>
      (await call(u, HQ, 'POST', `/api/data/${MEM}`, { name, tenant_id: t })).status;
    expect({
      sibling: await post(WO, 'ins-sibling', S.id),
      ancestor: await post(W, 'ins-ancestor', ROOT.id),
      unknown: await post(W, 'ins-unknown', crypto.randomUUID()),
      noGrant: await post(WN, 'ins-nogrant', A.id),
      lapsed: await post(LAPSED, 'ins-lapsed', A.id),
    }).toEqual({ sibling: 403, ancestor: 403, unknown: 403, noGrant: 403, lapsed: 403 });
    for (const n of ['ins-sibling', 'ins-ancestor', 'ins-unknown', 'ins-nogrant', 'ins-lapsed']) {
      expect(await named(n)).toEqual([]);
    }
    // Without write scope too (owner 2026-12-12): never moved to the own unit.
    expect({
      reader: await post(R, 'ins-reader', A.id),
      self: await post(SELF, 'ins-self', A.id),
      selfOwn: await post(SELF, 'ins-self-own', HQ.id.toUpperCase()),
    }).toEqual({ reader: 403, self: 403, selfOwn: 201 });
    expect([
      await named('ins-reader'),
      await named('ins-self'),
      await named('ins-self-own'),
    ]).toEqual([[], [], [HQ.id]]);
  });

  it('a writeReach "tree" collection: the tree grants no insert target, write scope does', async () => {
    const post = async (u: Member, name: string, t: Unit) => {
      const res = await call(u, HQ, 'POST', `/api/data/${TREE}`, { name, tenant_id: t.id });
      const id = res.status === 201 ? ((await res.json()) as { id: string }).id : null;
      return { status: res.status, row: id ? await stored(id, TREE) : null };
    };
    expect(await post(SELF, 'tree-self', S)).toEqual({ status: 403, row: null });
    expect(await post(W, 'tree-child', A)).toEqual({
      status: 201,
      row: { name: 'tree-child', t: A.id },
    });
    expect((await post(W, 'tree-sibling', S)).status).toBe(403);
  });

  it("a file of the writer's unit cannot be owned by a row inserted into a child's unit", async () => {
    const hqFile = await asTenant(db, HQ.id, async (trx) => {
      const r = await storeFile(
        trx,
        {
          tenantId: HQ.id,
          principalId: W.userId,
          author: W.userId,
          apiKeyRow: null,
          seesAll: false,
        },
        { name: 'hq2.txt', bytes: new Uint8Array(3).fill(2) },
      );
      if (!('file' in r)) throw new Error(`fixture refused: ${r.body.error}`);
      return r.file.id;
    });
    const res = await call(W, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'a-with-hq-file',
      tenant_id: A.id,
      doc: { id: hqFile, name: 'hq2.txt' },
    });
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain('file_not_claimable');
    expect(await named('a-with-hq-file')).toEqual([]);
  });

  it('bulk insert: rows of several units each in its own; one outside refuses the batch', async () => {
    const res = await call(W, HQ, 'POST', `/api/data/${MEM}/bulk`, {
      records: [
        { name: 'bi-h' },
        { name: 'bi-a', tenant_id: A.id, note: 'bulk-sealed-a' },
        { name: 'bi-b', tenant_id: B.id },
      ],
    });
    expect(res.status).toBe(201);
    const ids = ((await res.json()) as { records: { id: string }[] }).records.map((r) => r.id);
    expect(await Promise.all(ids.map((id) => stored(id)))).toEqual([
      { name: 'bi-h', t: HQ.id },
      { name: 'bi-a', t: A.id },
      { name: 'bi-b', t: B.id },
    ]);
    expect(await revisions(ids[1]!)).toEqual([{ action: 'create', t: A.id, actor: HQ.id }]);
    expect(await revisions(ids[0]!)).toEqual([{ action: 'create', t: HQ.id, actor: null }]);
    const read = await call(UA, A, 'GET', `/api/data/${MEM}/${ids[1]}`);
    expect(((await read.json()) as { note: string }).note).toBe('bulk-sealed-a');

    const mixed = await call(WO, HQ, 'POST', `/api/data/${MEM}/bulk`, {
      records: [
        { name: 'bm-a', tenant_id: A.id },
        { name: 'bm-s', tenant_id: S.id },
      ],
    });
    expect(mixed.status).toBe(422);
    expect(JSON.stringify(await mixed.json())).toContain('/records/1/tenant_id');
    expect([await named('bm-a'), await named('bm-s')]).toEqual([[], []]);
  });
  it('a write-only subtree writer (no read grant) updates and deletes in the child unit too', async () => {
    const id = await create(UA, A, 'ww-row');
    const p = await call(WW, HQ, 'PATCH', `/api/data/${MEM}/${id}`, { name: 'ww-edit' });
    expect(p.status).toBe(200);
    // No read grant: the answer names the row only.
    expect(await p.json()).toEqual({ success: true, id });
    expect(await stored(id)).toEqual({ name: 'ww-edit', t: A.id });
    expect((await revisions(id)).at(-1)).toEqual({ action: 'update', t: A.id, actor: HQ.id });
    const del = await call(WW, HQ, 'DELETE', `/api/data/${MEM}/${id}`);
    expect(del.status).toBe(200);
    expect(await stored(id)).toBeNull();
    expect((await revisions(id)).at(-1)).toEqual({ action: 'delete', t: A.id, actor: HQ.id });
  });

  type SyncResult = { recordId: string; status: string; error?: string; errors?: unknown[] };
  const push = async (u: Member, operations: Record<string, unknown>[]) => {
    const res = await call(u, HQ, 'POST', '/api/sync/push', {
      operations: operations.map((op) => ({ collection: MEM, ...op })),
    });
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as { results: SyncResult[] };
    return Object.fromEntries(
      results.map(({ serverVersion: _, ...r }: SyncResult & { serverVersion?: number }) => [
        r.recordId,
        r,
      ]),
    );
  };

  it("sync push updates and deletes a child's row in the child's unit, HQ the writer", async () => {
    const id = await create(UA, A, 'sync-a');
    const own = await create(W, HQ, 'sync-h');
    expect(
      await push(W, [
        { recordId: id, operation: 'update', payload: { name: 'sync-edit', note: 'sync-sealed' } },
        { recordId: own, operation: 'update', payload: { name: 'sync-own' } },
      ]),
    ).toEqual({
      [id]: { recordId: id, status: 'ok' },
      [own]: { recordId: own, status: 'ok' },
    });
    expect(await stored(id)).toEqual({ name: 'sync-edit', t: A.id });
    expect((await revisions(id)).at(-1)).toEqual({ action: 'update', t: A.id, actor: HQ.id });
    expect((await revisions(own)).at(-1)).toEqual({ action: 'update', t: HQ.id, actor: null });
    // Sealed to the row's unit: A's own member reads the value HQ pushed.
    const read = await call(UA, A, 'GET', `/api/data/${MEM}/${id}`);
    expect(((await read.json()) as { note: string }).note).toBe('sync-sealed');

    expect(await push(W, [{ recordId: id, operation: 'delete' }])).toEqual({
      [id]: { recordId: id, status: 'ok' },
    });
    expect(await stored(id)).toBeNull();
    expect((await revisions(id)).at(-1)).toEqual({ action: 'delete', t: A.id, actor: HQ.id });

    // A writer without a read grant: the same, inside the engine's read window.
    const ww = await create(UA, A, 'sync-ww');
    expect(
      await push(WW, [{ recordId: ww, operation: 'update', payload: { name: 'sync-ww-edit' } }]),
    ).toEqual({ [ww]: { recordId: ww, status: 'ok' } });
    expect(await stored(ww)).toEqual({ name: 'sync-ww-edit', t: A.id });
    expect(await push(WW, [{ recordId: ww, operation: 'delete' }])).toEqual({
      [ww]: { recordId: ww, status: 'ok' },
    });
    expect(await stored(ww)).toBeNull();
  });

  it("sync push delete of a child's row releases the file it owned in the child's unit", async () => {
    const file = await asTenant(db, A.id, async (trx) => {
      const r = await storeFile(
        trx,
        {
          tenantId: A.id,
          principalId: UA.userId,
          author: UA.userId,
          apiKeyRow: null,
          seesAll: false,
        },
        { name: 'sync-doc.txt', bytes: new Uint8Array(5).fill(7) },
      );
      if (!('file' in r)) throw new Error(`fixture refused: ${r.body.error}`);
      return r.file.id;
    });
    const res = await call(UA, A, 'POST', `/api/data/${MEM}`, {
      name: 'a-sync-doc',
      doc: { id: file, name: 'sync-doc.txt' },
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const held = () =>
      asEveryTenant(db, (trx) =>
        trx.selectFrom('zv_media_files').select('id').where('id', '=', file).executeTakeFirst(),
      );
    expect(await held()).toBeDefined();
    expect(await push(W, [{ recordId: id, operation: 'delete' }])).toEqual({
      [id]: { recordId: id, status: 'ok' },
    });
    expect(await held()).toBeUndefined();
  });

  it('sync push: a unit outside the write set, a reader and a self writer are refused per operation', async () => {
    const a = await create(UA, A, 'sync-kept');
    const s = await create(US, S, 'sync-s-kept');
    const refused = { status: 'error', error: 'row_level_security_violation' };
    for (const operation of ['update', 'delete']) {
      const payload = { name: 'nope' };
      // The sibling, read by an `org` reader who writes HQ's subtree only.
      expect(await push(WO, [{ recordId: s, operation, payload }])).toEqual({
        [s]: { recordId: s, ...refused },
      });
      // A `subtree` reader who writes `self`: the row is seen, the write refused.
      expect(await push(R, [{ recordId: a, operation, payload }])).toEqual({
        [a]: { recordId: a, ...refused },
      });
      // A plain HQ member does not see A's row at all.
      expect(await push(SELF, [{ recordId: a, operation, payload }])).toEqual({
        [a]: { recordId: a, status: 'conflict' },
      });
    }
    expect(await stored(a)).toEqual({ name: 'sync-kept', t: A.id });
    expect(await stored(s)).toEqual({ name: 'sync-s-kept', t: S.id });
  });

  it('sync push create: a named unit of the write set is written there, any other is refused', async () => {
    const id = () => crypto.randomUUID();
    const [inA, own, ownNamed, sib, root, selfA, selfOwn] = [
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
      id(),
    ];
    const notWritable = (i: number) => ({
      status: 'error',
      error: expect.stringContaining('not a unit you write data in'),
      errors: [
        expect.objectContaining({
          pointer: `/operations/${i}/payload/tenant_id`,
          code: 'unit_not_writable',
        }),
      ],
    });
    expect(
      await push(WO, [
        {
          recordId: inA,
          operation: 'create',
          payload: { name: 'sc-a', note: 'sc-sealed', tenant_id: A.id.toUpperCase() },
        },
        { recordId: own, operation: 'create', payload: { name: 'sc-own' } },
        {
          recordId: ownNamed,
          operation: 'create',
          payload: { name: 'sc-own-named', tenant_id: HQ.id },
        },
        { recordId: sib, operation: 'create', payload: { name: 'sc-sib', tenant_id: S.id } },
        { recordId: root, operation: 'create', payload: { name: 'sc-root', tenant_id: ROOT.id } },
      ]),
    ).toEqual({
      [inA]: { recordId: inA, status: 'ok' },
      [own]: { recordId: own, status: 'ok' },
      [ownNamed]: { recordId: ownNamed, status: 'ok' },
      [sib]: { recordId: sib, ...notWritable(3) },
      [root]: { recordId: root, ...notWritable(4) },
    });
    expect(await stored(inA)).toEqual({ name: 'sc-a', t: A.id });
    expect(await revisions(inA)).toEqual([{ action: 'create', t: A.id, actor: HQ.id }]);
    expect(await stored(own)).toEqual({ name: 'sc-own', t: HQ.id });
    expect(await revisions(own)).toEqual([{ action: 'create', t: HQ.id, actor: null }]);
    expect(await stored(ownNamed)).toEqual({ name: 'sc-own-named', t: HQ.id });
    expect([await stored(sib), await stored(root)]).toEqual([null, null]);
    const read = await call(UA, A, 'GET', `/api/data/${MEM}/${inA}`);
    expect(((await read.json()) as { note: string }).note).toBe('sc-sealed');

    // Without write scope (owner 2026-12-12): refused, never moved to the own unit.
    expect(
      await push(SELF, [
        { recordId: selfA, operation: 'create', payload: { name: 'sc-self-a', tenant_id: A.id } },
        {
          recordId: selfOwn,
          operation: 'create',
          payload: { name: 'sc-self-own', tenant_id: HQ.id },
        },
      ]),
    ).toEqual({
      [selfA]: { recordId: selfA, ...notWritable(0) },
      [selfOwn]: { recordId: selfOwn, status: 'ok' },
    });
    expect([await stored(selfA), await stored(selfOwn)]).toEqual([
      null,
      { name: 'sc-self-own', t: HQ.id },
    ]);
  });

  it("sync push create into a child's unit is bound by the child's validation rules", async () => {
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${MEM}, 'name', 'maxLength', ${JSON.stringify({ value: 5 })}::jsonb,
                      'A: at most 5', TRUE, ${A.id}::uuid)`.execute(db);
    invalidateRulesCache(MEM);
    try {
      const [long, short, inHq] = [0, 0, 0].map(() => crypto.randomUUID());
      const out = await push(W, [
        {
          recordId: long,
          operation: 'create',
          payload: { name: 'sync-too-long', tenant_id: A.id },
        },
        { recordId: short, operation: 'create', payload: { name: 'sy-ok', tenant_id: A.id } },
        { recordId: inHq, operation: 'create', payload: { name: 'sync-too-long' } },
      ]);
      expect(out[long]).toEqual({
        recordId: long,
        status: 'error',
        error: expect.any(String),
        errors: [expect.objectContaining({ pointer: '/operations/0/payload/name' })],
      });
      expect([out[short]?.status, out[inHq]?.status]).toEqual(['ok', 'ok']);
      expect(await stored(long)).toBeNull();
      expect(await stored(short)).toEqual({ name: 'sy-ok', t: A.id });
      expect(await stored(inHq)).toEqual({ name: 'sync-too-long', t: HQ.id });
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${MEM}`.execute(db);
      invalidateRulesCache(MEM);
    }
  });

  it("sync push: a create the database refuses spares its own batch and the other unit's", async () => {
    const [h1, h2, a1, a2] = [0, 0, 0, 0].map(() => crypto.randomUUID());
    const code = `dup-${SFX}`;
    // HQ's batch is one INSERT whose two rows share a unique value: it fails in
    // its own savepoint and is run again row by row, so the first lands and the
    // second is refused; A's batch, after it, still lands.
    const out = await push(W, [
      { collection: UNQ, recordId: h1, operation: 'create', payload: { code } },
      { collection: UNQ, recordId: h2, operation: 'create', payload: { code } },
      {
        collection: UNQ,
        recordId: a1,
        operation: 'create',
        payload: { code: `a1-${SFX}`, tenant_id: A.id },
      },
      {
        collection: UNQ,
        recordId: a2,
        operation: 'create',
        payload: { code: `a2-${SFX}`, tenant_id: A.id },
      },
    ]);
    expect(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.status]))).toEqual({
      [h1]: 'ok',
      [h2]: 'error',
      [a1]: 'ok',
      [a2]: 'ok',
    });
    const units = await asEveryTenant(db, (trx) =>
      sql<{ id: string; t: string }>`
        SELECT id::text AS id, tenant_id::text AS t FROM ${sql.table(`zvd_${UNQ}`)}
         WHERE id = ANY(${[h1, h2, a1, a2]}::uuid[]) ORDER BY code`.execute(trx),
    );
    expect(units.rows).toEqual([
      { id: a1, t: A.id },
      { id: a2, t: A.id },
      { id: h1, t: HQ.id },
    ]);
  });

  it('sync push: one batch mixing units, creates, updates and deletes', async () => {
    const a = await create(UA, A, 'mix-a');
    const b = await create(UB, B, 'mix-b');
    const taken = await create(UA, A, 'mix-taken');
    const [cA, cB, cH, cS] = [0, 0, 0, 0].map(() => crypto.randomUUID());
    const out = await push(W, [
      { recordId: cA, operation: 'create', payload: { name: 'mix-ca', tenant_id: A.id } },
      { recordId: cH, operation: 'create', payload: { name: 'mix-ch' } },
      { recordId: cS, operation: 'create', payload: { name: 'mix-cs', tenant_id: S.id } },
      // An id already taken in A: that row is a conflict, A's other row lands.
      { recordId: taken, operation: 'create', payload: { name: 'mix-dup', tenant_id: A.id } },
      { recordId: cB, operation: 'create', payload: { name: 'mix-cb', tenant_id: B.id } },
      { recordId: a, operation: 'update', payload: { name: 'mix-a-edit' } },
      { recordId: b, operation: 'delete' },
    ]);
    expect(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.status]))).toEqual({
      [cA]: 'ok',
      [cH]: 'ok',
      [cS]: 'error',
      [taken]: 'conflict',
      [cB]: 'ok',
      [a]: 'ok',
      [b]: 'ok',
    });
    expect(await Promise.all([cA, cH, cS, cB, a, b, taken].map((x) => stored(x)))).toEqual([
      { name: 'mix-ca', t: A.id },
      { name: 'mix-ch', t: HQ.id },
      null,
      { name: 'mix-cb', t: B.id },
      { name: 'mix-a-edit', t: A.id },
      null,
      { name: 'mix-taken', t: A.id },
    ]);
    expect((await revisions(cB)).at(-1)).toEqual({ action: 'create', t: B.id, actor: HQ.id });
    expect((await revisions(b)).at(-1)).toEqual({ action: 'delete', t: B.id, actor: HQ.id });
  });

  // An upload through `/api/storage/upload`, naming its unit in `tenant_id` when given.
  const upload = (u: Member, t: Unit, name: string, size: number, target?: string) => {
    const form = new FormData();
    form.append('file', new File([new Uint8Array(size).fill(65)], name, { type: 'text/plain' }));
    if (target !== undefined) form.append('tenant_id', target);
    return app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug },
      body: form,
    });
  };
  const uploaded = async (res: Response) => {
    expect(res.status).toBe(201);
    return ((await res.json()) as { file: { id: string } }).file.id;
  };
  const fileRow = (id: string) =>
    asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select(['tenant_id', 'created_by'])
        .where('id', '=', id)
        .executeTakeFirst(),
    );
  const visibilityOf = async (id: string) =>
    (
      await asEveryTenant(db, (trx) =>
        trx
          .selectFrom('zv_media_files')
          .select('visibility')
          .where('id', '=', id)
          .executeTakeFirst(),
      )
    )?.visibility;
  const usedBytes = (t: Unit, userId: string) =>
    asEveryTenant(db, (trx) =>
      sql<{ n: string }>`SELECT zveltio_media_used_bytes(${t.id}::uuid, ${userId}) AS n`.execute(
        trx,
      ),
    ).then((r) => Number(r.rows[0]?.n));

  it('an upload names its unit in the query too; form and query disagreeing is refused', async () => {
    const viaQuery = (query: string, form?: string) => {
      const body = new FormData();
      body.append('file', new File([new Uint8Array(2).fill(65)], 'q.txt', { type: 'text/plain' }));
      if (form !== undefined) body.append('tenant_id', form);
      return app.request(`/api/storage/upload?tenant_id=${query}`, {
        method: 'POST',
        headers: { cookie: W.cookie, 'x-tenant-slug': HQ.slug },
        body,
      });
    };
    const file = await uploaded(await viaQuery(A.id));
    expect((await fileRow(file))?.tenant_id).toBe(A.id);
    expect((await viaQuery(S.id)).status).toBe(403);
    expect((await viaQuery(S.id, A.id)).status).toBe(400);
    expect((await viaQuery(A.id.toUpperCase(), A.id)).status).toBe(201);
  });

  it("uploads into a child's unit: the file and its bytes there, a child's row owns it", async () => {
    const [aBefore, hqBefore] = [await usedBytes(A, W.userId), await usedBytes(HQ, W.userId)];
    const file = await uploaded(await upload(W, HQ, 'into-a.txt', 7, A.id));
    expect(await fileRow(file)).toEqual({ tenant_id: A.id, created_by: W.userId });
    expect([await usedBytes(A, W.userId), await usedBytes(HQ, W.userId)]).toEqual([
      aBefore + 7,
      hqBefore,
    ]);

    // A new row of A, and an existing one, own a file of A.
    const res = await call(W, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'a-owns-upload',
      tenant_id: A.id,
      doc: { id: file, name: 'into-a.txt' },
    });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const second = await uploaded(await upload(W, HQ, 'into-a-2.txt', 3, A.id.toUpperCase()));
    expect((await fileRow(second))?.tenant_id).toBe(A.id);
    const existing = await create(UA, A, 'a-existing');
    expect(
      (
        await call(W, HQ, 'PATCH', `/api/data/${MEM}/${existing}`, {
          doc: { id: second, name: 'into-a-2.txt' },
        })
      ).status,
    ).toBe(200);

    // Released in A when the row goes.
    expect((await call(W, HQ, 'DELETE', `/api/data/${MEM}/${id}`)).status).toBe(200);
    expect(await fileRow(file)).toBeUndefined();
    expect((await call(UA, A, 'DELETE', `/api/data/${MEM}/${existing}`)).status).toBe(200);
    expect(await fileRow(second)).toBeUndefined();

    // A file of B is not one of A's: a claim never moves a file across units.
    const inB = await uploaded(await upload(W, HQ, 'into-b.txt', 2, B.id));
    expect((await fileRow(inB))?.tenant_id).toBe(B.id);
    const across = await call(W, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'a-with-b-file',
      tenant_id: A.id,
      doc: { id: inB, name: 'into-b.txt' },
    });
    expect(across.status).toBe(403);
    expect(JSON.stringify(await across.json())).toContain('file_not_claimable');
    // Nor is A's member's own file of A, which HQ's writer could not delete.
    const theirs = await uploaded(await upload(UA, A, 'ua.txt', 2));
    const notMine = await call(W, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'a-with-ua-file',
      tenant_id: A.id,
      doc: { id: theirs, name: 'ua.txt' },
    });
    expect(notMine.status).toBe(403);
    expect(await named('a-with-b-file')).toEqual([]);
    expect(await named('a-with-ua-file')).toEqual([]);
  });

  it('an upload naming a unit outside the write set is refused, whoever asks; nothing stored', async () => {
    const objects = async () =>
      (await readdir(localRoot(), { recursive: true }).catch(() => [] as string[])).length;
    const before = await objects();
    const refused = [
      await upload(W, HQ, `refused-${SFX}-sibling.txt`, 4, S.id),
      await upload(W, HQ, `refused-${SFX}-root.txt`, 4, ROOT.id),
      await upload(SELF, HQ, `refused-${SFX}-self.txt`, 4, A.id),
      await upload(R, HQ, `refused-${SFX}-reader.txt`, 4, A.id),
      await upload(W, HQ, `refused-${SFX}-garbage.txt`, 4, 'not-a-unit'),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).toContain('unit_not_writable');
    }
    expect(await objects()).toBe(before);
    const names = await asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select('id')
        .where('original_name', 'like', `refused-${SFX}-%`)
        .execute(),
    );
    expect(names).toEqual([]);

    // Naming the own unit, or none (an empty field included), is the upload it always was.
    for (const [u, target] of [
      [SELF, undefined],
      [SELF, HQ.id],
      [W, ''],
      [W, HQ.id.toUpperCase()],
    ] as const) {
      const file = await uploaded(await upload(u, HQ, 'own.txt', 2, target));
      expect(await fileRow(file)).toEqual({ tenant_id: HQ.id, created_by: u.userId });
    }
    // The count above sees the store: a stored upload adds to it.
    expect(await objects()).toBeGreaterThan(before);
  });

  it("the quota counts the target unit's bytes, not the writer's unit's", async () => {
    await asTenant(db, HQ.id, (trx) =>
      storeFile(
        trx,
        {
          tenantId: HQ.id,
          principalId: WQ.userId,
          author: WQ.userId,
          apiKeyRow: null,
          seesAll: false,
        },
        { name: 'hq-fill.txt', bytes: new Uint8Array(8).fill(3) },
      ),
    );
    await sql`INSERT INTO zv_storage_quotas (user_id, quota_bytes, used_bytes)
              VALUES (${WQ.userId}, 10, 0)`.execute(db);
    // HQ holds 8 of WQ's 10 bytes; A holds none.
    expect((await upload(WQ, HQ, 'q-hq.txt', 6)).status).toBe(413);
    const inA = await uploaded(await upload(WQ, HQ, 'q-a.txt', 6, A.id));
    expect((await fileRow(inA))?.tenant_id).toBe(A.id);
    expect((await upload(WQ, HQ, 'q-a-2.txt', 6, A.id)).status).toBe(413);
  });

  it("lists, reads and deletes its own upload in a child's unit; outside the set refused", async () => {
    const f = await uploaded(await upload(W, HQ, 'loose-in-a.txt', 3, A.id));
    // A's media library is not HQ's to list: A's member's shared file stays out.
    const shared = await uploaded(await upload(UA, A, 'ua-shared.txt', 2));
    expect(
      (
        await app.request(`/api/storage/${shared}`, {
          method: 'PATCH',
          headers: {
            cookie: UA.cookie,
            'x-tenant-slug': A.slug,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ visibility: 'tenant' }),
        })
      ).status,
    ).toBe(200);
    const get = (u: Member, path: string) => call(u, HQ, 'GET', path);
    const listed = async (u: Member, q: string) => {
      const res = await get(u, `/api/storage${q}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { files: { id: string }[] }).files.map((x) => x.id);
    };
    const inA = await listed(W, `?tenant_id=${A.id}`);
    expect(inA).toContain(f);
    expect(inA).not.toContain(shared);
    expect(await listed(W, '')).not.toContain(f);
    expect((await get(W, `/api/storage/${f}?tenant_id=${A.id}`)).status).toBe(200);
    expect((await get(W, `/api/storage/${f}`)).status).toBe(404);
    expect((await get(W, `/api/storage/${shared}?tenant_id=${A.id}`)).status).toBe(404);

    const refused = [
      await get(W, `/api/storage?tenant_id=${S.id}`),
      await get(W, `/api/storage/${f}?tenant_id=${S.id}`),
      await call(W, HQ, 'DELETE', `/api/storage/${f}?tenant_id=${S.id}`),
      await get(SELF, `/api/storage?tenant_id=${A.id}`),
      await call(SELF, HQ, 'DELETE', `/api/storage/${f}?tenant_id=${A.id}`),
      await call(R, HQ, 'DELETE', `/api/storage/${f}?tenant_id=${A.id}`),
      await call(W, HQ, 'PATCH', `/api/storage/${f}?tenant_id=${S.id}`, { visibility: 'tenant' }),
      await call(R, HQ, 'PATCH', `/api/storage/${f}?tenant_id=${A.id}`, { visibility: 'tenant' }),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).toContain('unit_not_writable');
    }
    // Not in HQ, so not found there; not theirs in A, so kept.
    expect((await call(W, HQ, 'DELETE', `/api/storage/${f}`)).status).toBe(404);
    expect((await call(W, HQ, 'DELETE', `/api/storage/${shared}?tenant_id=${A.id}`)).status).toBe(
      403,
    );
    expect(await fileRow(f)).toBeDefined();
    expect(await fileRow(shared)).toBeDefined();
    // Visibility follows the same rule as DELETE: own upload in A, named.
    const share = (id: string, q: string, visibility: string) =>
      call(W, HQ, 'PATCH', `/api/storage/${id}${q}`, { visibility });
    expect((await share(f, '', 'tenant')).status).toBe(404);
    expect((await share(shared, `?tenant_id=${A.id}`, 'personal')).status).toBe(403);
    expect(await visibilityOf(shared)).toBe('tenant');
    const before = await visibilityOf(f);
    const next = before === 'tenant' ? 'personal' : 'tenant';
    expect((await share(f, `?tenant_id=${A.id}`, next)).status).toBe(200);
    expect(await visibilityOf(f)).toBe(next);
    expect((await call(W, HQ, 'DELETE', `/api/storage/${f}?tenant_id=${A.id}`)).status).toBe(200);
    expect(await fileRow(f)).toBeUndefined();
  });

  it("an upload on a user's behalf cannot name a target unit", async () => {
    const form = new FormData();
    form.append('file', new File(['x'], `owner-${SFX}.txt`, { type: 'text/plain' }));
    form.append('owner', UA.userId);
    form.append('tenant_id', A.id);
    const res = await app.request('/api/storage/upload', {
      method: 'POST',
      headers: { cookie: ADM.cookie, 'x-tenant-slug': HQ.slug },
      body: form,
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; errors: { pointer: string }[] };
    expect(body.code).toBe('owner_with_target_unit');
    expect(body.errors[0]?.pointer).toBe('/owner');
    const kept = await asEveryTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select('id')
        .where('original_name', '=', `owner-${SFX}.txt`)
        .execute(),
    );
    expect(kept).toEqual([]);
  });

  it("HQ's tenant admin cannot hand a child's member's file to a row of the child", async () => {
    const theirs = await uploaded(await upload(UA, A, `ua-admin-${SFX}.txt`, 2));
    const res = await call(ADM, HQ, 'POST', `/api/data/${MEM}`, {
      name: 'adm-a-with-ua-file',
      tenant_id: A.id,
      doc: { id: theirs, name: 'ua.txt' },
    });
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain('file_not_claimable');
    expect(await named('adm-a-with-ua-file')).toEqual([]);
  });

  // `zv_media_files` is granted to `content/media` and `storage/cloud`, whose SQL
  // runs in the caller's own unit window. Its FOR ALL policy reads the visible
  // set; the RESTRICTIVE `tenant_own_node_update/delete` the boot reconcile puts
  // beside it keep a delete or a move of a file to the own unit, so only the
  // engine's write-unit window (`inWriteUnit`) reaches a child's file.
  it("SQL in HQ's window sees a child's file and can neither delete nor take it", async () => {
    const theirs = await uploaded(await upload(UA, A, `ua-sql-${SFX}.txt`, 2));
    const own = await uploaded(await upload(W, HQ, `w-sql-in-a-${SFX}.txt`, 2, A.id));
    const inHq = (m: Member, filesAll: boolean, id: string) =>
      withTenantIsolation(
        HQ.id,
        async (trx) => {
          const n = async (q: ReturnType<typeof sql>) =>
            Number((await q.execute(trx)).numAffectedRows ?? 0n);
          const seen = await sql`SELECT 1 FROM zv_media_files WHERE id = ${id}::uuid`.execute(trx);
          return [
            seen.rows.length,
            await n(
              sql`UPDATE zv_media_files SET tenant_id = ${HQ.id}::uuid WHERE id = ${id}::uuid`,
            ),
            await n(sql`DELETE FROM zv_media_files WHERE id = ${id}::uuid`),
          ];
        },
        {
          userId: m.userId,
          identity: { userId: m.userId, email: '', role: '', roles: [], bypass: false, filesAll },
        },
      );
    // Read, not written: HQ's admin (every file of what it reads) and the
    // uploader W itself, whose write set holds A but whose window is HQ.
    expect(await inHq(RADM, true, theirs)).toEqual([1, 0, 0]);
    expect(await inHq(W, false, own)).toEqual([1, 0, 0]);
    expect((await fileRow(theirs))?.tenant_id).toBe(A.id);
    expect((await fileRow(own))?.tenant_id).toBe(A.id);
    // The engine's door: R is refused, W deletes its own file in A's window.
    expect((await call(R, HQ, 'DELETE', `/api/storage/${own}?tenant_id=${A.id}`)).status).toBe(403);
    expect((await call(W, HQ, 'DELETE', `/api/storage/${own}?tenant_id=${A.id}`)).status).toBe(200);
    expect(await fileRow(own)).toBeUndefined();
    // A's member deletes its own file in its own unit.
    expect((await call(UA, A, 'DELETE', `/api/storage/${theirs}`)).status).toBe(200);
    expect(await fileRow(theirs)).toBeUndefined();
  });

  it("a signed URL and a transform of its own upload in a child's unit; outside the set refused", async () => {
    const f = await uploaded(await upload(W, HQ, 'signed-in-a.txt', 4, A.id));
    // A's member's file, shared in A: still not HQ's to reach from there.
    const theirs = await uploaded(await upload(UA, A, `ua-signed-${SFX}.txt`, 2));
    await asTenant(db, A.id, (trx) =>
      sql`UPDATE zv_media_files SET visibility = 'tenant' WHERE id = ${theirs}::uuid`.execute(trx),
    );
    const get = (path: string) => call(W, HQ, 'GET', path);
    const res = await get(`/api/storage/${f}/signed-url?tenant_id=${A.id}`);
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const served = await app.request(url.replace(/^https?:\/\/[^/]+/, ''));
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('AAAA');
    // Found in A only when A is named; a text file is no image to transform.
    expect((await get(`/api/storage/${f}/transform?tenant_id=${A.id}&w=10`)).status).toBe(400);
    for (const path of [
      `/api/storage/${f}/signed-url`,
      `/api/storage/${f}/transform?w=10`,
      `/api/storage/${theirs}/signed-url?tenant_id=${A.id}`,
      `/api/storage/${theirs}/transform?tenant_id=${A.id}&w=10`,
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    for (const res of [
      await get(`/api/storage/${f}/signed-url?tenant_id=${S.id}`),
      await get(`/api/storage/${f}/transform?tenant_id=${S.id}&w=10`),
      await call(SELF, HQ, 'GET', `/api/storage/${f}/signed-url?tenant_id=${A.id}`),
    ]) {
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).toContain('unit_not_writable');
    }
  });
});
