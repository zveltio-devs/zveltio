/**
 * ADR 0074, what sits beside a `tree` collection's rows: its m2m links and its
 * revisions, comments and sync deletes. A root and two sibling units (A, B),
 * both `self`; the root also holds a `subtree` reader (R). OTHER is a tree of
 * its own.
 *
 * REG reads and updates across the tree and has an m2m field to TAG. MEM is a
 * `member` collection: R reads B's rows through its own reach.
 *
 * ADR 0075 decision 2: a satellite is read by the row's read set, so each read
 * here has the live read of the row as its control. Decision 1: a satellite is
 * written in the row's unit — its revision (with the writer's unit beside it),
 * its change events, the rules that bind it, its comments — whichever unit
 * writes the row. L, a member of OTHER whose `list` reach names B, edits B's
 * rows from outside the tree (ADR 0074 amendment 3); N is a member of B with no
 * `admin` grant.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { type Kysely, sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { secretReveal } from '../../lib/extensions/actions.js';
import { createRestrictedDb, runFieldPipeline } from '../../lib/extensions/extension-context.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { FLOW_QUEUE } from '../../lib/flows/data-triggers.js';
import { _setCacheForTests } from '../../lib/runtime/cache.js';
import {
  dispatchToWs,
  engineEvents,
  realtimeBus,
  VALIDATION_RULES_CHANGED_EVENT,
} from '../../lib/runtime/index.js';
import {
  getCurrentTenantTrx,
  inRowUnit,
  reconcileExtensionTenantRLS,
  reconcileSatelliteTreeRead,
  withTenantIsolation,
} from '../../lib/tenancy/index.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import { WEBHOOK_QUEUE } from '../../lib/webhooks.js';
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
const REG = `t74sreg_${SFX}`;
const TAG = `t74stag_${SFX}`;
const MEM = `t74smem_${SFX}`;
const SEC = `t74ssec_${SFX}`;
const EXT = `t74s-ext-${SFX.replace('_', '-')}`;
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t74s-${k}-${SFX.replace('_', '-')}`,
});
const ROOT = unit('root');
const A = unit('a');
const B = unit('b');
const OTHER = unit('other');
const TENANTS = [ROOT, A, B, OTHER];
type Member = { cookie: string; userId: string };
type Unit = { id: string; slug: string };
const text = (name: string) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
});

d('beside a tree collection: m2m links and revisions (ADR 0074)', () => {
  let app: Hono;
  let db: Database;
  let uA: Member;
  let uB: Member;
  let uR: Member;
  let uO: Member;
  let uL: Member;
  let uN: Member;
  let junction = '';
  let row = '';
  let tag = '';
  let mem = '';
  const call = (u: Member, t: Unit, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie: u.cookie, 'x-tenant-slug': t.slug, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await createGodSession(app, db);
    for (const t of TENANTS) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${t.id}::uuid, ${t.slug}, ${t.slug}, 'active',
                        ${t === ROOT || t === OTHER ? null : ROOT.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: TAG,
      readReach: 'tree',
      fields: [text('name')],
    } as never);
    await DDLManager.createCollection(db, { name: MEM, fields: [text('name')] } as never);
    await DDLManager.createCollection(
      db,
      {
        name: SEC,
        fields: [
          text('label'),
          { name: 'tok', type: 'secret', required: false, unique: false, indexed: false },
        ],
      } as never,
      { extension: EXT, defaultGrants: true },
    );
    await DDLManager.createCollection(db, {
      name: REG,
      readReach: 'tree',
      writeReach: 'tree',
      fields: [
        text('name'),
        { ...text('note'), encrypted: true },
        { name: 'tags', type: 'm2m', required: false, options: { related_collection: TAG } },
      ],
    } as never);
    junction = String(
      (
        await sql<{ j: string }>`SELECT junction_table AS j FROM zvd_relations
                                  WHERE source_collection = ${REG}`.execute(db)
      ).rows[0]?.j ?? '',
    );
    const all = ['read', 'create', 'update', 'delete'];
    // `admin` for `/api/revisions`, which only a tenant admin browses.
    const grants = [
      ...[REG, TAG, MEM, SEC].map((collection) => ({ collection, actions: all })),
      { collection: 'admin', actions: ['*'] },
    ];
    const enrol = async (t: Unit, scope = 'self') => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope)
                VALUES (${t.id}::uuid, ${m.userId}, 'member', ${scope})`.execute(db);
      return m;
    };
    uA = await enrol(A);
    uB = await enrol(B);
    uR = await enrol(ROOT, 'subtree');
    uO = await enrol(OTHER);
    uL = await createMemberSession(app, db, { grants });
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, scope_list)
              VALUES (${OTHER.id}::uuid, ${uL.userId}, 'member', 'list',
                      ARRAY[${OTHER.id}, ${B.id}]::uuid[])`.execute(db);
    uN = await createMemberSession(app, db, {
      grants: [{ collection: REG, actions: all }],
    });
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${B.id}::uuid, ${uN.userId}, 'member')`.execute(db);
    const tres = await call(uB, B, 'POST', `/api/data/${TAG}`, { name: 'b-tag' });
    tag = ((await tres.json()) as { id: string }).id;
    const res = await call(uB, B, 'POST', `/api/data/${REG}`, { name: 'b-original', tags: [tag] });
    expect(res.status).toBe(201);
    row = ((await res.json()) as { id: string }).id;
    const mres = await call(uB, B, 'POST', `/api/data/${MEM}`, { name: 'b-mem' });
    expect(mres.status).toBe(201);
    mem = ((await mres.json()) as { id: string }).id;
    for (const [coll, id] of [
      [MEM, mem],
      [REG, row],
    ] as const) {
      const r = await call(uB, B, 'POST', `/api/revisions/record/${coll}/${id}/comments`, {
        comment: `b-on-${coll === MEM ? 'mem' : 'reg'}`,
      });
      expect(r.status).toBe(201);
    }
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const c of [REG, TAG, MEM, SEC]) await dropTestCollection(db, c).catch(() => {});
    const ids = TENANTS.map((t) => t.id);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  });

  // Reads only: a tree collection's links are served under the junction's read
  // set (ADR 0079 d2 + d5): the sibling A reads the links of the row B owns.
  // The write half (an API path that writes links) is ADR 0079 slice d; until
  // then the link is planted by SQL, as the owner's unit, and removed after.
  it('(a) a sibling reads the links of a tree row, served on the row', async () => {
    expect(junction).toStartWith('zvd_jnc_');
    const q = (stmt: 'ins' | 'del') => (trx: Database) =>
      stmt === 'ins'
        ? sql`INSERT INTO ${sql.id(junction)} (${sql.id(`${REG}_id`)}, ${sql.id(`${TAG}_id`)})
              VALUES (${row}, ${tag})`.execute(trx)
        : sql`DELETE FROM ${sql.id(junction)}`.execute(trx);
    await asTenant(db, B.id, q('ins'));
    try {
      for (const [u, t] of [
        [uB, B],
        [uA, A],
      ] as const) {
        const got = await call(u, t, 'GET', `/api/data/${REG}/${row}`);
        expect(((await got.json()) as { tags?: string[] }).tags).toEqual([tag]);
      }
    } finally {
      await asTenant(db, B.id, q('del'));
    }
  });

  let mid = '';
  // ADR 0074 §2 tagged it with the writer's unit, so the owner's history missed
  // a sibling's edit and a purge of the owner left it behind (ADR 0075 d1).
  it("(b) a sibling's update is a revision in the row's unit, with the writer's beside it", async () => {
    await Bun.sleep(50);
    mid = new Date().toISOString();
    await Bun.sleep(50);
    const res = await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name: 'a-edited' });
    expect(res.status).toBe(200);
    const tagged = await asTenant(db, B.id, (trx) =>
      sql<{ action: string; t: string; actor: string | null }>`
        SELECT action, tenant_id::text AS t, actor_tenant_id::text AS actor FROM zv_revisions
         WHERE collection = ${REG} AND record_id = ${row} ORDER BY created_at`.execute(trx),
    );
    // The owner's own create names no other unit: NULL is "the row's".
    expect(tagged.rows).toEqual([
      { action: 'create', t: B.id, actor: null },
      { action: 'update', t: B.id, actor: A.id },
    ]);
  });

  // Every history read filtered `zv_revisions.tenant_id = <own unit>` and the
  // table's policy read the visible set, so each unit saw only the revisions its
  // own unit wrote: B's `?as_of=` answered its pre-edit value as current, and A
  // had no history of the row before its own edit. Now the equality goes when
  // the read set is not one unit, and `tenant_tree_read` reads the tree.
  it("(b) the record's history is read under the collection's reach", async () => {
    const now = new Date(Date.now() + 1000).toISOString();
    const at = async (u: Member, t: Unit, when = now) => {
      const r = await call(
        u,
        t,
        'GET',
        `/api/data/${REG}/${row}?as_of=${encodeURIComponent(when)}`,
      );
      return {
        status: r.status,
        name: ((await r.json()) as { record?: { name?: string } }).record?.name,
      };
    };
    const listAt = async (u: Member, t: Unit, when: string) => {
      const r = await call(u, t, 'GET', `/api/data/${REG}?as_of=${encodeURIComponent(when)}`);
      return ((await r.json()) as { records?: { name: string }[] }).records?.map((x) => x.name);
    };
    expect({
      bNow: await at(uB, B),
      aNow: await at(uA, A),
      aBefore: await at(uA, A, mid),
      bBefore: await at(uB, B, mid),
      aListBefore: await listAt(uA, A, mid),
    }).toEqual({
      bNow: { status: 200, name: 'a-edited' },
      aNow: { status: 200, name: 'a-edited' },
      aBefore: { status: 200, name: 'b-original' },
      bBefore: { status: 200, name: 'b-original' },
      aListBefore: ['b-original'],
    });
  });

  const revisions = async (u: Member, t: Unit, coll: string, id: string) => {
    const r = await call(u, t, 'GET', `/api/revisions?collection=${coll}&record_id=${id}`);
    const rows = (((await r.json()) as { revisions?: { action: string }[] }).revisions ?? []) as {
      action: string;
    }[];
    return { status: r.status, actions: rows.map((x) => x.action).sort() };
  };
  const comments = async (u: Member, t: Unit, coll: string, id: string) => {
    const r = await call(u, t, 'GET', `/api/revisions/record/${coll}/${id}/comments`);
    const rows = (((await r.json()) as { comments?: { comment: string }[] }).comments ?? []) as {
      comment: string;
    }[];
    return { status: r.status, comments: rows.map((x) => x.comment).sort() };
  };

  it("(c) a subtree reader reads a child's member row with its history and comments", async () => {
    const asOf = encodeURIComponent(new Date(Date.now() + 1000).toISOString());
    const live = await call(uR, ROOT, 'GET', `/api/data/${MEM}/${mem}`);
    const single = await call(uR, ROOT, 'GET', `/api/data/${MEM}/${mem}?as_of=${asOf}`);
    const list = await call(uR, ROOT, 'GET', `/api/data/${MEM}?as_of=${asOf}`);
    const names = (((await list.json()) as { records?: { name: string }[] }).records ?? []).map(
      (x) => x.name,
    );
    expect({
      live: live.status,
      single: single.status,
      list: names.includes('b-mem'),
      history: await revisions(uR, ROOT, MEM, mem),
      comments: await comments(uR, ROOT, MEM, mem),
    }).toEqual({
      live: 200,
      single: 200,
      list: true,
      history: { status: 200, actions: ['create'] },
      comments: { status: 200, comments: ['b-on-mem'] },
    });
  });

  it("(c) a sibling reads none of a member row's satellites, as it reads no row", async () => {
    const asOf = encodeURIComponent(new Date(Date.now() + 1000).toISOString());
    expect({
      live: (await call(uA, A, 'GET', `/api/data/${MEM}/${mem}`)).status,
      single: (await call(uA, A, 'GET', `/api/data/${MEM}/${mem}?as_of=${asOf}`)).status,
      history: await revisions(uA, A, MEM, mem),
      comments: (await comments(uA, A, MEM, mem)).status,
    }).toEqual({
      live: 404,
      single: 404,
      history: { status: 200, actions: [] },
      comments: 404,
    });
  });

  it("(d) every unit of the tree reads a tree row's whole history and comments", async () => {
    const both = { status: 200, actions: ['create', 'update'] };
    const said = await call(uA, A, 'POST', `/api/revisions/record/${REG}/${row}/comments`, {
      comment: 'a-on-reg',
    });
    expect(said.status).toBe(201);
    expect({
      a: await revisions(uA, A, REG, row),
      b: await revisions(uB, B, REG, row),
      root: await revisions(uR, ROOT, REG, row),
      aComments: (await comments(uA, A, REG, row)).comments,
      bComments: (await comments(uB, B, REG, row)).comments,
    }).toEqual({
      a: both,
      b: both,
      root: both,
      aComments: ['a-on-reg', 'b-on-reg'],
      bComments: ['a-on-reg', 'b-on-reg'],
    });
  });

  it('(d) a unit outside the tree reads neither the row nor its satellites', async () => {
    expect({
      live: (await call(uO, OTHER, 'GET', `/api/data/${REG}/${row}`)).status,
      history: await revisions(uO, OTHER, REG, row),
      comments: (await comments(uO, OTHER, REG, row)).status,
    }).toEqual({ live: 404, history: { status: 200, actions: [] }, comments: 404 });
  });

  it("(e) a tree row its owner deletes reaches a sibling's sync pull as a delete", async () => {
    type Pull = { changes: { id: string; operation: string }[]; cursors?: Record<string, string> };
    let cursors: Record<string, string> = {};
    const pull = async () => {
      const r = await call(uA, A, 'POST', '/api/sync/pull', {
        collections: [`zvd_${REG}`],
        cursors,
      });
      const body = (await r.json()) as Pull;
      cursors = { ...cursors, ...body.cursors };
      return body.changes;
    };
    const res = await call(uB, B, 'POST', `/api/data/${REG}`, { name: 'b-doomed' });
    const doomed = ((await res.json()) as { id: string }).id;
    // The pull serves deletes only after a position, so it holds one first.
    for (let i = 0; i < 20 && !cursors[`zvd_${REG}`]; i++) {
      await Bun.sleep(100);
      await pull();
    }
    expect((await call(uB, B, 'DELETE', `/api/data/${REG}/${doomed}`)).status).toBeLessThan(300);
    let deleted = false;
    for (let i = 0; i < 20 && !deleted; i++) {
      await Bun.sleep(100);
      deleted = (await pull()).some((c) => c.id === doomed && c.operation === 'delete');
    }
    expect(deleted).toBe(true);
  });

  it("(d) a unit deletes no comment of another unit's, and says so", async () => {
    const listed = async (u: Member, t: Unit) =>
      (
        (await (
          await call(u, t, 'GET', `/api/revisions/record/${REG}/${row}/comments`)
        ).json()) as {
          comments: { id: string; comment: string }[];
        }
      ).comments;
    const of = (rows: { id: string; comment: string }[], text: string) =>
      rows.find((x) => x.comment === text)?.id ?? '';
    const before = await listed(uA, A);
    // A reads B's comment through the tree, and may not delete it: writes stay on the own node.
    const foreign = await call(
      uA,
      A,
      'DELETE',
      `/api/revisions/record/comments/${of(before, 'b-on-reg')}`,
    );
    // Control: A deletes its own.
    const own = await call(
      uA,
      A,
      'DELETE',
      `/api/revisions/record/comments/${of(before, 'a-on-reg')}`,
    );
    expect({
      foreign: foreign.status,
      own: own.status,
      left: (await listed(uB, B)).map((x) => x.comment),
    }).toEqual({ foreign: 403, own: 200, left: ['b-on-reg'] });
  });

  it("(h) a sibling's edit reaches the owner's webhooks, flows and listeners as the owner's", async () => {
    const hook = (
      await asTenant(db, B.id, (trx) =>
        sql<{ id: string }>`
          INSERT INTO zvd_webhooks (tenant_id, name, url, events, collections, retry_attempts)
          VALUES (${B.id}::uuid, ${`t74s-${SFX}`}, 'https://93.184.216.34/t74s',
                  ARRAY['*']::text[], ARRAY[${REG}]::text[], 1)
          RETURNING id::text AS id`.execute(trx),
      )
    ).rows[0]!.id;
    const flow = (
      await asTenant(db, B.id, (trx) =>
        sql<{ id: string }>`
          INSERT INTO zv_flows (tenant_id, name, trigger_type, trigger_config)
          VALUES (${B.id}::uuid, ${`t74s-${SFX}`}, 'on_update',
                  ${JSON.stringify({ collection: REG })}::jsonb)
          RETURNING id::text AS id`.execute(trx),
      )
    ).rows[0]!.id;
    // A `record.*` listener is extension code: it hears the row's unit, and runs
    // in the writer's own transaction settings, never in the engine's unit window.
    const heard: { tenant: unknown; running: string | null }[] = [];
    const off = engineEvents.on('record.updated', (async (p: {
      collection: string;
      tenantId: unknown;
    }) => {
      if (p.collection !== REG) return;
      const trx = getCurrentTenantTrx();
      const running = trx
        ? (
            await sql<{ t: string }>`
              SELECT current_setting('zveltio.current_tenant', true) AS t`.execute(trx)
          ).rows[0]!.t
        : null;
      heard.push({ tenant: p.tenantId, running });
    }) as never);
    const hooks: [Unit, string][] = [[B, hook]];
    const queued = async (queue: string, key: string, id: string) =>
      (
        await sql<{ t: string }>`
          SELECT data->>'tenantId' AS t FROM pgboss.job
           WHERE name = ${queue} AND data->>${key} = ${id}`.execute(db)
      ).rows.map((r) => r.t);
    try {
      expect(
        (await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name: 'a-heard' })).status,
      ).toBe(200);
      expect({
        hook: await queued(WEBHOOK_QUEUE, 'webhookId', hook),
        flow: await queued(FLOW_QUEUE, 'flowId', flow),
        heard,
      }).toEqual({ hook: [B.id], flow: [B.id], heard: [{ tenant: B.id, running: A.id }] });
      // Nor is the window handed to an extension.
      expect(Object.values(buildExtensionInternals())).not.toContain(inRowUnit);

      // A batch over both units: each row's event goes to its own unit's hooks.
      const mine = String(
        (
          (await (await call(uA, A, 'POST', `/api/data/${REG}`, { name: 'a-batch' })).json()) as {
            id: string;
          }
        ).id,
      );
      const aHook = (
        await asTenant(db, A.id, (trx) =>
          sql<{ id: string }>`
            INSERT INTO zvd_webhooks (tenant_id, name, url, events, collections, retry_attempts)
            VALUES (${A.id}::uuid, ${`t74s-a-${SFX}`}, 'https://93.184.216.34/t74s',
                    ARRAY['update']::text[], ARRAY[${REG}]::text[], 1)
            RETURNING id::text AS id`.execute(trx),
        )
      ).rows[0]!.id;
      hooks.push([A, aHook]);
      const bulk = await call(uA, A, 'PATCH', `/api/data/${REG}/bulk`, {
        records: [
          { id: row, name: 'a-batched' },
          { id: mine, name: 'a-batched' },
        ],
      });
      expect(bulk.status).toBe(200);
      const named = async (id: string) =>
        (
          await sql<{ t: string; r: string }>`
            SELECT data->>'tenantId' AS t, data->'data'->>'id' AS r FROM pgboss.job
             WHERE name = ${WEBHOOK_QUEUE} AND data->>'webhookId' = ${id}
               AND data->'data'->>'name' = 'a-batched'`.execute(db)
        ).rows;
      expect({ b: await named(hook), a: await named(aHook) }).toEqual({
        b: [{ t: B.id, r: row }],
        a: [{ t: A.id, r: mine }],
      });
    } finally {
      off();
      const ids = hooks.map(([, id]) => id);
      await sql`DELETE FROM pgboss.job
                 WHERE (name = ${WEBHOOK_QUEUE} AND data->>'webhookId' = ANY (${ids}::text[]))
                    OR (name = ${FLOW_QUEUE} AND data->>'flowId' = ${flow})`.execute(db);
      for (const [t, id] of hooks) {
        await asTenant(db, t.id, (trx) =>
          sql`DELETE FROM zvd_webhooks WHERE id = ${id}::uuid`.execute(trx),
        );
      }
      await asTenant(db, B.id, (trx) =>
        sql`DELETE FROM zv_flows WHERE id = ${flow}::uuid`.execute(trx),
      );
    }
  });

  it("(i) an edit from outside the owner's tree is in the owner's history, naming the editor's unit", async () => {
    expect(
      (await call(uL, OTHER, 'PATCH', `/api/data/${REG}/${row}`, { name: 'l-edited' })).status,
    ).toBe(200);
    const r = await call(uB, B, 'GET', `/api/revisions?collection=${REG}&record_id=${row}`);
    const rows = ((await r.json()) as { revisions: { data: { name?: string } }[] }).revisions;
    const actor = await asTenant(db, B.id, (trx) =>
      sql<{ a: string | null }>`
        SELECT actor_tenant_id::text AS a FROM zv_revisions
         WHERE collection = ${REG} AND record_id = ${row} AND data->>'name' = 'l-edited'`.execute(
        trx,
      ),
    );
    expect({
      listed: rows.map((x) => x.data?.name).includes('l-edited'),
      actor: actor.rows.map((x) => x.a),
    }).toEqual({ listed: true, actor: [OTHER.id] });
  });

  it("(j) the row's unit's validation rules bind its update, the writer's do not", async () => {
    const aRow = String(
      (
        (await (await call(uA, A, 'POST', `/api/data/${REG}`, { name: 'a-own' })).json()) as {
          id: string;
        }
      ).id,
    );
    const rule = (t: Unit, max: number) =>
      sql`INSERT INTO zv_validation_rules
            (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
          VALUES (${REG}, 'name', 'maxLength', ${JSON.stringify({ value: max })}::jsonb,
                  ${`${t.slug}: at most ${max}`}, TRUE, ${t.id}::uuid)`.execute(db);
    await rule(B, 20);
    await rule(A, 5);
    invalidateRulesCache(REG);
    const patch = async (u: Member, t: Unit, id: string, n: number) =>
      (await call(u, t, 'PATCH', `/api/data/${REG}/${id}`, { name: 'x'.repeat(n) })).status;
    try {
      expect({
        siblingWithinOwnersRule: await patch(uA, A, row, 10),
        siblingPastOwnersRule: await patch(uA, A, row, 30),
        ownerPastOwnRule: await patch(uB, B, row, 30),
        writerOnOwnRow: await patch(uA, A, aRow, 10),
      }).toEqual({
        siblingWithinOwnersRule: 200,
        siblingPastOwnersRule: 422,
        ownerPastOwnRule: 422,
        writerOnOwnRow: 422,
      });
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${REG}`.execute(db);
      invalidateRulesCache(REG);
    }
  });

  it("(j) the row's unit's transition rules bind a sibling's update", async () => {
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${REG}, 'name', 'transition',
                      ${JSON.stringify({ expression: 'value >= previous' })}::jsonb,
                      'B: names only move forward', TRUE, ${B.id}::uuid)`.execute(db);
    invalidateRulesCache(REG);
    const patch = async (name: string) =>
      (await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name })).status;
    try {
      expect({ back: await patch('a'), forward: await patch('zz') }).toEqual({
        back: 422,
        forward: 200,
      });
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${REG}`.execute(db);
      invalidateRulesCache(REG);
    }
  });

  it("(k) a comment lives in its row's unit, and only one who may write the row adds it there", async () => {
    const said = async (u: Member, t: Unit, coll: string, id: string, comment: string) =>
      (await call(u, t, 'POST', `/api/revisions/record/${coll}/${id}/comments`, { comment }))
        .status;
    // Owner decision 2026-12-11: reading another unit's row is not writing to
    // it. R reads B's member row (subtree), A reads B's tag (readReach tree,
    // no write reach): neither comments there.
    expect({
      writer: await said(uA, A, REG, row, 'a-in-b'),
      subtreeReader: await said(uR, ROOT, MEM, mem, 'r-in-b'),
      treeReader: await said(uA, A, TAG, tag, 'a-on-tag'),
      ownUnit: await said(uB, B, TAG, tag, 'b-on-tag'),
    }).toEqual({ writer: 201, subtreeReader: 403, treeReader: 403, ownUnit: 201 });
    const inB = await asTenant(db, B.id, (trx) =>
      sql<{ comment: string }>`
        SELECT comment FROM zv_record_comments
         WHERE comment IN ('a-in-b', 'r-in-b', 'a-on-tag', 'b-on-tag') AND tenant_id = ${B.id}::uuid
         ORDER BY comment`.execute(trx),
    );
    expect(inB.rows.map((x) => x.comment)).toEqual(['a-in-b', 'b-on-tag']);
  });

  it("(l) a member deletes no other person's comment, and says so", async () => {
    const add = async (u: Member, text: string) => {
      const r = await call(u, B, 'POST', `/api/revisions/record/${REG}/${row}/comments`, {
        comment: text,
      });
      return ((await r.json()) as { comment: { id: string } }).comment.id;
    };
    const owners = await add(uB, 'b-keeps');
    const mine = await add(uN, 'n-own');
    const del = async (id: string) =>
      (await call(uN, B, 'DELETE', `/api/revisions/record/comments/${id}`)).status;
    expect({
      foreign: await del(owners),
      own: await del(mine),
      left: (await comments(uB, B, REG, row)).comments.filter(
        (x) => x.endsWith('keeps') || x === 'n-own',
      ),
    }).toEqual({ foreign: 403, own: 200, left: ['b-keeps'] });
  });

  it("(m) a sibling's edit of an encrypted field is sealed to the row's unit, which reads it", async () => {
    expect((await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { note: 'from-a' })).status).toBe(
      200,
    );
    const read = async (u: Member, t: Unit) => {
      const r = await call(u, t, 'GET', `/api/data/${REG}/${row}`);
      return { status: r.status, note: ((await r.json()) as { note?: unknown }).note };
    };
    expect({ owner: await read(uB, B), sibling: await read(uA, A) }).toEqual({
      owner: { status: 200, note: 'from-a' },
      sibling: { status: 200, note: 'from-a' },
    });
  });

  it("(n) a sibling's write drops the owner's cached list of the row, and its own", async () => {
    // A stand-in for Valkey holding what the query cache uses; the engine's own
    // key and index logic run.
    const kv = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const impl: Record<string, (...a: never[]) => Promise<unknown>> = {
      get: async (k: string) => kv.get(k) ?? null,
      setex: async (k: string, _t: number, v: string) => kv.set(k, v) && 'OK',
      sadd: async (k: string, m: string) => {
        if (!sets.has(k)) sets.set(k, new Set());
        sets.get(k)!.add(m);
        return 1;
      },
      expire: async () => 1,
      smembers: async (k: string) => [...(sets.get(k) ?? [])],
      del: async (...ks: string[]) => {
        for (const k of ks) {
          kv.delete(k);
          sets.delete(k);
        }
        return ks.length;
      },
      scan: async () => ['0', []],
    } as never;
    const fake = new Proxy(impl, {
      get: (t, p) => (p === 'then' ? undefined : p in t ? t[p as string] : async () => null),
    });
    const names = async (u: Member, t: Unit) =>
      (
        (
          (await (await call(u, t, 'GET', `/api/data/${REG}`)).json()) as {
            records?: { name: string }[];
          }
        ).records ?? []
      ).map((x) => x.name);
    _setCacheForTests(fake as never);
    try {
      await names(uB, B);
      await names(uA, A);
      expect(
        (await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name: 'a-cached' })).status,
      ).toBe(200);
      expect({
        owner: (await names(uB, B)).includes('a-cached'),
        writer: (await names(uA, A)).includes('a-cached'),
      }).toEqual({ owner: true, writer: true });
      // ADR 0075 decision 6: only a one-unit read is cached. B's own member list
      // is; the tree list above and the root's subtree list are not, so B's next
      // write reaches the root at once.
      const memNames = async (u: Member, t: Unit) =>
        (
          (
            (await (await call(u, t, 'GET', `/api/data/${MEM}`)).json()) as {
              records?: { name: string }[];
            }
          ).records ?? []
        ).map((x) => x.name);
      const cached = (c: string) =>
        [...kv.keys()].filter((k) => k.startsWith(`qc:`) && k.includes(`:${c}:`));
      expect(cached(REG)).toEqual([]);
      await memNames(uB, B);
      expect(cached(MEM).length).toBe(1);
      expect(await memNames(uR, ROOT)).toContain('b-mem');
      expect(cached(MEM).length).toBe(1);
      expect(
        (await call(uB, B, 'PATCH', `/api/data/${MEM}/${mem}`, { name: 'b-mem-2' })).status,
      ).toBe(200);
      expect(await memNames(uR, ROOT)).toContain('b-mem-2');
      await call(uB, B, 'PATCH', `/api/data/${MEM}/${mem}`, { name: 'b-mem' });
    } finally {
      _setCacheForTests(null);
    }
  });

  const unitRule = async (t: Unit, max: number) => {
    await sql`INSERT INTO zv_validation_rules
                (collection, field_name, rule_type, rule_config, error_message, is_active, tenant_id)
              VALUES (${REG}, 'name', 'maxLength', ${JSON.stringify({ value: max })}::jsonb,
                      ${`${t.slug}: at most ${max}`}, TRUE, ${t.id}::uuid)`.execute(db);
  };
  const dropRules = async () => {
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${REG}`.execute(db);
    invalidateRulesCache(REG);
  };

  it("(o) an extension's update is held to the row's unit's rules, or refused when it names no row", async () => {
    const asA = (patch: Record<string, unknown>, id: string | null) =>
      withTenantIsolation(
        A.id,
        (trx) =>
          runFieldPipeline(trx, `zvd_${REG}`, 'probe', patch, true, id).then(
            () => 'written',
            (e: Error) => e.message,
          ),
        { userId: uA.userId },
      );
    try {
      // Only the writer's own unit holds a rule: a bulk update is judged by it.
      await unitRule(A, 50);
      invalidateRulesCache(REG);
      const ownRuleOnly = await asA({ name: 'short' }, null);
      await unitRule(B, 20);
      invalidateRulesCache(REG);
      const byId = await asA({ name: 'x'.repeat(30) }, row);
      const bulk = await asA({ name: 'short' }, null);
      expect({
        ownRuleOnly,
        byId: byId.includes('at most 20'),
        bulk: bulk.includes('names no row'),
      }).toEqual({ ownRuleOnly: 'written', byId: true, bulk: true });
    } finally {
      await dropRules();
    }
  });

  it("(q) an extension's bulk update is held to each matched unit's rules and to those units", async () => {
    const t = `zvd_${REG}`;
    // Typed as one table of REG's shape: the proxy is a Kysely over every table.
    type Row = { id: string; name: string; note: string | null; tenant_id: string };
    const ext = createRestrictedDb(
      () => getCurrentTenantTrx() ?? db,
      'probe',
      new Set([t]),
    ) as unknown as Kysely<Record<string, Row>>;
    const asA = (fn: () => Promise<unknown>) =>
      withTenantIsolation(
        A.id,
        () =>
          fn().then(
            () => 'written',
            (e: Error) => e.message,
          ),
        {
          userId: uA.userId,
          identity: ALL_COLLECTIONS_ACTOR,
        },
      );
    // Not the bare pool: as a non-superuser owner its RLS hides every row.
    const nameOf = async (id: string) =>
      String(
        (
          await asEveryTenant(db, (trx) =>
            sql<{ name: string }>`SELECT name FROM ${sql.table(t)} WHERE id = ${id}::uuid`.execute(
              trx,
            ),
          )
        ).rows[0]?.name,
      );
    const before = await nameOf(row);
    const aRow = (
      (await (await call(uA, A, 'POST', `/api/data/${REG}`, { name: 'a-bulk' })).json()) as {
        id: string;
      }
    ).id;
    try {
      await unitRule(A, 50);
      await unitRule(B, 20);
      invalidateRulesCache(REG);
      // Matches B's row: B's rule (20) refuses 30 characters, though A's allows them.
      const refused = await asA(() =>
        ext
          .updateTable(t)
          .set({ note: null, name: 'x'.repeat(30) })
          .where('id', 'in', [row, aRow])
          .execute(),
      );
      // Matches only A's row: A's rule (50) holds, B's (20) does not.
      const own = await asA(() =>
        ext
          .updateTable(t)
          .set({ name: 'y'.repeat(30) })
          .where('id', 'in', [aRow])
          .execute(),
      );
      // A chain the SELECT cannot replay names no units: refused as before.
      const opaque = await asA(() =>
        ext.updateTable(t).set({ name: 'z' }).where('id', 'in', [aRow]).limit(1).execute(),
      );
      expect({
        refused: refused.includes('at most 20'),
        own,
        opaque: opaque.includes('names no row'),
        b: await nameOf(row),
        a: await nameOf(aRow),
      }).toEqual({ refused: true, own: 'written', opaque: true, b: before, a: 'y'.repeat(30) });
    } finally {
      await dropRules();
      expect((await call(uA, A, 'DELETE', `/api/data/${REG}/${aRow}`)).status).toBeLessThan(300);
    }
  });

  it("(p) a unit's rule written on another instance binds this one's next write", async () => {
    const bus = realtimeBus();
    const origPublish = bus.publish;
    const published: string[] = [];
    bus.publish = async (m) => {
      if (m.event === VALIDATION_RULES_CHANGED_EVENT) published.push(m.collection);
    };
    try {
      // This instance has cached "no unit holds a rule on REG".
      expect((await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name: 'p-1' })).status).toBe(
        200,
      );
      // Another instance writes B's rule and announces it.
      await unitRule(B, 5);
      await dispatchToWs({
        originId: 'replica-b',
        event: VALIDATION_RULES_CHANGED_EVENT,
        collection: REG,
        timestamp: new Date().toISOString(),
      });
      const after = (
        await call(uA, A, 'PATCH', `/api/data/${REG}/${row}`, { name: 'x'.repeat(10) })
      ).status;
      // And a rule change here is announced to the others.
      invalidateRulesCache(REG);
      await Bun.sleep(20);
      expect({ after, published: published.includes(REG) }).toEqual({
        after: 422,
        published: true,
      });
    } finally {
      bus.publish = origPublish;
      await dropRules();
    }
  });

  it("(q) the unit window refuses to run where it cannot hold the row's unit alone", async () => {
    const run = async () => 'ran';
    const outcome = (p: Promise<string>) => p.catch((e: Error) => e.message);
    const offTransaction = await outcome(inRowUnit(db, A.id, B.id, run));
    // A transaction on a derived handle: no sequencer hands its connection out.
    const unsequenced = await outcome(
      db
        .withoutPlugins()
        .transaction()
        .execute((trx) => inRowUnit(trx as never, A.id, B.id, run)),
    );
    const sameUnit = await inRowUnit(db, A.id, A.id, run);
    expect({
      offTransaction: offTransaction.includes("needs the write's transaction"),
      unsequenced: unsequenced.includes('cannot be held alone'),
      sameUnit,
    }).toEqual({ offTransaction: true, unsequenced: true, sameUnit: 'ran' });
  });

  // A name that left the tree must leave the policy, whatever removed its row: a
  // member collection created under it later would otherwise be read tree-wide.
  it('(g) a member collection reusing a tree name is read by its own unit only', async () => {
    const leaked = async (name: string) => {
      await asTenant(db, B.id, async (trx) => {
        await sql`INSERT INTO zv_revisions (collection, record_id, action, data, tenant_id)
                  VALUES (${name}, 'r1', 'create', '{}'::jsonb, ${B.id}::uuid)`.execute(trx);
        await sql`INSERT INTO zv_record_comments (collection, record_id, comment, tenant_id)
                  VALUES (${name}, 'r1', 'b', ${B.id}::uuid)`.execute(trx);
        await sql`INSERT INTO zv_sync_tombstones (tenant_id, collection, row_id)
                  VALUES (${B.id}::uuid, ${`zvd_${name}`}, ${crypto.randomUUID()}::uuid)`.execute(
          trx,
        );
      });
      return withTenantIsolation(
        A.id,
        async (trx) => ({
          revisions: (
            await sql`SELECT record_id FROM zv_revisions WHERE collection = ${name}`.execute(trx)
          ).rows.length,
          comments: (
            await sql`SELECT id FROM zv_record_comments WHERE collection = ${name}`.execute(trx)
          ).rows.length,
          tombstones: (
            await sql`SELECT row_id FROM zv_sync_tombstones
                       WHERE collection = ${`zvd_${name}`}`.execute(trx)
          ).rows.length,
        }),
        { userId: uA.userId },
      );
    };
    const none = { revisions: 0, comments: 0, tombstones: 0 };
    const tree = (name: string) =>
      DDLManager.createCollection(db, {
        name,
        readReach: 'tree',
        fields: [text('name')],
      } as never);
    const member = (name: string) =>
      DDLManager.createCollection(db, { name, fields: [text('name')] } as never);
    // The engine's drop.
    const X = `t74sx_${SFX}`;
    await tree(X);
    await DDLManager.dropCollection(db, X, { force: true });
    await member(X);
    // The row alone, as the failed-create cleanup (ddl-queue) and the POST rollback
    // (routes/collections) remove it, and as an operator's SQL would.
    const Y = `t74sy_${SFX}`;
    await tree(Y);
    await sql`DROP TABLE ${sql.table(`zvd_${Y}`)} CASCADE`.execute(db);
    await sql`DELETE FROM zvd_collections WHERE name = ${Y}`.execute(db);
    await member(Y);
    try {
      expect({ dropped: await leaked(X), rowDeleted: await leaked(Y) }).toEqual({
        dropped: none,
        rowDeleted: none,
      });
    } finally {
      for (const n of [X, Y]) {
        await sql`DELETE FROM zv_revisions WHERE collection = ${n}`.execute(db);
        await sql`DELETE FROM zv_record_comments WHERE collection = ${n}`.execute(db);
        await sql`DELETE FROM zv_sync_tombstones WHERE collection = ${`zvd_${n}`}`.execute(db);
        await dropTestCollection(db, n);
      }
    }
  });

  // Last: it takes the tree off REG and TAG.
  it('(f) tenant_tree_read names exactly the tree collections; boot puts it back', async () => {
    const satellites = ['zv_record_comments', 'zv_revisions', 'zv_sync_tombstones'];
    const policies = async () =>
      (
        await sql<{ t: string; qual: string }>`
          SELECT tablename AS t, qual FROM pg_policies
           WHERE schemaname = 'public' AND policyname = 'tenant_tree_read'
             AND tablename = ANY (${satellites}::text[])
           ORDER BY 1`.execute(db)
      ).rows;
    const named = (await policies()).map((p) => [
      p.t,
      p.qual.includes(p.t === 'zv_sync_tombstones' ? `zvd_${REG}` : `${REG}`),
    ]);
    expect(named).toEqual(satellites.map((t) => [t, true]));

    // The boot reconcile restores a policy that went missing.
    await sql`DROP POLICY tenant_tree_read ON zv_revisions`.execute(db);
    await reconcileExtensionTenantRLS(db);
    expect((await policies()).map((p) => p.t)).toEqual(satellites);

    // And rewrites nothing that already holds: a DROP + CREATE is an ACCESS
    // EXCLUSIVE lock on zv_revisions, at every boot and every reach write.
    const oids = async () =>
      (
        await sql<{ oid: string }>`
          SELECT oid::text FROM pg_policy WHERE polname = 'tenant_tree_read'
             AND polrelid = ANY (${satellites}::regclass[]) ORDER BY 1`.execute(db)
      ).rows.map((r) => r.oid);
    const held = await oids();
    await reconcileSatelliteTreeRead(db);
    await reconcileExtensionTenantRLS(db);
    // A reach write that leaves the tree set as it is.
    await DDLManager.setReach(db, REG, { writeReach: 'member' });
    expect(await oids()).toEqual(held);

    // A name only SQL round the engine can store is refused, never left out in silence.
    const odd = `Odd-${SFX}`;
    await sql`INSERT INTO zvd_collections (name, read_reach) VALUES (${odd}, 'tree')`.execute(db);
    try {
      await expect(reconcileSatelliteTreeRead(db)).rejects.toThrow('cannot be named in a policy');
    } finally {
      await sql`DELETE FROM zvd_collections WHERE name = ${odd}`.execute(db);
    }

    await DDLManager.setReach(db, REG, { readReach: 'member', writeReach: 'member' });
    await DDLManager.dropCollection(db, TAG, { force: true });
    const left = await policies();
    expect(left.filter((p) => p.qual.includes(REG) || p.qual.includes(TAG))).toEqual([]);
    // Absent, not empty, once no collection reads the tree: member policies unchanged.
    const tree = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM zvd_collections WHERE read_reach = 'tree'`.execute(db);
    expect(left.length).toBe((tree.rows[0]?.n ?? 0) > 0 ? 3 : 0);
  });

  it("(l) the owning extension reveals a child row's secret to the subtree reader, not to a sibling", async () => {
    const res = await call(uB, B, 'POST', `/api/data/${SEC}`, { label: 'b-sec', tok: 's3cret' });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const reveal = (u: Member, t: Unit) =>
      withTenantIsolation(
        t.id,
        async (trx) => {
          const recs: Record<string, unknown>[] = [{ id }];
          await secretReveal(trx, t.id, EXT)(SEC, recs);
          return recs[0]!.tok;
        },
        { userId: u.userId },
      );
    expect({
      own: await reveal(uB, B),
      parent: await reveal(uR, ROOT),
      sibling: await reveal(uA, A),
      other: await reveal(uO, OTHER),
    }).toEqual({ own: 's3cret', parent: 's3cret', sibling: undefined, other: undefined });
  });
});
