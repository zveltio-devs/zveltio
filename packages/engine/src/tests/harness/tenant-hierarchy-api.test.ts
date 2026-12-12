/**
 * The tenant tree and an assignment's reach, built through `/api/tenants` only.
 *
 * Until this, `parent_id`, `read_scope` and `scope_list` were reachable by SQL
 * alone: the API created flat tenants and `self` members. Proved here, through
 * the real routes:
 *
 *   - a national unit and two county units under it, by `parent_id`;
 *   - validation: a missing or inactive parent, a cycle, its own parent, and a
 *     `scope_list` without `list` (or the other way round) are refused;
 *   - authorization: placing, moving or detaching a unit, and granting reach,
 *     need an administrator of every unit concerned (god aside); `org` is god's;
 *   - the data API on the tree: a county member writes and reads its own unit
 *     only; a national `subtree` member reads both counties; nobody writes into
 *     another unit;
 *   - each change re-resolves realtime subscriptions (DR-33): the access
 *     generation moves at once, not at the next reconcile tick.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { accessGeneration, DEFAULT_TENANT_ID, getEnforcer } from '../../lib/tenancy/index.js';
import {
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = Date.now();
const COLL = `hier_api_${SFX}`;
const slugOf = (tag: string) => `hier-${tag}-${SFX}`;

type Member = Awaited<ReturnType<typeof createMemberSession>>;
type Rec = Record<string, unknown>;

d('tenant hierarchy through /api/tenants', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  /** Owner of every unit below: tenants are created with their administrator. */
  let boss: Member;
  /** An instance administrator (root-domain admin), not god. */
  let root: Member;
  let ua: Member; // county A, self
  let ub: Member; // county B, self
  let un: Member; // national, subtree
  const ids: Record<string, string> = {};
  const created: string[] = [];

  const call = (who: string, method: string, path: string, body?: unknown, tenant?: string) =>
    app.request(path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        cookie: who,
        ...(tenant ? { 'x-tenant-slug': tenant } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Rec;
  const createTenant = async (who: string, tag: string, parent_id?: string | null) => {
    const res = await call(who, 'POST', '/api/tenants', {
      slug: slugOf(tag),
      name: tag,
      admin_user_email: boss.email,
      ...(parent_id === undefined ? {} : { parent_id }),
    });
    if (res.status === 201) {
      const id = ((await res.clone().json()) as { tenant: { id: string } }).tenant.id;
      ids[tag] = id;
      created.unshift(id); // children first on the way out
    }
    return res;
  };
  const addMember = (who: string, tenant: string, body: Rec) =>
    call(who, 'POST', `/api/tenants/${tenant}/members`, body);
  /** Every row of the probe collection, whoever's: `[title, tenant slug tag]`. */
  const rows = async () =>
    (
      await asEveryTenant(db, (trx) =>
        sql<{ title: string; tenant_id: string }>`
          SELECT title, tenant_id::text AS tenant_id FROM ${sql.table(`zvd_${COLL}`)}
           ORDER BY title`.execute(trx),
      )
    ).rows.map((r) => [r.title, Object.keys(ids).find((k) => ids[k] === r.tenant_id)]);
  const titles = async (res: Response) => {
    expect(res.status).toBe(200);
    return ((await res.json()) as { records: { title: string }[] }).records
      .map((r) => r.title)
      .sort();
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const text = (name: string) =>
      ({ name, type: 'text', required: false, unique: false, indexed: false }) as never;
    await DDLManager.createCollection(db, { name: COLL, fields: [text('title')] } as never);
    const grants = [{ collection: COLL, actions: ['read', 'create', 'update', 'delete'] }];
    boss = await createMemberSession(app, db);
    root = await createMemberSession(app, db, { configWindow: true });
    await (await getEnforcer()).addRoleForUser(root.userId, 'admin', DEFAULT_TENANT_ID);
    ua = await createMemberSession(app, db, { grants });
    ub = await createMemberSession(app, db, { grants });
    un = await createMemberSession(app, db, { grants });
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await dropTestCollection(db, COLL).catch(() => {});
    await (await getEnforcer())
      .deleteRoleForUser(root.userId, 'admin', DEFAULT_TENANT_ID)
      .catch(() => {});
    for (const id of created) {
      await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${id}::uuid`.execute(db);
      await sql`DELETE FROM zvd_permissions WHERE (ptype = 'g' AND v2 = ${id})
                                               OR (ptype = 'p' AND v1 = ${id})`.execute(db);
      await sql`DELETE FROM zv_tenants WHERE id = ${id}::uuid`.execute(db).catch(() => {});
    }
  });

  it('god builds the tree with parent_id; the list answers it, by slug too', async () => {
    expect((await createTenant(god, 'nat')).status).toBe(201);
    for (const tag of ['a', 'b']) {
      const res = await createTenant(god, tag, ids.nat);
      expect(res.status).toBe(201);
      expect(((await json(res)).tenant as Rec).parent_id).toBe(ids.nat);
    }
    const list = await json(await call(god, 'GET', `/api/tenants?slug=${slugOf('a')}`));
    expect(list.tenants).toEqual([expect.objectContaining({ id: ids.a, parent_id: ids.nat })]);
    const none = await json(await call(god, 'GET', `/api/tenants?slug=${slugOf('none')}`));
    expect(none.tenants).toEqual([]);
  });

  it('refuses a missing or inactive parent, a cycle, and its own parent', async () => {
    const missing = await createTenant(god, 'x1', crypto.randomUUID());
    expect([missing.status, (await json(missing)).code]).toEqual([422, 'tenant.parent_not_found']);
    expect((await createTenant(god, 'x2', 'not-a-uuid')).status).toBe(400);

    expect((await createTenant(god, 'dead')).status).toBe(201);
    await sql`UPDATE zv_tenants SET status = 'suspended' WHERE id = ${ids.dead}::uuid`.execute(db);
    const dead = await createTenant(god, 'x3', ids.dead);
    expect([dead.status, (await json(dead)).code]).toEqual([422, 'tenant.parent_inactive']);
    const deadMove = await call(god, 'PATCH', `/api/tenants/${ids.a}`, { parent_id: ids.dead });
    expect(deadMove.status).toBe(422);

    for (const parent_id of [ids.nat, ids.a]) {
      const res = await call(god, 'PATCH', `/api/tenants/${ids.nat}`, { parent_id });
      expect([res.status, (await json(res)).code]).toEqual([409, 'tenant.hierarchy_refused']);
    }
    expect((await call(god, 'PATCH', `/api/tenants/${ids.a}`, { parent_id: 'x' })).status).toBe(
      400,
    );
    const tree = await sql<{ id: string; parent_id: string | null }>`
      SELECT id::text, parent_id::text FROM zv_tenants
       WHERE id IN (${ids.nat}::uuid, ${ids.a}::uuid) ORDER BY slug`.execute(db);
    expect(tree.rows).toEqual([
      { id: ids.a, parent_id: ids.nat },
      { id: ids.nat, parent_id: null },
    ]);
    const leaked = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM zv_tenants WHERE slug LIKE ${`hier-x%-${SFX}`}`.execute(db);
    expect(leaked.rows[0]?.n).toBe(0);
  });

  it('validates read_scope and scope_list, and answers them on the member list', async () => {
    const bad: Rec[] = [
      { read_scope: 'list' },
      { read_scope: 'subtree', scope_list: [ids.a] },
      { scope_list: [ids.a] },
      { read_scope: 'everything' },
      { read_scope: 'list', scope_list: ['nope'] },
    ];
    for (const body of bad) {
      const res = await addMember(god, ids.nat, { user_email: un.email, ...body });
      expect(`${JSON.stringify(body)} ${res.status}`).toBe(`${JSON.stringify(body)} 400`);
    }
    const ghost = crypto.randomUUID();
    const unknown = await addMember(god, ids.nat, {
      user_email: un.email,
      read_scope: 'list',
      scope_list: [ids.a, ghost],
    });
    expect(unknown.status).toBe(422);
    expect(await json(unknown)).toMatchObject({
      code: 'tenant.scope_list_unknown',
      errors: [{ pointer: '/scope_list/1', detail: `No tenant ${ghost}.`, code: 'not_found' }],
    });

    const listed = await addMember(god, ids.nat, {
      user_email: un.email,
      read_scope: 'list',
      scope_list: [ids.a.toUpperCase()],
    });
    expect(listed.status).toBe(201);
    expect(await json(listed)).toMatchObject({ read_scope: 'list', scope_list: [ids.a] });

    const before = accessGeneration();
    const sub = await addMember(god, ids.nat, { user_email: un.email, read_scope: 'subtree' });
    expect(await json(sub)).toMatchObject({ read_scope: 'subtree', scope_list: null });
    expect(accessGeneration()).toBeGreaterThan(before);

    // Without a reach, a re-add keeps the one it has; a new member reads `self`.
    expect(await json(await addMember(god, ids.nat, { user_email: un.email }))).toMatchObject({
      read_scope: 'subtree',
    });
    for (const [m, t] of [
      [ua, ids.a],
      [ub, ids.b],
    ] as const) {
      expect(await json(await addMember(god, t, { user_email: m.email }))).toMatchObject({
        read_scope: 'self',
      });
    }

    const members = (await json(await call(god, 'GET', `/api/tenants/${ids.nat}/members`)))
      .members as Rec[];
    expect(members.find((m) => m.user_id === un.userId)).toMatchObject({
      read_scope: 'subtree',
      scope_list: null,
    });
  });

  it('validates write_scope beside read_scope and replaces the reach whole (ADR 0075 d9)', async () => {
    const bad: Rec[] = [
      { write_scope: 'subtree' },
      { read_scope: 'self', write_scope: 'subtree' },
      { read_scope: 'list', scope_list: [ids.a], write_scope: 'subtree' },
      { read_scope: 'subtree', write_scope: 'everything' },
    ];
    for (const body of bad) {
      const res = await addMember(god, ids.nat, { user_email: un.email, ...body });
      expect(`${JSON.stringify(body)} ${res.status}`).toBe(`${JSON.stringify(body)} 400`);
    }

    const granted = await addMember(god, ids.nat, {
      user_email: un.email,
      read_scope: 'subtree',
      write_scope: 'subtree',
    });
    expect(granted.status).toBe(201);
    expect(await json(granted)).toMatchObject({ read_scope: 'subtree', write_scope: 'subtree' });
    const members = (await json(await call(god, 'GET', `/api/tenants/${ids.nat}/members`)))
      .members as Rec[];
    expect(members.find((m) => m.user_id === un.userId)).toMatchObject({
      read_scope: 'subtree',
      write_scope: 'subtree',
    });

    // No reach keeps it; a read_scope alone replaces the reach, writing `self`.
    expect(await json(await addMember(god, ids.nat, { user_email: un.email }))).toMatchObject({
      write_scope: 'subtree',
    });
    expect(
      await json(await addMember(god, ids.nat, { user_email: un.email, read_scope: 'subtree' })),
    ).toMatchObject({ read_scope: 'subtree', write_scope: 'self' });

    // The table refuses what the API refuses.
    const raw = await sql`
      UPDATE zv_tenant_users SET read_scope = 'self', write_scope = 'subtree'
       WHERE tenant_id = ${ids.nat}::uuid AND user_id = ${un.userId}`
      .execute(db)
      .then(
        () => 'stored',
        (e: Error) => e.message,
      );
    expect(raw).toContain('zv_tenant_users_write_scope_check');
  });

  it('a county member writes and reads its own unit only', async () => {
    expect(
      (await call(ua.cookie, 'POST', `/api/data/${COLL}`, { title: 'a1' }, slugOf('a'))).status,
    ).toBe(201);
    expect(
      (await call(ub.cookie, 'POST', `/api/data/${COLL}`, { title: 'b1' }, slugOf('b'))).status,
    ).toBe(201);
    // Naming the sibling's tenant in the body is refused (ADR 0075 decision 9).
    expect(
      (
        await call(
          ua.cookie,
          'POST',
          `/api/data/${COLL}`,
          { title: 'a2', tenant_id: ids.b },
          slugOf('a'),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(ua.cookie, 'POST', `/api/data/${COLL}`, { title: 'a2' }, slugOf('a'))).status,
    ).toBe(201);
    const all = await rows();
    expect(all).toEqual([
      ['a1', 'a'],
      ['a2', 'a'],
      ['b1', 'b'],
    ]);
    expect(
      await titles(await call(ua.cookie, 'GET', `/api/data/${COLL}`, undefined, slugOf('a'))),
    ).toEqual(['a1', 'a2']);
    // The sibling's unit is not theirs to stand in.
    expect((await call(ua.cookie, 'GET', `/api/data/${COLL}`, undefined, slugOf('b'))).status).toBe(
      403,
    );
    expect(
      (await call(ua.cookie, 'POST', `/api/data/${COLL}`, { title: 'ab' }, slugOf('b'))).status,
    ).toBe(403);
    expect((await rows()).filter(([, t]) => t === 'b')).toEqual([['b1', 'b']]);
  });

  it('a national subtree member reads both counties and writes into neither', async () => {
    const seen = await titles(
      await call(un.cookie, 'GET', `/api/data/${COLL}`, undefined, slugOf('nat')),
    );
    expect(seen).toContain('a1');
    expect(seen).toContain('b1');

    const a1Id = (
      await asEveryTenant(db, (trx) =>
        sql<{
          id: string;
        }>`SELECT id::text FROM ${sql.table(`zvd_${COLL}`)} WHERE title = 'a1'`.execute(trx),
      )
    ).rows[0]!.id;
    const patch = await call(
      un.cookie,
      'PATCH',
      `/api/data/${COLL}/${a1Id}`,
      { title: 'taken' },
      slugOf('nat'),
    );
    // Read, not owned: the write path sees no such row in its own unit.
    expect(patch.status).toBe(404);
    const del = await call(
      un.cookie,
      'DELETE',
      `/api/data/${COLL}/${a1Id}`,
      undefined,
      slugOf('nat'),
    );
    expect(del.status).toBe(404);
    // Reading a county is no licence to insert into it: write scope is `self`.
    expect(
      (
        await call(
          un.cookie,
          'POST',
          `/api/data/${COLL}`,
          { title: 'n1', tenant_id: ids.a },
          slugOf('nat'),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(un.cookie, 'POST', `/api/data/${COLL}`, { title: 'n1' }, slugOf('nat'))).status,
    ).toBe(201);
    expect(await rows()).toEqual([
      ['a1', 'a'],
      ['a2', 'a'],
      ['b1', 'b'],
      ['n1', 'nat'],
    ]);
    // Reading reaches down, never up: the county does not see the national row.
    expect(
      await titles(await call(ua.cookie, 'GET', `/api/data/${COLL}`, undefined, slugOf('a'))),
    ).not.toContain('n1');
  });

  it('a non-god instance administrator needs to administer every unit it touches', async () => {
    const refused = async (res: Response, code: string) =>
      expect([res.status, (await json(res)).code]).toEqual([403, code]);
    await refused(await createTenant(root.cookie, 'r1', ids.nat), 'tenant.parent_not_administered');
    await refused(
      await call(root.cookie, 'PATCH', `/api/tenants/${ids.b}`, { parent_id: null }),
      'tenant.parent_not_administered',
    );
    for (const body of [
      { read_scope: 'org' },
      { read_scope: 'subtree' },
      { read_scope: 'list', scope_list: [ids.a] },
    ]) {
      await refused(
        await addMember(root.cookie, ids.nat, { user_email: boss.email, ...body }),
        'tenant.reach_not_administered',
      );
    }

    // Administrator of the national unit: places a unit under it, but neither
    // grants reach over the counties nor moves one it does not administer.
    expect((await addMember(god, ids.nat, { user_email: root.email, role: 'admin' })).status).toBe(
      201,
    );
    expect((await createTenant(root.cookie, 'r2', ids.nat)).status).toBe(201);
    await refused(
      await addMember(root.cookie, ids.nat, { user_email: boss.email, read_scope: 'subtree' }),
      'tenant.reach_not_administered',
    );
    await refused(
      await call(root.cookie, 'PATCH', `/api/tenants/${ids.b}`, { parent_id: ids.r2 }),
      'tenant.parent_not_administered',
    );
    // Administrator of B too: detaches it, and the access generation moves.
    expect((await addMember(god, ids.b, { user_email: root.email, role: 'admin' })).status).toBe(
      201,
    );
    const before = accessGeneration();
    const detach = await call(root.cookie, 'PATCH', `/api/tenants/${ids.b}`, { parent_id: null });
    expect(detach.status).toBe(200);
    expect(((await json(detach)).tenant as Rec).parent_id).toBeNull();
    expect(accessGeneration()).toBeGreaterThan(before);
    // Re-attaching needs the parent's administrator as well, which it is.
    const back = await call(root.cookie, 'PATCH', `/api/tenants/${ids.b}`, { parent_id: ids.nat });
    expect(back.status).toBe(200);
    // No reach changed on the way: the refused grants wrote nothing.
    const boss_ = await sql<{ read_scope: string }>`
      SELECT read_scope FROM zv_tenant_users
       WHERE tenant_id = ${ids.nat}::uuid AND user_id = ${boss.userId}`.execute(db);
    expect(boss_.rows).toEqual([{ read_scope: 'self' }]);
  });
});
