/**
 * ADR 0102: a write that sets a relation asks that its writer may read the
 * target. The foreign key alone let a member who knew an id attach a record to
 * one they may not see, and told them whether the id exists.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { DDLManager, processInput } from '../../lib/data/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { extensionPrincipal, jobData } from '../../lib/extensions/jobs.js';
import { executeFlow } from '../../lib/flows/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/route-db.js';
import { engineEvents } from '../../lib/runtime/index.js';
import {
  createRlsPolicy,
  deleteRlsPolicy,
  entityAccessRegistry,
  getEnforcer,
  invalidateAllPermissionCaches,
  issuerRowIdentity,
  keyIssuerRowActor,
  publishApiKeyActor,
  rowActor,
  roleSubject,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import {
  asDefaultTenant,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const TAG = `${Date.now()}`.slice(-9);
/** The target. A member reads every row but the ones labelled `ghost`. */
const BOX = `ltr_box_${TAG}`;
/**
 * The source: `box` (reference), `parent` (m2o, itself), `tags` (m2m), `pals`
 * (m2m, itself) and `about` (m2a).
 */
const ITEM = `ltr_item_${TAG}`;
const UP = { id: crypto.randomUUID(), slug: `ltr-up-${TAG}` };
const DOWN = { id: crypto.randomUUID(), slug: `ltr-down-${TAG}` };
const REFUSED = 'references a record that does not exist.';
/** What a missing target of an `m2m` or `m2a` field answers, at its place in the list. */
const NONE = (collection: string) => `no record with this id exists in "${collection}"`;

type Body = Record<string, unknown>;
interface Member {
  cookie: string;
  userId: string;
}

const text = (name: string, extra: Body = {}) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
  ...extra,
});

/** A response as its caller sees it, apart from what names the request itself. */
async function answer(res: Response) {
  const headers = [...res.headers]
    .filter(([k]) => !/request-id|trace|ratelimit|^date$|server-timing|response-time/i.test(k))
    .sort();
  const body = (await res.text()).replace(/"(traceId|requestId)":"[^"]*"/g, '"$1":""');
  return JSON.stringify({ status: res.status, headers, body });
}

d('a new link needs a target its writer can read (ADR 0102)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member: Member;
  /** Creates and updates ITEM, reads neither ITEM nor BOX. */
  let blind: Member;
  /** Reads UP and, by its scope, DOWN. */
  let wide: Member;
  /** Reads UP alone. */
  let narrow: Member;
  /** Administers UP and reads UP alone. */
  let head: Member;
  let policy = '';
  let seen = '';
  let ghost = '';
  let below = '';
  /** The table that holds ITEM's `tags`. */
  let junction = '';

  const send = async (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
    slug?: string,
  ): Promise<Response> =>
    app.request(path, {
      method,
      headers: {
        cookie,
        'content-type': 'application/json',
        ...(slug ? { 'x-tenant-slug': slug } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const made = async (res: Response | Promise<Response>, status = 201): Promise<string> => {
    const r = await res;
    const body = (await r.json()) as { id: string };
    expect({ status: r.status, body }).toMatchObject({ status });
    return body.id;
  };
  const item = (body: Body, cookie = member.cookie) =>
    send(cookie, 'POST', `/api/data/${ITEM}`, body);
  const patch = (id: string, body: Body, cookie = member.cookie) =>
    send(cookie, 'PATCH', `/api/data/${ITEM}/${id}`, body);
  /** What the row holds, whoever may read it. */
  const stored = (id: string) =>
    asEveryTenant(db, (trx) =>
      sql<{
        name: string | null;
        box: string | null;
        parent: string | null;
        about: { collection: string; id: string }[] | null;
      }>`
        SELECT name, box::text AS box, parent::text AS parent, about
          FROM ${sql.table(`zvd_${ITEM}`)} WHERE id = ${id}`.execute(trx),
    ).then((r) => r.rows[0] ?? null);
  /** The targets of the row's `tags`, in link order. */
  const tagsOf = (id: string) =>
    asEveryTenant(db, (trx) =>
      sql<{ t: string }>`
        SELECT ${sql.id(`${BOX}_id`)}::text AS t FROM ${sql.table(junction)}
         WHERE ${sql.id(`${ITEM}_id`)} = ${id} ORDER BY created_at, id`.execute(trx),
    ).then((r) => r.rows.map((x) => x.t));
  const to = (id: string) => ({ collection: BOX, id });
  const named = (name: string) =>
    asEveryTenant(db, (trx) =>
      sql`SELECT 1 FROM ${sql.table(`zvd_${ITEM}`)} WHERE name = ${name}`.execute(trx),
    ).then((r) => r.rows.length);
  /** The unreadable target and a missing one get the same answer, which refuses. */
  const sameRefusal = async (
    write: (target: string) => Promise<Response>,
    status = 422,
    unreadable = ghost,
  ) => {
    const missing = await answer(await write(crypto.randomUUID()));
    const hidden = await answer(await write(unreadable));
    expect(hidden).toBe(missing);
    expect(hidden).toMatch(/references a record that does not exist|no record with this id/);
    expect(hidden).not.toContain(unreadable);
    expect(JSON.parse(hidden).status).toBe(status);
  };
  const push = (cookie: string, operations: Body[]) =>
    send(cookie, 'POST', '/api/sync/push', {
      operations: operations.map((op) => ({ collection: ITEM, ...op })),
    });
  /** The statements `run` sends that read `collection`, from its table or its view. */
  const reads = async (collection: string, run: () => Promise<unknown>): Promise<number> => {
    type Execute = (this: object, q: { sql?: string }) => Promise<unknown>;
    const probe = await db.getExecutor().provideConnection(async (c) => c);
    const proto = Object.getPrototypeOf(probe) as { executeQuery: Execute };
    const original = proto.executeQuery;
    let n = 0;
    proto.executeQuery = function (this: object, q: { sql?: string }) {
      if (new RegExp(`from "zv\\w_${collection}"`, 'i').test(q.sql ?? '')) n++;
      return original.call(this, q);
    };
    try {
      await run();
    } finally {
      proto.executeQuery = original;
    }
    return n;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    for (const [t, parent] of [
      [UP, null],
      [DOWN, UP.id],
    ] as const) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active', ${parent}::uuid)`.execute(
        db,
      );
    }
    await DDLManager.createCollection(db, { name: BOX, fields: [text('label')] } as never);
    await DDLManager.createCollection(db, {
      name: ITEM,
      fields: [
        text('name'),
        text('code', { unique: true }),
        {
          ...text('box'),
          type: 'reference',
          options: { related_collection: BOX, on_delete: 'SET NULL' },
        },
        {
          ...text('parent'),
          type: 'm2o',
          options: { related_collection: ITEM, on_delete: 'SET NULL' },
        },
        { ...text('tags'), type: 'm2m', options: { related_collection: BOX } },
        { ...text('pals'), type: 'm2m', options: { related_collection: ITEM } },
        { ...text('about'), type: 'm2a' },
      ],
    } as never);
    junction = String(
      (
        await sql<{ t: string }>`SELECT junction_table AS t FROM zvd_relations
          WHERE source_collection = ${ITEM} AND source_field = 'tags'`.execute(db)
      ).rows[0]!.t,
    );
    const all = ['read', 'create', 'update', 'delete'];
    const grants = [BOX, ITEM].map((collection) => ({ collection, actions: all }));
    member = await createMemberSession(app, db, { grants });
    blind = await createMemberSession(app, db, {
      grants: [{ collection: ITEM, actions: ['create', 'update'] }],
    });
    const enrol = async (t: typeof UP, scope: string, role = 'member') => {
      const rules = role === 'admin' ? [{ collection: 'admin', actions: ['*'] }] : [];
      const m = await createMemberSession(app, db, { grants: [...grants, ...rules] });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, ${role}, ${scope})`.execute(db);
      return m;
    };
    wide = await enrol(UP, 'subtree');
    narrow = await enrol(UP, 'self');
    head = await enrol(UP, 'self', 'admin');
    const down = await enrol(DOWN, 'self');
    seen = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'seen' }));
    ghost = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'ghost' }));
    below = await made(
      send(down.cookie, 'POST', `/api/data/${BOX}`, { label: 'below' }, DOWN.slug),
    );
    policy = (
      await createRlsPolicy({
        collection: BOX,
        role: 'member',
        filter_field: 'label',
        filter_op: 'neq',
        filter_value_source: 'static:ghost',
      } as never)
    ).id;
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    if (policy) await deleteRlsPolicy(policy).catch(() => {});
    for (const c of [ITEM, BOX]) await dropTestCollection(db, c).catch(() => {});
    const ids = [UP.id, DOWN.id];
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  it('create: a readable target passes; an unreadable one answers as a missing one', async () => {
    const id = await made(item({ name: 'ok', box: seen }));
    expect((await stored(id))?.box).toBe(seen);
    await sameRefusal((box) => item({ name: 'refused', box }));
    expect(await named('refused')).toBe(0);
    // The answer of today for a missing one, word for word.
    const res = await item({ box: ghost });
    expect(await res.json()).toMatchObject({
      code: 'foreign_key_violation',
      detail: `Field "box" ${REFUSED}`,
      errors: [
        { pointer: '/box', detail: `Field "box" ${REFUSED}`, code: 'foreign_key_violation' },
      ],
    });
  });

  it('create: any spelling of an id PostgreSQL accepts is the same id', async () => {
    for (const spelled of [
      ghost.toUpperCase(),
      `{${ghost}}`,
      ghost.replaceAll('-', ''),
      ghost.replaceAll('-', '').replace(/(.{4})(?=.)/g, '$1-'),
    ]) {
      const res = await item({ name: 'spelled', box: spelled });
      expect({ spelled, status: res.status }).toEqual({ spelled, status: 422 });
    }
    expect(await named('spelled')).toBe(0);
    await made(item({ box: `{${seen.toUpperCase()}}` }));
    // Not an id at all: PostgreSQL's own refusal, as before.
    expect(await (await item({ box: 'nope' })).json()).toMatchObject({ code: 'invalid_value' });
  });

  it('create: another refusal of the same row does not tell the two apart', async () => {
    await made(item({ code: `taken-${TAG}` }));
    await sameRefusal((box) => item({ code: `taken-${TAG}`, box }));
  });

  it('update: a new link is asked about, one sent back unchanged or removed is not', async () => {
    const id = await made(item({ name: 'held', box: ghost }, god));
    for (const method of ['PATCH', 'PUT']) {
      const res = await send(member.cookie, method, `/api/data/${ITEM}/${id}`, {
        name: method,
        box: ghost.toUpperCase(),
      });
      expect({ method, status: res.status }).toEqual({ method, status: 200 });
      expect(await stored(id)).toMatchObject({ name: method, box: ghost });
    }
    // Only the held link: still an update of the row.
    expect((await patch(id, { box: ghost })).status).toBe(200);
    expect((await patch(id, { box: null })).status).toBe(200);
    expect((await stored(id))?.box).toBeNull();
    for (const method of ['PATCH', 'PUT']) {
      await sameRefusal((box) =>
        send(member.cookie, method, `/api/data/${ITEM}/${id}`, { name: 'no', box }),
      );
    }
    expect(await stored(id)).toMatchObject({ name: 'PUT', box: null });
    expect((await patch(id, { box: seen })).status).toBe(200);
  });

  it('update: a link that changed meanwhile is not put back by a row sent as it was read', async () => {
    const id = await made(item({ name: 'race', box: ghost }, god));
    const off = engineEvents.onBefore('record.beforeUpdate', async (p) => {
      // Between the read of the stored row and the update: another writer.
      if (p.collection === ITEM && p.id === id) {
        await asDefaultTenant(db, (trx) =>
          sql`UPDATE ${sql.table(`zvd_${ITEM}`)} SET box = NULL WHERE id = ${id}`.execute(trx),
        );
      }
      return p;
    });
    try {
      expect((await patch(id, { name: 'raced', box: ghost })).status).toBe(200);
    } finally {
      off();
    }
    expect(await stored(id)).toMatchObject({ name: 'raced', box: null });
    // The revision names what this write changed, not the link it left alone.
    const { rows } = await asEveryTenant(db, (trx) =>
      sql<{ delta: Body }>`SELECT delta FROM zv_revisions WHERE collection = ${ITEM}
         AND record_id = ${id} ORDER BY created_at DESC, id DESC LIMIT 1`.execute(trx),
    );
    expect(rows[0]!.delta.name).toBe('raced');
    expect(Object.keys(rows[0]!.delta)).not.toContain('box');
  });

  it('update: a writer who may not read the row does not learn what it holds', async () => {
    const id = await made(item({ name: 'blind', box: ghost }, god));
    await sameRefusal((box) => patch(id, { box }, blind.cookie));
    expect((await patch(id, { name: 'blind-2' }, blind.cookie)).status).toBe(200);
    expect((await patch(id, { box: null }, blind.cookie)).status).toBe(200);
  });

  it('update: nor one whom an entity rule refuses to show the row', async () => {
    const id = await made(item({ name: 'unseen', box: ghost }, god));
    const again = (box: string) => patch(id, { box });
    entityAccessRegistry.registerAs(`ltr-${TAG}`, `zvd_${ITEM}`, (_row, _user, op) =>
      op === 'view' ? 'deny' : 'allow',
    );
    try {
      await sameRefusal(again);
    } finally {
      entityAccessRegistry.unregisterAll(`ltr-${TAG}`);
    }
    expect((await again(ghost)).status).toBe(200);
  });

  it('a relation made on a field that was a plain uuid is asked about too', async () => {
    await DDLManager.addField(db, ITEM, {
      name: 'old_ref',
      type: 'uuid',
      required: false,
      unique: false,
      indexed: false,
    } as never);
    expect((await item({ old_ref: ghost })).status).toBe(201);
    await made(
      send(god, 'POST', '/api/relations', {
        name: `ltr_old_${TAG}`,
        type: 'm2o',
        source_collection: ITEM,
        source_field: 'old_ref',
        target_collection: BOX,
      }),
    );
    await made(item({ old_ref: seen }));
    await sameRefusal((old_ref) => item({ old_ref }));
  });

  it('a row an entity rule refuses to show is no target', async () => {
    const secret = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'by-rule' }));
    entityAccessRegistry.registerAs(`ltr-${TAG}`, `zvd_${BOX}`, (row: Body) =>
      row.label === 'by-rule' ? 'deny' : 'allow',
    );
    try {
      await sameRefusal((box) => item({ box }), 422, secret);
      await made(item({ box: seen }));
    } finally {
      entityAccessRegistry.unregisterAll(`ltr-${TAG}`);
    }
  });

  it('a target in another unit: linked by who reads there, refused as missing otherwise', async () => {
    const at = (who: Member) => (box: string) =>
      send(who.cookie, 'POST', `/api/data/${ITEM}`, { box }, UP.slug);
    const id = await made(at(wide)(below));
    expect((await stored(id))?.box).toBe(below);
    await sameRefusal(at(narrow), 422, below);
  });

  it('a create-only key is refused, one that also reads the target is held to its rules', async () => {
    const key = async (scopes: Body[]) => {
      const res = await send(god, 'POST', '/api/api-keys', { name: `ltr-${TAG}`, scopes });
      expect(res.status).toBe(200);
      return ((await res.json()) as { key: string }).key;
    };
    const post = async (k: string, body: Body) =>
      app.request(`/api/data/${ITEM}`, {
        method: 'POST',
        headers: { 'x-api-key': k, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const createOnly = await key([{ collection: ITEM, actions: ['create'] }]);
    await sameRefusal((box) => post(createOnly, { box }), 422, seen);
    await made(post(createOnly, { name: 'no link', box: null }));
    const reader = await key([
      { collection: ITEM, actions: ['create'] },
      { collection: BOX, actions: ['read'] },
    ]);
    await made(post(reader, { box: seen }));
  });

  it('a field a hook sets is judged on what the hook left', async () => {
    let target = ghost;
    const offs = (['record.beforeInsert', 'record.beforeUpdate'] as const).map((e) =>
      engineEvents.onBefore(e, async (p) => {
        const row = 'patch' in p ? p.patch : p.data;
        if (p.collection === ITEM && row.name === 'hooked') row.box = target;
        return p;
      }),
    );
    try {
      const id = await made(item({ name: 'plain' }));
      await sameRefusal((t) => {
        target = t;
        return item({ name: 'hooked', box: seen });
      });
      await sameRefusal((t) => {
        target = t;
        return patch(id, { name: 'hooked' });
      });
      target = seen;
      // What was sent is not judged: the hook replaced it.
      expect((await stored(await made(item({ name: 'hooked', box: ghost }))))?.box).toBe(seen);
    } finally {
      for (const off of offs) off();
    }
  });

  it('bulk: one bad row refuses the batch, at its place', async () => {
    const bulk = (method: string, records: Body[]) =>
      send(member.cookie, method, `/api/data/${ITEM}/bulk`, { records });
    await sameRefusal((box) =>
      bulk('POST', [
        { name: 'b1', box: seen },
        { name: 'b2', box },
      ]),
    );
    const res = await bulk('POST', [{ name: 'b1' }, { name: 'b2', box: ghost }]);
    expect(await res.json()).toMatchObject({
      errors: [{ pointer: '/records/1/box', code: 'foreign_key_violation' }],
    });
    expect(await named('b1')).toBe(0);
    const [a, b] = [await made(item({ box: ghost }, god)), await made(item({}))];
    await sameRefusal((box) =>
      bulk('PATCH', [
        { id: a, name: 'u1', box: ghost },
        { id: b, box },
      ]),
    );
    const ok = await bulk('PATCH', [
      { id: a, name: 'u1', box: ghost },
      { id: b, box: seen, parent: b },
    ]);
    expect(ok.status).toBe(200);
    expect(await stored(a)).toMatchObject({ name: 'u1', box: ghost });
    expect(await stored(b)).toMatchObject({ box: seen, parent: b });
  });

  it('bulk: the targets are read once, and not at all without a new link', async () => {
    const boxes = await Promise.all(
      ['x', 'y', 'z'].map((label) => made(send(god, 'POST', `/api/data/${BOX}`, { label }))),
    );
    const bulk = (records: Body[]) =>
      send(member.cookie, 'POST', `/api/data/${ITEM}/bulk`, { records }).then((r) =>
        expect(r.status).toBe(201),
      );
    expect(await reads(BOX, () => bulk(boxes.map((box) => ({ box }))))).toBe(1);
    expect(await reads(BOX, () => bulk([{ name: 'n' }, { box: null }]))).toBe(0);
    const id = await made(item({ box: seen }));
    expect(await reads(BOX, () => patch(id, { name: 'n', box: seen }))).toBe(0);
  });

  it('batch: refused alike, and a row made earlier in the request is a target', async () => {
    const batch = (operations: Body[]) => send(member.cookie, 'POST', '/api/data', { operations });
    const op = (data: Body, as?: string) => ({
      op: 'create',
      collection: ITEM,
      ...(as ? { as } : {}),
      data,
    });
    const chain = await batch([
      op({ name: 'batch-up' }, 'up'),
      op({ name: 'batch-ok', box: seen, parent: { $ref: 'up' } }),
    ]);
    expect({ status: chain.status, body: await chain.text() }).toMatchObject({ status: 200 });
    expect(await named('batch-ok')).toBe(1);
    await sameRefusal((box) => batch([op({ name: 'batch-1' }), op({ name: 'batch-2', box })]));
    expect(await named('batch-1')).toBe(0);
  });

  it('upsert: the row it makes and the row it finds are both asked', async () => {
    const upsert = (body: Body) => send(member.cookie, 'POST', `/api/data/${ITEM}?on=code`, body);
    const code = `ups-${TAG}`;
    await sameRefusal((box) => upsert({ code, box }));
    expect((await upsert({ code, box: seen })).status).toBeLessThan(300);
    await sameRefusal((box) => upsert({ code, box }));
  });

  it('sync push: refused alike per operation, the others land', async () => {
    const [good, bad, upd] = [crypto.randomUUID(), crypto.randomUUID(), await made(item({}))];
    await sameRefusal(
      (box) =>
        push(member.cookie, [
          { operation: 'create', recordId: bad, payload: { name: 's-bad', box } },
          { operation: 'update', recordId: upd, payload: { name: 's-upd', box } },
        ]),
      200,
    );
    const res = await push(member.cookie, [
      { operation: 'create', recordId: good, payload: { box: seen } },
      { operation: 'create', recordId: bad, payload: { box: ghost } },
      { operation: 'update', recordId: upd, payload: { box: ghost } },
      { operation: 'update', recordId: good, payload: { name: 'mine' } },
    ]);
    const { results } = (await res.json()) as {
      results: { recordId: string; status: string; errors?: Body[] }[];
    };
    expect(results.map((r) => [r.recordId, r.status])).toEqual([
      [good, 'ok'],
      [bad, 'error'],
      [upd, 'error'],
      [good, 'ok'],
    ]);
    expect(results[1]!.errors).toMatchObject([
      { pointer: '/operations/1/payload/box', code: 'foreign_key_violation' },
    ]);
    expect(results[2]!.errors).toMatchObject([{ pointer: '/operations/2/payload/box' }]);
    expect(await stored(bad)).toBeNull();
  });

  it('sync push: rows of one push point at each other, and at themselves', async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const res = await push(member.cookie, [
      { operation: 'create', recordId: a, payload: { name: 'a', parent: b } },
      { operation: 'create', recordId: b, payload: { name: 'b', parent: b } },
    ]);
    expect(((await res.json()) as { results: Body[] }).results).toMatchObject([
      { status: 'ok' },
      { status: 'ok' },
    ]);
    expect((await stored(a))?.parent).toBe(b);
  });

  it('sync push: an id the caller cannot see is no target for being pushed again', async () => {
    const hidden = await made(item({ name: 'hidden-item' }, god));
    const rule = await createRlsPolicy({
      collection: ITEM,
      role: 'member',
      filter_field: 'name',
      filter_op: 'neq',
      filter_value_source: 'static:hidden-item',
    } as never);
    try {
      const child = crypto.randomUUID();
      const res = await push(member.cookie, [
        { operation: 'create', recordId: hidden, payload: { name: 'x' } },
        { operation: 'create', recordId: child, payload: { name: 'y', parent: hidden } },
      ]);
      const { results } = (await res.json()) as { results: Body[] };
      expect(results.find((r) => r.recordId === child)).toMatchObject({ status: 'error' });
      expect(await stored(child)).toBeNull();
    } finally {
      await deleteRlsPolicy(rule.id);
    }
  });

  it('sync push: a held link sent back passes, for who may read the row', async () => {
    const id = await made(item({ name: 'sync-held', box: ghost }, god));
    const update = (cookie: string, payload: Body) =>
      push(cookie, [{ operation: 'update', recordId: id, payload }]);
    const ok = await update(member.cookie, { name: 'sync-kept', box: ghost });
    expect(((await ok.json()) as { results: Body[] }).results).toMatchObject([{ status: 'ok' }]);
    expect(await stored(id)).toMatchObject({ name: 'sync-kept', box: ghost });
    await sameRefusal((box) => update(blind.cookie, { box }), 200);
  });

  it('m2m: a new link is refused as a missing one, at its place, however it is written', async () => {
    const id = await made(item({ name: 'm2m', tags: [seen] }));
    expect(await tagsOf(id)).toEqual([seen]);
    await sameRefusal((t) => item({ name: 'm2m-no', tags: [seen, t] }));
    expect(await named('m2m-no')).toBe(0);
    for (const method of ['PATCH', 'PUT']) {
      const write = (tags: unknown) =>
        send(member.cookie, method, `/api/data/${ITEM}/${id}`, { name: 'no', tags });
      await sameRefusal((t) => write([seen, t]));
      await sameRefusal((t) => write({ add: [t], remove: [seen] }));
    }
    expect(await tagsOf(id)).toEqual([seen]);
    expect((await stored(id))?.name).toBe('m2m');
    // The answer of today for a missing one, word for word.
    const places: [unknown, string][] = [
      [[seen, ghost], '/tags/1'],
      [{ add: [ghost] }, '/tags/add/0'],
    ];
    for (const [tags, pointer] of places) {
      expect(await (await patch(id, { tags })).json()).toMatchObject({
        code: 'foreign_key_violation',
        detail: `A linked record does not exist in "${BOX}"`,
        errors: [{ pointer, detail: NONE(BOX), code: 'foreign_key_violation' }],
      });
    }
    // One of each kind: both are named.
    const both = await patch(id, { tags: [ghost, seen, crypto.randomUUID()] });
    expect(((await both.json()) as { errors: Body[] }).errors.map((e) => e.pointer)).toEqual([
      '/tags/0',
      '/tags/2',
    ]);
  });

  it('m2m: a held link may be sent back and removed, not made again', async () => {
    const id = await made(item({ tags: [ghost, seen] }, god));
    const other = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'other' }));
    expect((await patch(id, { tags: [ghost, seen] })).status).toBe(200);
    expect((await patch(id, { tags: { add: [ghost, other] } })).status).toBe(200);
    expect(await tagsOf(id)).toEqual([ghost, seen, other]);
    // Beside a missing one, the held link is not the one refused.
    const res = await patch(id, { tags: [ghost, crypto.randomUUID()] });
    expect(((await res.json()) as { errors: Body[] }).errors.map((e) => e.pointer)).toEqual([
      '/tags/1',
    ]);
    expect((await patch(id, { tags: { remove: [ghost] } })).status).toBe(200);
    expect(await tagsOf(id)).toEqual([seen, other]);
    await sameRefusal((t) => patch(id, { tags: { add: [t] } }));
    expect((await patch(id, { tags: [] })).status).toBe(200);
  });

  it('m2a: a new link is refused as a missing one, at its place, however it is written', async () => {
    const id = await made(item({ name: 'm2a', about: [to(seen)] }));
    await sameRefusal((t) => item({ name: 'm2a-no', about: [to(seen), to(t)] }));
    expect(await named('m2a-no')).toBe(0);
    for (const method of ['PATCH', 'PUT']) {
      await sameRefusal((t) =>
        send(member.cookie, method, `/api/data/${ITEM}/${id}`, { about: [to(seen), to(t)] }),
      );
    }
    expect((await stored(id))?.about).toEqual([to(seen)]);
    const res = await patch(id, { about: [to(seen), to(ghost)] });
    expect(await res.json()).toMatchObject({
      code: 'validation_failed',
      errors: [{ pointer: '/about/1', detail: NONE(BOX), code: 'foreign_key_violation' }],
    });
    // A collection the writer may not read at all, and a row a rule refuses to show.
    await sameRefusal((t) => item({ about: [to(t)] }, blind.cookie), 422, seen);
    entityAccessRegistry.registerAs(`ltr-${TAG}`, `zvd_${BOX}`, () => 'deny');
    try {
      await sameRefusal((t) => item({ about: [to(t)] }), 422, seen);
    } finally {
      entityAccessRegistry.unregisterAll(`ltr-${TAG}`);
    }
    // A collection that is not there, or is not one, answers as before.
    for (const collection of ['user', `ltr_none_${TAG}`, 'No name"']) {
      const none = await item({ about: [{ collection, id: seen }] });
      expect({ status: none.status, body: await none.json() }).toMatchObject({
        status: 422,
        body: { errors: [{ pointer: '/about/0', detail: NONE(collection) }] },
      });
    }
  });

  it('m2a: a held link may be sent back, kept beside a new one and removed, not made again', async () => {
    const id = await made(item({ about: [to(ghost), to(seen)] }, god));
    const about = (...ids: string[]) => patch(id, { about: ids.map(to) });
    expect((await about(ghost, seen)).status).toBe(200);
    expect((await about(ghost)).status).toBe(200);
    expect((await about(ghost, seen)).status).toBe(200);
    expect((await stored(id))?.about).toEqual([to(ghost), to(seen)]);
    expect((await about(seen)).status).toBe(200);
    await sameRefusal((t) => about(seen, t));
    expect((await patch(id, { about: null })).status).toBe(200);
  });

  it('m2m and m2a: who may not see the row does not learn what it holds', async () => {
    const id = await made(item({ name: 'mm-held', tags: [ghost], about: [to(ghost)] }, god));
    const writes = [
      (t: string, cookie: string) => patch(id, { tags: [t] }, cookie),
      (t: string, cookie: string) => patch(id, { tags: { add: [t] } }, cookie),
      (t: string, cookie: string) => patch(id, { about: [to(t)] }, cookie),
      (t: string, cookie: string) => patch(id, { about: [to(t), to(seen)] }, cookie),
    ];
    for (const write of writes) await sameRefusal((t) => write(t, blind.cookie));
    entityAccessRegistry.registerAs(`ltr-${TAG}`, `zvd_${ITEM}`, (_row, _user, op) =>
      op === 'view' ? 'deny' : 'allow',
    );
    try {
      for (const write of writes) await sameRefusal((t) => write(t, member.cookie));
      await sameRefusal(
        (t) =>
          push(member.cookie, [
            { operation: 'update', recordId: id, payload: { name: 'n', tags: [t] } },
          ]),
        200,
      );
    } finally {
      entityAccessRegistry.unregisterAll(`ltr-${TAG}`);
    }
    for (const write of writes) expect((await write(ghost, member.cookie)).status).toBe(200);
    // Taking a link away asks nothing, and tells nothing.
    expect((await patch(id, { tags: { remove: [ghost] } }, blind.cookie)).status).toBe(200);
    expect((await patch(id, { tags: [], about: null }, blind.cookie)).status).toBe(200);
  });

  it('m2m and m2a: a link taken away meanwhile is not put back', async () => {
    let id = '';
    const off = engineEvents.onBefore('record.beforeUpdate', async (p) => {
      if (p.collection === ITEM && p.id === id) {
        await asDefaultTenant(db, async (trx) => {
          await sql`DELETE FROM ${sql.table(junction)}`.execute(trx);
          await sql`UPDATE ${sql.table(`zvd_${ITEM}`)} SET about = NULL WHERE id = ${id}`.execute(
            trx,
          );
        });
      }
      return p;
    });
    const held = { tags: [ghost], about: [to(ghost)] };
    try {
      const row = () => made(item(held, god));
      id = await row();
      expect((await patch(id, { tags: [ghost] })).status).toBe(422);
      id = await row();
      expect((await patch(id, { about: [to(ghost), to(seen)] })).status).toBe(422);
      id = await row();
      expect((await patch(id, { about: [to(ghost)] })).status).toBe(200);
      expect((await stored(id))?.about).toBeNull();
    } finally {
      off();
    }
  });

  it('m2m and m2a: what a hook leaves is what is judged', async () => {
    let left: Body = {};
    const offs = (['record.beforeInsert', 'record.beforeUpdate'] as const).map((e) =>
      engineEvents.onBefore(e, async (p) => {
        const row = 'patch' in p ? p.patch : p.data;
        if (p.collection === ITEM && row.name === 'hooked') Object.assign(row, left);
        return p;
      }),
    );
    try {
      const id = await made(item({}));
      for (const set of [(t: string) => ({ tags: [t] }), (t: string) => ({ about: [to(t)] })]) {
        await sameRefusal((t) => {
          left = set(t);
          return item({ name: 'hooked' });
        });
        await sameRefusal((t) => {
          left = set(t);
          return patch(id, { name: 'hooked' });
        });
      }
      left = { about: 'no list' };
      const bad = await item({ name: 'hooked' });
      expect({ status: bad.status, body: await bad.json() }).toMatchObject({
        status: 422,
        body: { errors: [{ pointer: '/about' }] },
      });
    } finally {
      for (const off of offs) off();
    }
  });

  it('m2m and m2a: in a batch, an upsert and a transaction, at their places', async () => {
    const bulk = (method: string, records: Body[]) =>
      send(member.cookie, method, `/api/data/${ITEM}/bulk`, { records });
    const at = async (res: Response) =>
      ((await res.json()) as { errors: Body[] }).errors.map((e) => e.pointer);
    const ids = [await made(item({ tags: [ghost] }, god)), await made(item({}))];
    for (const [links, pointer] of [
      [(t: string) => ({ tags: [seen, t] }), 'tags/1'],
      [(t: string) => ({ about: [to(seen), to(t)] }), 'about/1'],
    ] as const) {
      const create = (t: string) => bulk('POST', [{ name: 'mm-b' }, {}, {}, links(t)]);
      await sameRefusal(create);
      expect(await at(await create(ghost))).toEqual([`/records/3/${pointer}`]);
      const update = (t: string) =>
        bulk('PATCH', [
          { id: ids[0], tags: [ghost] },
          { id: ids[1], ...links(t) },
        ]);
      await sameRefusal(update);
      expect(await at(await update(ghost))).toEqual([`/records/1/${pointer}`]);
      const code = `mm-${pointer.length}-${TAG}`;
      const upsert = (body: Body) => send(member.cookie, 'POST', `/api/data/${ITEM}?on=code`, body);
      await sameRefusal((t) => upsert({ code, ...links(t) }));
      expect((await upsert({ code, ...links(seen) })).status).toBeLessThan(300);
      await sameRefusal((t) => upsert({ code, ...links(t) }));
      await sameRefusal((t) =>
        send(member.cookie, 'POST', '/api/data', {
          operations: [
            { op: 'create', collection: ITEM, data: { name: 'mm-b' } },
            { op: 'create', collection: ITEM, data: links(t) },
          ],
        }),
      );
    }
    expect(await named('mm-b')).toBe(0);
    // However the row's own id is spelled, its new link is a new link.
    const loud = ids[1]!.toUpperCase();
    expect((await bulk('PATCH', [{ id: loud, tags: [ghost] }])).status).toBe(422);
    expect((await patch(loud, { tags: [ghost] })).status).toBe(422);
    expect((await patch(loud, { tags: [seen] })).status).toBe(200);
  });

  it('m2m and m2a: a sync push refuses the operation at fault alone', async () => {
    const upd = await made(item({ tags: [ghost], about: [to(ghost)] }, god));
    for (const links of [(t: string) => ({ tags: [t] }), (t: string) => ({ about: [to(t)] })]) {
      const [good, bad] = [crypto.randomUUID(), crypto.randomUUID()];
      await sameRefusal(
        (t) =>
          push(member.cookie, [{ operation: 'create', recordId: bad, payload: { ...links(t) } }]),
        200,
      );
      const res = await push(member.cookie, [
        { operation: 'create', recordId: good, payload: links(seen) },
        { operation: 'create', recordId: bad, payload: links(ghost) },
        { operation: 'update', recordId: upd, payload: links(ghost) },
        { operation: 'update', recordId: good, payload: links(ghost) },
      ]);
      const { results } = (await res.json()) as { results: { status: string; errors?: Body[] }[] };
      expect(results.map((r) => r.status)).toEqual(['ok', 'error', 'ok', 'error']);
      const field = Object.keys(links(''))[0];
      expect(results[1]!.errors).toMatchObject([
        { pointer: `/operations/1/payload/${field}/0`, code: 'foreign_key_violation' },
      ]);
      expect(results[3]!.errors).toMatchObject([
        { pointer: `/operations/3/payload/${field}/0`, code: 'foreign_key_violation' },
      ]);
      expect(await stored(bad)).toBeNull();
    }
    // Rows of one push point at each other.
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const res = await push(member.cookie, [
      { operation: 'create', recordId: a, payload: { pals: [b, a] } },
      { operation: 'create', recordId: b, payload: { about: [{ collection: ITEM, id: a }] } },
    ]);
    expect(((await res.json()) as { results: Body[] }).results).toMatchObject([
      { status: 'ok' },
      { status: 'ok' },
    ]);
  });

  it('m2m and m2a: a target in another unit is linked by who reads there', async () => {
    const at = (who: Member, links: (t: string) => Body) => (t: string) =>
      send(who.cookie, 'POST', `/api/data/${ITEM}`, links(t), UP.slug);
    for (const links of [(t: string) => ({ tags: [t] }), (t: string) => ({ about: [to(t)] })]) {
      await made(at(wide, links)(below));
      await sameRefusal(at(narrow, links), 422, below);
    }
  });

  it('all kinds of link to one collection are read once, and not without a new one', async () => {
    const [x, y, z] = await Promise.all(
      ['x', 'y', 'z'].map((label) => made(send(god, 'POST', `/api/data/${BOX}`, { label }))),
    );
    const all = { box: x, tags: [y, seen], about: [to(z!), to(seen)] };
    const bulk = (records: Body[]) =>
      send(member.cookie, 'POST', `/api/data/${ITEM}/bulk`, { records }).then((r) =>
        expect(r.status).toBe(201),
      );
    expect(await reads(BOX, () => bulk([all, { tags: [x, z] }, { about: [to(y!)] }]))).toBe(1);
    const id = await made(item(all));
    const none: Body[] = [
      all,
      { tags: { add: [y], remove: [seen] } },
      { tags: [y] },
      { tags: { remove: [y] }, about: null },
    ];
    for (const body of none) {
      expect(await reads(BOX, async () => expect((await patch(id, body)).status).toBe(200))).toBe(
        0,
      );
    }
  });

  it('revert: a link to a record the person can no longer read stays refused', async () => {
    const gone = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'gone' }));
    const id = await made(item({ name: 'rev', box: gone }));
    await made(patch(id, { box: seen }), 200);
    const { rows } = await asEveryTenant(db, (trx) =>
      sql<{ id: string }>`SELECT id FROM zv_revisions WHERE collection = ${ITEM}
         AND record_id = ${id} ORDER BY created_at, id LIMIT 1`.execute(trx),
    );
    const revert = () => send(god, 'POST', `/api/revisions/${rows[0]!.id}/revert`);
    // A rule that binds whoever may revert, a unit's administrator.
    entityAccessRegistry.registerAs(`ltr-${TAG}`, `zvd_${BOX}`, (row: Body) =>
      row.label === 'gone' ? 'deny' : 'allow',
    );
    try {
      const res = await revert();
      expect(res.status).toBe(422);
      expect(await res.text()).toContain(REFUSED);
      expect((await stored(id))?.box).toBe(seen);
    } finally {
      entityAccessRegistry.unregisterAll(`ltr-${TAG}`);
    }
    expect((await revert()).status).toBe(200);
    expect((await stored(id))?.box).toBe(gone);
  });

  it('revert: nor a set or a list that names one', async () => {
    for (const links of [(t: string) => ({ tags: [t] }), (t: string) => ({ about: [to(t)] })]) {
      const gone = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'gone' }));
      const id = await made(item(links(gone)));
      await made(patch(id, links(seen)), 200);
      const { rows } = await asEveryTenant(db, (trx) =>
        sql<{ id: string }>`SELECT id FROM zv_revisions WHERE collection = ${ITEM}
           AND record_id = ${id} ORDER BY created_at, id LIMIT 1`.execute(trx),
      );
      const revert = () => send(god, 'POST', `/api/revisions/${rows[0]!.id}/revert`);
      entityAccessRegistry.registerAs(`ltr-${TAG}`, `zvd_${BOX}`, (row: Body) =>
        row.label === 'gone' ? 'deny' : 'allow',
      );
      try {
        expect((await revert()).status).toBe(422);
      } finally {
        entityAccessRegistry.unregisterAll(`ltr-${TAG}`);
      }
      expect((await revert()).status).toBe(200);
    }
  });

  /** Takes a row of `slug` back to its first revision. */
  const toFirst = async (cookie: string, id: string, slug?: string) => {
    const { rows } = await asEveryTenant(db, (trx) =>
      sql<{ id: string }>`SELECT id FROM zv_revisions WHERE collection = ${ITEM}
         AND record_id = ${id} ORDER BY created_at, id LIMIT 1`.execute(trx),
    );
    const res = await send(cookie, 'POST', `/api/revisions/${rows[0]!.id}/revert`, {}, slug);
    return { status: res.status, body: (await res.json()) as Body };
  };

  it('revert: a link the row still holds stays, whoever may read its target', async () => {
    const up = (method: string, path: string, body: Body) =>
      send(wide.cookie, method, `/api/data/${path}`, body, UP.slug);
    const other = await made(up('POST', BOX, { label: 'other' }));
    const id = await made(up('POST', ITEM, { name: 'before', tags: [below, other] }));
    await made(up('PATCH', `${ITEM}/${id}`, { name: 'after', tags: [below] }), 200);
    expect(await toFirst(head.cookie, id, UP.slug)).toMatchObject({
      status: 200,
      body: { record: { name: 'before' }, skipped: [] },
    });
    expect((await tagsOf(id)).sort()).toEqual([below, other].sort());
  });

  it('revert: with nothing left to put back, it says what was left out', async () => {
    const gone = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'gone' }));
    const id = await made(item({ name: 'same', box: gone }));
    await made(send(god, 'DELETE', `/api/data/${BOX}/${gone}`), 200);
    expect(await toFirst(god, id)).toMatchObject({
      status: 200,
      body: { record: { name: 'same', box: null }, skipped: [{ field: 'box', ids: [gone] }] },
    });
  });

  it('a job with no person asks for existence only; one with a person asks theirs', async () => {
    const run = (author: string | null, body: Body) =>
      withTenantIsolation(DEFAULT_TENANT_ID, async (trx) => {
        const user = extensionPrincipal(
          'apikey:job:ltr:run',
          'ltr',
          { reads: [BOX], writes: [ITEM] },
          author,
        );
        // As `runJob` publishes the job's principal.
        const issuer = issuerRowIdentity(await keyIssuerRowActor(user));
        const actor = await rowActor(user);
        await publishApiKeyActor(user.id, false, user.scopes, undefined, '', issuer, actor);
        return jobData(user, trx, DEFAULT_TENANT_ID, undefined).create(ITEM, body);
      });
    expect((await run(null, { box: ghost })).status).toBe(201);
    await expect(run(null, { box: crypto.randomUUID() }).then((r) => r.status)).resolves.toBe(422);
    for (const links of [(t: string) => ({ tags: [t] }), (t: string) => ({ about: [to(t)] })]) {
      expect((await run(null, links(ghost))).status).toBe(201);
      expect((await run(null, links(crypto.randomUUID()))).status).toBe(422);
      expect((await run(member.userId, links(seen))).status).toBe(201);
      expect((await run(member.userId, links(ghost))).status).toBe(422);
    }
    expect((await run(member.userId, { box: seen })).status).toBe(201);
    const refused = await run(member.userId, { box: ghost });
    expect(refused).toMatchObject({ status: 422 });
    expect(JSON.stringify(refused.body)).toBe(
      JSON.stringify((await run(member.userId, { box: crypto.randomUUID() })).body),
    );
  });

  it('a path that does not say it asks about links may set none', async () => {
    const def = (await DDLManager.getCollection(db, ITEM)) as never;
    const { errors } = await processInput({ box: seen }, def);
    expect(errors).toMatchObject([{ pointer: '/box' }]);
    expect((await processInput({ name: 'x', box: null }, def)).errors).toEqual([]);
    for (const row of [{ tags: [seen] }, { about: [to(seen)] }]) {
      expect((await processInput(row, def, true)).errors).toMatchObject([
        { pointer: `/${Object.keys(row)[0]}` },
      ]);
    }
  });

  it('a flow writes as its role: existence only', async () => {
    const role = `ltr_role_${TAG}`;
    const e = await getEnforcer();
    for (const a of ['read', 'create']) await e.addPolicy(role, '*', ITEM, a);
    await invalidateAllPermissionCaches();
    const flow = (
      await asDefaultTenant(db, (trx) =>
        sql<{ id: string }>`
          INSERT INTO zv_flows (tenant_id, name, trigger_type, trigger_config, is_active, run_as_role)
          VALUES (${DEFAULT_TENANT_ID}, ${role}, 'manual', '{}'::jsonb, true, ${role})
          RETURNING id::text AS id`.execute(trx),
      )
    ).rows[0]!.id;
    try {
      const links = { box: ghost, tags: [ghost], about: [to(ghost)] };
      const config = JSON.stringify({ collection: ITEM, data: { name: role, ...links } });
      await sql`INSERT INTO zv_flow_steps (flow_id, step_order, name, type, config, on_error)
                VALUES (${flow}, 0, 's0', 'create_record', ${config}::jsonb, 'stop')`.execute(db);
      await executeFlow(db, flow, {});
      expect(await named(role)).toBe(1);
    } finally {
      await sql`DELETE FROM zv_flow_runs WHERE flow_id = ${flow}`.execute(db).catch(() => {});
      await sql`DELETE FROM zv_flow_steps WHERE flow_id = ${flow}`.execute(db).catch(() => {});
      await asEveryTenant(db, (trx) => sql`DELETE FROM zv_flows WHERE id = ${flow}`.execute(trx));
      await e.removeFilteredPolicy(0, role);
    }
  });

  it('a relation with no foreign key behind it refuses what is not there', async () => {
    const [far, near] = [`ltr_far_${TAG}`, `ltr_near_${TAG}`];
    const field = (name: string, options?: object) => ({
      name,
      type: options ? 'm2o' : 'text',
      required: false,
      unique: false,
      indexed: false,
      ...(options ? { options } : {}),
    });
    const make = (name: string, ...fields: object[]) =>
      DDLManager.createCollection(db, { name, fields } as never);
    const role = `ltr_far_role_${TAG}`;
    const e = await getEnforcer();
    const write = async (user: object, to: string) =>
      withTenantIsolation(
        DEFAULT_TENANT_ID,
        async (trx) =>
          (
            await jobData(user as never, trx, DEFAULT_TENANT_ID, undefined).create(near, {
              far: to,
            })
          ).status,
      );
    const flow = { id: roleSubject(role), name: role, role: 'member' };
    try {
      await make(far, field('label'));
      await make(near, field('far', { related_collection: far }));
      // The key goes with its target; the field and its column stay.
      await DDLManager.dropCollection(db, far, { force: true });
      for (const a of ['read', 'create']) await e.addPolicy(role, '*', near, a);
      await invalidateAllPermissionCaches();
      expect(await write(flow, crypto.randomUUID())).toBe(422);
      await make(far, field('label'));
      const there = await asDefaultTenant(db, (trx) =>
        sql<{ id: string }>`INSERT INTO ${sql.table(`zvd_${far}`)} (label) VALUES ('x')
                            RETURNING id::text AS id`.execute(trx),
      );
      expect(await write(flow, crypto.randomUUID())).toBe(422);
      expect(await write(flow, there.rows[0]!.id)).toBe(201);
    } finally {
      await e.removeFilteredPolicy(0, role);
      for (const c of [near, far]) await dropTestCollection(db, c).catch(() => {});
    }
  }, 60_000);

  it('an action a person calls writes as that person', async () => {
    const actions = new Hono();
    actions.use('/ext/*', sessionPrefetch(getAuth(), db));
    actions.use('/ext/*', tenantMiddleware);
    actions.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    const fx = workerFixtures(db, actions);
    const ext = `ltr-ext-${TAG}`;
    const res = `ltr_res_${TAG}`;
    await ruleObjects(db, res);
    try {
      await fx.load(
        ext,
        `export default { name: '${ext}', async register() {}, actions: {
           link: (input, host) => host.collections.insert('${ITEM}', input),
           insist: async (input, host) => {
             try { return await host.collections.insert('${ITEM}', input); }
             catch (e) { return { refused: e.message }; } } } };`,
        {
          permissions: ['data:write'],
          collections: [res],
          actions: ['link', 'insist'].map((name) => ({
            name,
            permission: { resource: res },
            input: { type: 'object' },
            writes: [ITEM],
          })),
        },
      );
      invalidateActivationCache();
      const e = await getEnforcer();
      await e.addPolicy(member.userId, '*', res, 'execute');
      await invalidateAllPermissionCaches();
      const link = async (row: Body, action = 'link') =>
        actions.request(`/ext/${ext}/actions/${action}`, {
          method: 'POST',
          headers: { cookie: member.cookie, 'content-type': 'application/json' },
          body: JSON.stringify(row),
        });
      for (const row of [
        (box: string) => ({ box }),
        (t: string) => ({ tags: [t] }),
        (t: string) => ({ about: [to(t)] }),
      ]) {
        expect((await link(row(seen))).status).toBe(200);
        await sameRefusal((t) => link(row(t)));
      }
      // An action that catches the refusal and answers: nothing of the write stays.
      const caught = await link({ name: 'insisted', tags: [ghost] }, 'insist');
      expect(caught.status).toBe(200);
      expect(await caught.text()).toContain('A linked record does not exist');
      expect(await named('insisted')).toBe(0);
    } finally {
      await fx.stop();
      await forgetRuleObjects(db, res);
      await sql`DELETE FROM zv_extension_registry WHERE name = ${ext}`.execute(db);
      invalidateActivationCache();
    }
  });
});
