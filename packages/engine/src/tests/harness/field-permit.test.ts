/**
 * ADR 0102 d4, d7, d8: an instance administrator permits a field to link records
 * its writer cannot read (`zv_field_permits`). Then the write asks only that
 * the target exists, and a missing one answers as it does without the permit.
 *
 * And whose links an extension's job makes: a public route's job is judged as
 * `public`, a scheduled job for existence only.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getAuth } from '../../lib/auth.js';
import { DDLManager, jobQueue } from '../../lib/data/index.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { jobQueueName } from '../../lib/extensions/jobs.js';
import { DEFAULT_TENANT_ID } from '../../lib/route-db.js';
import { serialize } from '../../lib/schema-artifact/export.js';
import {
  createRlsPolicy,
  deleteRlsPolicy,
  getEnforcer,
  invalidateAllPermissionCaches,
} from '../../lib/tenancy/index.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import {
  asAuditOwner,
  asEveryTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  drainFlowJobs,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
  jobOutcome,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';

const d = harnessAvailable() ? describe : describe.skip;
const TAG = `${Date.now()}`.slice(-9);
/** The target. A member and `public` read every row but the ones labelled `ghost`. */
const BOX = `fpm_box_${TAG}`;
const ITEM = `fpm_item_${TAG}`;
const EXT = `fpm-${TAG}`;

type Body = Record<string, unknown>;
/** Every field of ITEM that links to BOX, with the value that links it to `id`. */
const LINKS: Record<string, (id: string) => unknown> = {
  one: (id) => id,
  box: (id) => id,
  keyed: (id) => id,
  tags: (id) => [id],
  about: (id) => [{ collection: BOX, id }],
};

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

d('a field permitted to link unreadable records (ADR 0102)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let seen = '';
  let ghost = '';
  const policies: string[] = [];

  const send = async (cookie: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const made = async (res: Response | Promise<Response>): Promise<string> => {
    const r = await res;
    const body = (await r.json()) as { id: string };
    expect({ status: r.status, body }).toMatchObject({ status: 201 });
    return body.id;
  };
  const item = (body: Body, cookie = member) => send(cookie, 'POST', `/api/data/${ITEM}`, body);
  const give = (field_name: string, cookie = god, collection_name = ITEM) =>
    send(cookie, 'POST', '/api/admin/field-permits', {
      collection_name,
      field_name,
      permit: 'link_unreadable',
    });
  const permitted = async (field: string, run: () => Promise<unknown>) => {
    const res = await give(field);
    expect(res.status, await res.clone().text()).toBe(201);
    const { field_permit } = (await res.json()) as { field_permit: { id: string } };
    try {
      await run();
    } finally {
      const gone = await send(god, 'DELETE', `/api/admin/field-permits/${field_permit.id}`);
      expect(gone.status).toBe(200);
    }
  };
  const permitsOn = async (collection: string) =>
    (
      await sql<{ f: string }>`SELECT field_name AS f FROM zv_field_permits
                                WHERE collection_name = ${collection} ORDER BY 1`.execute(db)
    ).rows.map((r) => r.f);
  /** How many statements that read `table` the write in `run` sends. */
  const reads = async (table: string, run: () => Promise<unknown>): Promise<number> => {
    type Execute = (this: object, q: { sql?: string }) => Promise<unknown>;
    const probe = await db.getExecutor().provideConnection(async (c) => c);
    const proto = Object.getPrototypeOf(probe) as { executeQuery: Execute };
    const original = proto.executeQuery;
    let n = 0;
    proto.executeQuery = function (this: object, q: { sql?: string }) {
      if (q.sql?.includes(`"${table}"`)) n++;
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
    await DDLManager.createCollection(db, { name: BOX, fields: [text('label')] } as never);
    const link = (name: string, type: string) => ({
      ...text(name),
      type,
      options: { related_collection: BOX, on_delete: 'SET NULL' },
    });
    await DDLManager.createCollection(db, {
      name: ITEM,
      fields: [
        text('name'),
        text('code', { unique: true }),
        link('one', 'm2o'),
        link('box', 'reference'),
        { ...text('keyed'), type: 'uuid' },
        { ...text('tags'), type: 'm2m', options: { related_collection: BOX } },
        { ...text('about'), type: 'm2a' },
        { ...text('loose'), type: 'uuid' },
      ],
    } as never);
    await made(
      send(god, 'POST', '/api/relations', {
        name: `fpm_keyed_${TAG}`,
        type: 'm2o',
        source_collection: ITEM,
        source_field: 'keyed',
        target_collection: BOX,
      }),
    );
    const actions = ['read', 'create', 'update', 'delete'];
    member = (
      await createMemberSession(app, db, {
        grants: [BOX, ITEM].map((collection) => ({ collection, actions })),
      })
    ).cookie;
    seen = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'seen' }));
    ghost = await made(send(god, 'POST', `/api/data/${BOX}`, { label: 'ghost' }));
    for (const role of ['member', 'public']) {
      const { id } = await createRlsPolicy({
        collection: BOX,
        role,
        filter_field: 'label',
        filter_op: 'neq',
        filter_value_source: 'static:ghost',
      } as never);
      policies.push(id);
    }
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const id of policies) await deleteRlsPolicy(id).catch(() => {});
    for (const c of [ITEM, BOX]) await dropTestCollection(db, c).catch(() => {});
  });

  describe('who gives it', () => {
    it('an instance administrator alone, over HTTP, and it is audited', async () => {
      for (const cookie of ['', member]) {
        const res = await give('box', cookie);
        expect(res.status).toBe(cookie ? 403 : 401);
        expect((await send(cookie, 'GET', '/api/admin/field-permits')).status).toBe(res.status);
      }
      expect(await permitsOn(ITEM)).toEqual([]);
      const { field_permit } = (await (await give('box')).json()) as { field_permit: Body };
      expect(field_permit).toMatchObject({
        collection_name: ITEM,
        field_name: 'box',
        permit: 'link_unreadable',
      });
      // Given twice, it is one row.
      expect(((await (await give('box')).json()) as { field_permit: Body }).field_permit.id).toBe(
        field_permit.id,
      );
      const list = await send(god, 'GET', `/api/admin/field-permits?collection=${ITEM}`);
      expect(await list.json()).toEqual({ field_permits: [field_permit] });
      const path = `/api/admin/field-permits/${field_permit.id}`;
      expect((await send(member, 'DELETE', path)).status).toBe(403);
      expect((await send(god, 'DELETE', path)).status).toBe(200);
      expect((await send(god, 'DELETE', path)).status).toBe(404);
      const bad = await send(god, 'DELETE', '/api/admin/field-permits/nope');
      expect(bad.status).toBe(400);
      const { rows } = await asEveryTenant(db, (trx) =>
        sql<{ event_type: string; metadata: Body }>`
          SELECT event_type, metadata FROM zv_audit_log
           WHERE resource_type = 'field_permit' AND resource_id = ${field_permit.id as string}
           ORDER BY created_at`.execute(trx),
      );
      expect(rows.map((r) => r.event_type)).toEqual([
        'permission.granted',
        'permission.granted',
        'permission.revoked',
      ]);
      for (const { metadata } of rows) {
        expect(metadata).toMatchObject({ collection_name: ITEM, field_name: 'box' });
      }
    });

    it('not a field that is not there, nor one that makes no link, nor another permit', async () => {
      for (const [field, why] of [
        ['nope', /has no field "nope"/],
        ['name', /is no relation/],
        ['loose', /is no relation/],
      ] as const) {
        const res = await give(field);
        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({
          code: 'validation_failed',
          detail: expect.stringMatching(why),
          errors: [{ pointer: '/field_name' }],
        });
      }
      expect((await give('box', god, 'fpm_none')).status).toBeGreaterThanOrEqual(400);
      const other = await send(god, 'POST', '/api/admin/field-permits', {
        collection_name: ITEM,
        field_name: 'box',
        permit: 'anything',
      });
      expect(other.status).toBeGreaterThanOrEqual(400);
      await expect(
        sql`INSERT INTO zv_field_permits (collection_name, field_name, permit)
            VALUES (${ITEM}, 'box', 'anything')`.execute(db),
      ).rejects.toThrow(/check constraint/);
      expect(await permitsOn(ITEM)).toEqual([]);
    });
  });

  describe('what it opens', () => {
    /** Every way a client writes a link, as `[what, write]`. */
    const ways = (field: string, row: string): [string, (id: string) => Promise<Response>][] => {
      const v = (id: string) => ({ [field]: LINKS[field]!(id) });
      const bulk = (method: string, records: Body[]) =>
        send(member, method, `/api/data/${ITEM}/bulk`, { records });
      return [
        ['create', (id) => item(v(id))],
        ['update', (id) => send(member, 'PATCH', `/api/data/${ITEM}/${row}`, v(id))],
        ['bulk create', (id) => bulk('POST', [{ name: 'first' }, v(id)])],
        ['bulk update', (id) => bulk('PATCH', [{ id: row, ...v(id) }])],
        [
          'batch',
          (id) =>
            send(member, 'POST', '/api/data', {
              operations: [
                { op: 'create', collection: ITEM, data: { name: 'first' } },
                { op: 'create', collection: ITEM, data: v(id) },
              ],
            }),
        ],
        [
          'upsert',
          (id) => send(member, 'POST', `/api/data/${ITEM}?on=code`, { code: field, ...v(id) }),
        ],
      ];
    };

    for (const field of Object.keys(LINKS)) {
      it(`${field}: unreadable targets link, a missing one answers as before, no other field is opened`, async () => {
        const row = await made(item({ name: field }));
        const missing = crypto.randomUUID();
        const before: string[] = [];
        for (const [what, write] of ways(field, row)) {
          const no = await answer(await write(missing));
          expect({ what, status: JSON.parse(no).status }).toEqual({ what, status: 422 });
          expect(await answer(await write(ghost))).toBe(no);
          before.push(no);
        }
        await permitted(field, async () => {
          const clear = { [field]: ['tags', 'about'].includes(field) ? [] : null };
          for (const [i, [what, write]] of ways(field, row).entries()) {
            expect({ what, said: await answer(await write(missing)) }).toEqual({
              what,
              said: before[i]!,
            });
            const res = await write(ghost);
            expect(res.ok, `${what}: ${await res.clone().text()}`).toBe(true);
            expect((await send(god, 'PATCH', `/api/data/${ITEM}/${row}`, clear)).status).toBe(200);
          }
          for (const other of Object.keys(LINKS).filter((f) => f !== field)) {
            const res = await item({ [other]: LINKS[other]!(ghost) });
            expect({ other, status: res.status }).toEqual({ other, status: 422 });
          }
        });
        // Taken back, it is refused again; the links made stay.
        expect((await item({ [field]: LINKS[field]!(ghost) })).status).toBe(422);
      });
    }

    it('a list with a missing link beside an unreadable one is refused at the missing one', async () => {
      const at = async (body: Body) =>
        ((await (await item(body)).json()) as { errors?: { pointer: string }[] }).errors?.map(
          (e) => e.pointer,
        );
      const missing = crypto.randomUUID();
      for (const field of ['tags', 'about']) {
        const list = (ids: string[]) => ({
          [field]: ids.flatMap((id) => LINKS[field]!(id) as unknown[]),
        });
        expect(await at(list([seen, ghost, missing]))).toEqual([`/${field}/1`, `/${field}/2`]);
        await permitted(field, async () => {
          expect(await at(list([seen, ghost, missing]))).toEqual([`/${field}/2`]);
        });
      }
    });

    it('a sync push, whose answer for a missing one stays the same', async () => {
      const push = async (box: string) => {
        const res = await send(member, 'POST', '/api/sync/push', {
          operations: [
            {
              collection: ITEM,
              operation: 'create',
              recordId: crypto.randomUUID(),
              payload: { box },
            },
          ],
        });
        return (await res.text()).replace(/"recordId":"[^"]*"/g, '');
      };
      const missing = crypto.randomUUID();
      const no = await push(missing);
      expect(no).toContain('/operations/0/payload/box');
      expect(await push(ghost)).toBe(no);
      await permitted('box', async () => {
        expect(await push(missing)).toBe(no);
        expect(await push(ghost)).toContain('"status":"ok"');
      });
    });

    it('a key that may only create', async () => {
      const res = await send(god, 'POST', '/api/api-keys', {
        name: `fpm-${TAG}`,
        scopes: [{ collection: ITEM, actions: ['create'] }],
      });
      const { key } = (await res.json()) as { key: string };
      const post = async (body: Body) =>
        app.request(`/api/data/${ITEM}`, {
          method: 'POST',
          headers: { 'x-api-key': key, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await post({ box: seen })).status).toBe(422);
      await permitted('box', async () => {
        await made(post({ box: seen }));
        expect((await post({ box: crypto.randomUUID() })).status).toBe(422);
      });
    });

    it('the permit is read once, and only by a write whose target was refused', async () => {
      const cost = (body: Body) => reads('zv_field_permits', () => item(body));
      expect(await cost({ name: 'x' })).toBe(0);
      expect(await cost({ box: seen, tags: [seen] })).toBe(0);
      const records = [{ box: ghost }, { box: ghost }, { box: ghost }];
      await permitted('box', async () => {
        expect(
          await reads('zv_field_permits', () =>
            send(member, 'POST', `/api/data/${ITEM}/bulk`, { records }),
          ),
        ).toBe(1);
      });
    });
  });

  describe("an action's own new records (d5)", () => {
    const EXT_A = `fpma-${TAG}`;
    let door: Hono;
    let fx: WorkerFixtures;
    let sender = '';
    const act = (name: string, input: unknown) =>
      door.request(`/ext/${EXT_A}/actions/${name}`, {
        method: 'POST',
        headers: { cookie: sender, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });

    beforeAll(async () => {
      door = new Hono();
      door.use('/ext/*', sessionPrefetch(getAuth(), db));
      door.use('/ext/*', tenantMiddleware);
      door.use('/ext/*', extensionAuthGate(getAuth() as never, db));
      fx = workerFixtures(db, door);
      const both = {
        permission: { resource: ITEM, action: 'create' },
        input: { type: 'object' },
        writes: [ITEM, BOX],
      };
      await fx.load(
        EXT_A,
        `const link = (field, id) =>
          ({ [field]: field === 'tags' ? [id] : field === 'about' ? [{ collection: '${BOX}', id }] : id });
        const box = async (host) => (await host.collections.insert('${BOX}', { label: 'own' })).id;
        export default {
          name: '${EXT_A}',
          actions: {
            both: async ({ field, id }, host) => {
              const own = await box(host);
              const item = await host.collections.insert('${ITEM}', link(field, id ?? own));
              if (!id) await host.collections.update('${ITEM}', item.id, link(field, await box(host)));
              return { own };
            },
            gone: async (_input, host) => {
              const own = await box(host);
              await host.collections.delete('${BOX}', own.toUpperCase());
              await host.collections.insert('${ITEM}', link('about', own));
            },
          },
          async register() {},
        };`,
        {
          permissions: ['data:write'],
          collections: [ITEM],
          actions: [
            { name: 'both', ...both },
            { name: 'gone', ...both },
          ],
        },
      );
      invalidateActivationCache();
      // May send, and read nothing of what it sends to.
      sender = (
        await createMemberSession(app, db, {
          grants: [
            { collection: BOX, actions: ['create', 'delete'] },
            { collection: ITEM, actions: ['create', 'update'] },
          ],
        })
      ).cookie;
    }, 60_000);

    afterAll(async () => {
      invalidateActivationCache();
      await fx?.stop();
      if (db) await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT_A}`.execute(db);
    });

    it('link in the run that made them; another record, or in another run, does not', async () => {
      for (const field of Object.keys(LINKS)) {
        const res = await act('both', { field });
        const said = await res.text();
        expect({ field, status: res.status, said }).toMatchObject({ field, status: 200 });
        const { own } = (JSON.parse(said) as { result: { own: string } }).result;
        for (const id of [own, ghost, seen, crypto.randomUUID()]) {
          expect({ field, status: (await act('both', { field, id })).status }).toEqual({
            field,
            status: 422,
          });
        }
        // Nor through the data API, by the same person.
        expect((await item({ [field]: LINKS[field]!(own) }, sender)).status).toBe(422);
      }
    }, 60_000);

    it('not once the run deleted them, though an m2a link has no foreign key', async () => {
      expect((await act('gone', {})).status).toBe(422);
    });
  });

  describe('how long it lasts', () => {
    const OWN = `fpm_own_${TAG}`;
    const fresh = async () => {
      await DDLManager.createCollection(db, {
        name: OWN,
        fields: [
          text('name'),
          ...['a', 'b'].map((n) => ({
            ...text(n),
            type: 'm2o',
            options: { related_collection: BOX, on_delete: 'SET NULL' },
          })),
        ],
      } as never);
      for (const f of ['a', 'b']) expect((await give(f, god, OWN)).status).toBe(201);
    };
    afterAll(async () => {
      // The real drop: the last test leaves permits on it.
      if (db) await DDLManager.dropCollection(db, OWN).catch(() => {});
    });

    it('follows the field through a rename, goes with the field, and with the collection', async () => {
      await fresh();
      const field = `/api/collections/${OWN}/fields`;
      expect((await send(god, 'PATCH', `${field}/a`, { new_name: 'c' })).status).toBe(200);
      expect(await permitsOn(OWN)).toEqual(['b', 'c']);
      expect((await send(god, 'DELETE', `${field}/b`)).status).toBe(200);
      expect(await permitsOn(OWN)).toEqual(['c']);
      await DDLManager.dropCollection(db, OWN);
      expect(await permitsOn(OWN)).toEqual([]);
      await dropTestCollection(db, OWN);
    });

    it('goes when the collection it links to is dropped, though its field stays', async () => {
      const target = `fpm_far_${TAG}`;
      const make = () =>
        DDLManager.createCollection(db, { name: target, fields: [text('label')] } as never);
      await make();
      const options = { related_collection: target, on_delete: 'SET NULL' };
      await DDLManager.createCollection(db, {
        name: OWN,
        fields: [
          { ...text('a'), type: 'm2o', options },
          { ...text('b'), type: 'uuid' },
        ],
      } as never);
      await made(
        send(god, 'POST', '/api/relations', {
          name: `fpm_far_${TAG}`,
          type: 'm2o',
          source_collection: OWN,
          source_field: 'b',
          target_collection: target,
        }),
      );
      for (const f of ['a', 'b']) expect((await give(f, god, OWN)).status).toBe(201);
      await DDLManager.dropCollection(db, target, { force: true });
      expect(await permitsOn(OWN)).toEqual([]);
      await DDLManager.dropCollection(db, OWN);
    });

    it("is part of the instance's schema files", async () => {
      await fresh();
      const { files } = (await (await send(god, 'GET', '/api/admin/schema/export')).json()) as {
        files: Record<string, string>;
      };
      const path = `collections/${OWN}.json`;
      const file = JSON.parse(files[path]!);
      expect(file.fieldPermits).toEqual([
        { field: 'a', permit: 'link_unreadable' },
        { field: 'b', permit: 'link_unreadable' },
      ]);
      const run = (route: string, fieldPermits: unknown) =>
        send(god, 'POST', `/api/admin/schema/${route}`, {
          files: { ...files, [path]: serialize({ ...file, fieldPermits }) },
        });
      const steps = async (res: Response) =>
        ((await res.json()) as { steps: { action: string }[] }).steps.map((s) => s.action);
      expect(await steps(await run('plan', file.fieldPermits))).toEqual([]);

      const less = [file.fieldPermits[1]];
      const applied = await run('apply', less);
      expect(await jobOutcome(app, applied.clone() as Response, { cookie: god })).toBe('completed');
      expect(await steps(applied)).toHaveLength(1);
      expect(await permitsOn(OWN)).toEqual(['b']);
      expect(await jobOutcome(app, await run('apply', file.fieldPermits), { cookie: god })).toBe(
        'completed',
      );
      expect(await permitsOn(OWN)).toEqual(['a', 'b']);
      for (const [field, why] of [
        ['nope', /has no field/],
        ['name', /is no relation/],
      ] as const) {
        const res = await run('plan', [{ field, permit: 'link_unreadable' }]);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(await res.text()).toMatch(why);
      }
    });

    it('no code that runs as the request writes it', async () => {
      const as = (statement: string) =>
        db.transaction().execute(async (trx) => {
          await sql`SET LOCAL ROLE zveltio_rls`.execute(trx);
          await sql.raw(statement).execute(trx);
        });
      await as('SELECT count(*) FROM zv_field_permits');
      for (const statement of [
        `INSERT INTO zv_field_permits (collection_name, field_name, permit)
         VALUES ('${ITEM}', 'box', 'link_unreadable')`,
        "UPDATE zv_field_permits SET field_name = 'x'",
        'DELETE FROM zv_field_permits',
      ]) {
        await expect(as(statement)).rejects.toThrow(/permission denied/);
      }
    });
  });

  describe('a job links', () => {
    let door: Hono;
    let fx: WorkerFixtures;
    const queue = jobQueueName(EXT, 'take');

    /** What each run of the job left: its outcome, and the rows it made. */
    const ran = async (id: string) => {
      for (let i = 0; i < 200; i++) {
        const { rows } = await asEveryTenant(db, (trx) =>
          sql<{ metadata: { outcome: string; error?: string } }>`
            SELECT metadata FROM zv_audit_log
             WHERE event_type = 'extension.job.executed' AND metadata->>'jobId' = ${id}
             ORDER BY created_at`.execute(trx),
        );
        if (rows.length > 0) return rows.map((r) => r.metadata);
        await Bun.sleep(100);
      }
      throw new Error('the job did not run');
    };
    /** Through the public route. */
    const hook = async (row: Body, first?: Body) => {
      const res = await door.request(`/ext/${EXT}/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ row, first }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return ran(((await res.json()) as { id: string }).id);
    };
    /** As the engine queues it: `payload` is what a job holds in the queue. */
    const queued = async (enqueuedBy: string, row: Body, author: string | null = null) => {
      const id = await jobQueue()!.send(queue, {
        tenantId: DEFAULT_TENANT_ID,
        enqueuedBy,
        author,
        input: { row },
      });
      return ran(id!);
    };
    const missingOne =
      /references a record that does not exist|no record with this id|A linked record does not exist|The data API answered 422/;

    beforeAll(async () => {
      const e = await getEnforcer();
      await e.addPolicy('public', '*', BOX, 'read');
      await invalidateAllPermissionCaches();
      door = new Hono();
      door.use('/ext/*', sessionPrefetch(getAuth(), db));
      door.use('/ext/*', tenantMiddleware);
      door.use('/ext/*', extensionAuthGate(getAuth() as never, db));
      fx = workerFixtures(db, door);
      await fx.load(
        EXT,
        `export default {
          name: '${EXT}',
          routes: {
            hook: async (request, { host }) =>
              Response.json({ id: await host.enqueue('take', await request.json()) }),
          },
          async register() {},
        };`,
        {
          permissions: ['data:system'],
          routes: [{ method: 'POST', path: '/hook', access: 'public', handler: 'hook' }],
          jobs: [
            {
              name: 'take',
              input: {
                type: 'object',
                properties: { row: { type: 'object' }, first: { type: 'object' } },
                required: ['row'],
              },
              reads: [BOX],
              writes: [ITEM, BOX],
              fromPublicRoutes: ['/hook'],
              retry: { limit: 0 },
            },
          ],
        },
        {
          files: {
            'engine/jobs.js': `export default {
              take: async ({ row, first }, host) => {
                if (first) row.box = (await host.collections.insert('${BOX}', first)).id;
                await host.collections.insert('${ITEM}', row);
              },
            };`,
          },
        },
      );
      invalidateActivationCache();
    }, 60_000);

    afterAll(async () => {
      invalidateActivationCache();
      await fx?.stop();
      if (!db) return;
      await (await getEnforcer()).removePolicy('public', '*', BOX, 'read');
      await sql`DELETE FROM zv_extension_registry WHERE name = ${EXT}`.execute(db);
      await sql`DELETE FROM pgboss.job WHERE name LIKE ${`ext.${EXT}%`}`
        .execute(db)
        .catch(() => {});
      await asAuditOwner(db, (trx) =>
        sql`DELETE FROM zv_audit_log WHERE metadata->>'extension' = ${`ext:${EXT}`}
               OR resource_id LIKE ${`${EXT}:%`}`.execute(trx),
      );
    });

    it("a stranger's request queued only to what `public` may read, or where permitted", async () => {
      for (const [field, value] of Object.entries(LINKS)) {
        const link = (id: string) => ({ [field]: value(id) });
        expect({ field, ran: await hook(link(seen)) }).toMatchObject({
          field,
          ran: [{ outcome: 'success' }],
        });
        const [hidden, missing] = [await hook(link(ghost)), await hook(link(crypto.randomUUID()))];
        expect({ field, ...hidden[0] }).toMatchObject({ field, outcome: 'failure' });
        expect(hidden[0]!.error).toMatch(missingOne);
        expect(hidden[0]!.error).toBe(missing[0]!.error!);
        await permitted(field, async () => {
          expect(await hook(link(ghost))).toMatchObject([{ outcome: 'success' }]);
          expect((await hook(link(crypto.randomUUID())))[0]!.error).toBe(missing[0]!.error!);
        });
      }
    }, 120_000);

    it('and to what its own run created, which `public` may not read either', async () => {
      const mine = await hook({}, { label: 'ghost' });
      expect(mine).toMatchObject([{ outcome: 'success' }]);
    }, 30_000);

    it('a flow it starts is asked the same, and may link what the job wrote', async () => {
      const role = `fpm_role_${TAG}`;
      const e = await getEnforcer();
      for (const a of ['read', 'create']) await e.addPolicy(role, '*', ITEM, a);
      await invalidateAllPermissionCaches();
      const flowRow = await asTenant(db, DEFAULT_TENANT_ID, (trx) =>
        sql<{ id: string }>`
          INSERT INTO zv_flows (tenant_id, name, trigger_type, trigger_config, is_active, run_as_role)
          VALUES (${DEFAULT_TENANT_ID}, ${role}, 'on_create', ${{ collection: ITEM }}::jsonb, true, ${role})
          RETURNING id::text AS id`.execute(trx),
      );
      const flow = flowRow.rows[0]!.id;
      const copy = {
        collection: ITEM,
        data: {
          name: 'copy',
          box: '{{trigger.record.name}}',
          about: [{ collection: ITEM, id: '{{trigger.record.id}}' }],
        },
      };
      await sql`INSERT INTO zv_flow_steps (flow_id, step_order, name, type, config, on_error)
                VALUES (${flow}, 0, 's0', 'create_record', ${copy}::jsonb, 'stop')`.execute(db);
      const last = async () => {
        await drainFlowJobs(db);
        const { rows } = await sql<{ status: string; error: string | null }>`
          SELECT status, error FROM zv_flow_runs WHERE flow_id = ${flow}
           ORDER BY started_at DESC LIMIT 1`.execute(db);
        return rows[0]!;
      };
      try {
        expect(await hook({ name: seen })).toMatchObject([{ outcome: 'success' }]);
        expect(await last()).toEqual({ status: 'success', error: null });
        expect(await hook({ name: ghost })).toMatchObject([{ outcome: 'success' }]);
        const hidden = await last();
        expect(hidden).toMatchObject({
          status: 'failed',
          error: expect.stringMatching(missingOne),
        });
        await hook({ name: crypto.randomUUID() });
        expect(await last()).toEqual(hidden);

        // Run again from its dead letter, it is a stranger's still.
        const dead = await sql<{ id: string }>`
          SELECT id::text AS id FROM zv_flow_dlq WHERE flow_id = ${flow}
           ORDER BY created_at LIMIT 1`.execute(db);
        const again = await send(god, 'POST', `/api/flows/dlq/${dead.rows[0]!.id}/retry`);
        expect(again.status).toBe(202);
        const listed = async () =>
          (
            await sql<{ n: number; error: string }>`
              SELECT max(attempt_count)::int AS n, max(error) AS error FROM zv_flow_dlq
               WHERE flow_id = ${flow}`.execute(db)
          ).rows[0]!;
        for (let i = 0; i < 100 && (await listed()).n < 2; i++) await Bun.sleep(50);
        expect(await listed()).toEqual({ n: 2, error: hidden.error! });

        // A member's write starts it as before: existence only.
        await made(item({ name: ghost }));
        expect(await last()).toEqual({ status: 'success', error: null });
      } finally {
        for (const t of ['zv_flow_dlq', 'zv_flow_runs', 'zv_flow_steps'])
          await sql`DELETE FROM ${sql.table(t)} WHERE flow_id = ${flow}`.execute(db);
        await asEveryTenant(db, (trx) => sql`DELETE FROM zv_flows WHERE id = ${flow}`.execute(trx));
        await e.removeFilteredPolicy(0, role);
        await invalidateAllPermissionCaches();
      }
    }, 60_000);

    it('a job already in the queue when the engine was updated is judged alike', async () => {
      // What `sendJob` stored before ADR 0102 is what it stores now.
      const [run] = await queued(`ext:${EXT}:route`, { box: ghost });
      expect(run).toMatchObject({ outcome: 'failure', error: expect.stringMatching(missingOne) });
    }, 30_000);

    it("a schedule queued asks existence only; a person's asks theirs", async () => {
      for (const value of [{ box: ghost }, { tags: [ghost] }, { about: LINKS.about!(ghost) }]) {
        expect(await queued(`ext:${EXT}:schedule`, value)).toMatchObject([{ outcome: 'success' }]);
      }
      const [no] = await queued(`ext:${EXT}:schedule`, { box: crypto.randomUUID() });
      expect(no).toMatchObject({ outcome: 'failure', error: expect.stringMatching(missingOne) });
    }, 60_000);
  });
});
