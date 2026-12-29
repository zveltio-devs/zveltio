/**
 * Extension actions (RFC v3 "Actions"): `POST /ext/<name>/actions/<action>`.
 *
 * The engine owns everything around the function: the caller's Casbin check on
 * the declared permission, the JSON Schema input, the declared collections, the
 * request transaction the action runs in, and one audit row per run. The
 * extension is loaded by the engine's own loader behind the engine's own
 * `/ext/*` chain (prefetch, tenant transaction, auth gate), as `index.ts`
 * mounts it — the transaction and the identity are the real ones.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { ManifestSchema } from '../../lib/extensions/manifest-schema.js';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { DDLManager } from '../../lib/data/index.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { getAuth } from '../../lib/auth.js';
import { sessionPrefetch } from '../../middleware/session-prefetch.js';
import { tenantMiddleware } from '../../middleware/tenant.js';
import { extensionAuthGate } from '../../middleware/extension-auth-gate.js';
import {
  asAuditOwner,
  asDefaultTenant,
  asEveryTenant,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';
import { type WorkerFixtures, workerFixtures } from '../../testing/worker-fixture.js';
import { getEnforcer, invalidateAllPermissionCaches } from '../../lib/tenancy/permissions.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/tenant-manager.js';
import { effectiveTimeZone } from '../../lib/tenancy/timezone.js';
import { _setConnectionTracing, tracedAcquisitionSite } from '../../db/connection-trace.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const C = `act_${STAMP}`;
const CU = `act_u_${STAMP}`;
const RES = `act_res_${STAMP}`;
/** Of an extension that is not installed. */
const ABSENT = `act_absent_${STAMP}`;
const EXT = `act-ext-${STAMP}`;
const NOCAP = `act-nocap-${STAMP}`;
const NOTRX = `act-notrx-${STAMP}`;
const SENS = `act_sens_${STAMP}`;
const SENSEXT = `act-sens-${STAMP}`;

const labelInput = {
  type: 'object',
  properties: { label: { type: 'string', minLength: 1 } },
  required: ['label'],
  additionalProperties: false,
};

/** What a bundle carries of the SDK's `ActionRefusal`, and every action of `EXT`. */
const REFUSAL = `
const ACTION_REFUSAL = Symbol.for('zveltio.extension.action-refusal');
class ActionRefusal extends Error {
  [ACTION_REFUSAL] = true;
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}`;
const entry = `${REFUSAL}
export default {
  name: '${EXT}',
  async register() {},
  actions: {
    addItem: async (input, host) => {
      const rec = await host.collections.insert('${C}', input);
      return host.collections.read('${C}', String(rec.id));
    },
    addThenThrow: async (input, host) => {
      await host.collections.insert('${C}', input);
      throw new Error('the action failed after writing');
    },
    // A database refusal has its slug as \`code\`.
    addTwice: async (_input, host) => {
      await host.collections.insert('${CU}', { code: 'twice' });
      try {
        await host.collections.insert('${CU}', { code: 'twice' });
      } catch (err) {
        const { code, errors } = err;
        throw new ActionRefusal(409, 'caught', JSON.stringify({ code, errors }));
      }
      return null;
    },
    addThenRefuse: async (input, host) => {
      await host.collections.insert('${C}', input);
      throw new ActionRefusal(409, 'item_conflicts', 'This item conflicts with another.');
    },
    // Another SDK copy's refusal: what an extension bundling its own throws.
    refuseOddly: async (input) => {
      throw Object.assign(new Error('odd'), {
        [Symbol.for('zveltio.extension.action-refusal')]: true,
        status: input.status,
        code: 'odd',
      });
    },
    zone: async (_input, host) => host.timezone,
    beside: async (input, host) => {
      const list = () => host.collections.list(input.absent ? '${ABSENT}' : '${CU}');
      return list().then(() => 200, (err) => err.status);
    },
    relabel: async (input, host) => {
      const { id, from, to, field } = input;
      return host.collections.update(
        '${C}',
        id,
        { label: to },
        { expect: { [field ?? 'label']: [from] } },
      );
    },
    sneak: async (input, host) =>
      input.mode === 'read'
        ? host.collections.list('${C}')
        : host.collections.insert('${C}', { label: 'sneaked' }),
  },
};`;
/** One `addItem` that writes, for the extensions that only differ in what they were granted. */
const addItemEntry = (name: string) => `
export default {
  name: '${name}',
  async register() {},
  actions: { addItem: (input, host) => host.collections.insert('${C}', input) },
};`;
const goEntry = (name: string) => `
export default { name: '${name}', async register() {}, actions: { go: async () => 'ran' } };`;

d('extension actions run as the caller, in the request transaction', () => {
  let engine: Hono;
  let db: Database;
  let app: Hono;
  let member: { cookie: string; userId: string };
  let outsider: { cookie: string; userId: string };
  /** Only the seeded tenant roles: no per-user grant on the data or the resource. */
  let tenantMember: { cookie: string; userId: string };
  let tenantViewer: { cookie: string; userId: string };

  let fx: WorkerFixtures;
  /** Each extension, as a signed worker behind the real `/ext/*` chain. */
  const load = (name: string, code: string, manifest: Record<string, unknown>) =>
    fx.load(name, code, manifest);

  const act = (ext: string, name: string, body: unknown, cookie: string) =>
    app.request(`/ext/${ext}/actions/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  const rowsLabelled = async (label: string) =>
    (
      await asDefaultTenant(
        db,
        sql<{ id: string; created_by: string | null }>`
        SELECT id, created_by FROM ${sql.table(`zvd_${C}`)} WHERE label = ${label}
      `,
      )
    ).rows;
  const auditRows = async (action: string) => {
    await _settleAuditWrites();
    return (
      await asEveryTenant(
        db,
        sql<{ user_id: string | null; metadata: Record<string, unknown> }>`
        SELECT user_id, metadata FROM zv_audit_log
        WHERE event_type = 'extension.action.executed' AND resource_id = ${`${EXT}:${action}`}
        ORDER BY created_at
      `,
      )
    ).rows;
  };

  beforeAll(async () => {
    ({ app: engine, db } = await getTestApp());
    await ruleObjects(db, RES, SENS);
    // Each extension's own, as an enable leaves them; SENS withheld by its file.
    await sql`UPDATE zvd_collections SET owner_extension = ${EXT} WHERE name = ${RES}`.execute(db);
    await sql`UPDATE zvd_collections SET owner_extension = ${SENSEXT}, default_grants = false
               WHERE name = ${SENS}`.execute(db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [{ name: 'label', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    await DDLManager.createCollection(db, {
      name: CU,
      fields: [{ name: 'code', type: 'text', required: false, unique: true, indexed: false }],
    } as never);
    for (const t of [C, CU]) {
      for (let i = 0; i < 100; i++) {
        const seen = await asDefaultTenant(
          db,
          sql<{ t: string | null }>`SELECT to_regclass(${`zvd_${t}`}) AS t`,
        );
        if (seen.rows[0]?.t) break;
        await Bun.sleep(100);
      }
    }
    const dataGrant = { collection: C, actions: ['read', 'create', 'update'] };
    member = await createMemberSession(engine, db, {
      grants: [
        dataGrant,
        { collection: CU, actions: ['create'] },
        { collection: RES, actions: ['execute'] },
      ],
    });
    // Everything on the data, nothing on the action's resource.
    outsider = await createMemberSession(engine, db, { grants: [dataGrant] });
    tenantMember = await createMemberSession(engine, db);
    tenantViewer = await createMemberSession(engine, db);
    const e = await getEnforcer();
    await e.addRoleForUser(tenantMember.userId, 'tenant_member', DEFAULT_TENANT_ID);
    await e.addRoleForUser(tenantViewer.userId, 'tenant_viewer', DEFAULT_TENANT_ID);
    await invalidateAllPermissionCaches();

    app = new Hono();
    app.use('/ext/*', sessionPrefetch(getAuth(), db));
    app.use('/ext/*', tenantMiddleware);
    app.use('/ext/*', extensionAuthGate(getAuth() as never, db));

    fx = workerFixtures(db, app);
    await load(EXT, entry, {
      permissions: ['data:write'],
      collections: [RES],
      actions: [
        {
          name: 'addItem',
          permission: { resource: RES },
          input: labelInput,
          reads: [C],
          writes: [C],
        },
        { name: 'addThenThrow', permission: { resource: RES }, input: labelInput, writes: [C] },
        { name: 'addThenRefuse', permission: { resource: RES }, input: labelInput, writes: [C] },
        {
          name: 'addTwice',
          permission: { resource: RES },
          input: { type: 'object' },
          writes: [CU],
        },
        { name: 'zone', permission: { resource: RES }, input: { type: 'object' } },
        {
          name: 'beside',
          permission: { resource: RES },
          input: { type: 'object', properties: { absent: { type: 'boolean' } } },
          reads: [ABSENT, CU],
        },
        {
          name: 'relabel',
          permission: { resource: RES },
          input: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              from: { type: 'string' },
              to: { type: 'string' },
              field: { type: 'string' },
            },
          },
          writes: [C],
        },
        {
          name: 'refuseOddly',
          permission: { resource: RES },
          input: { type: 'object', properties: { status: { type: 'integer' } } },
        },
        {
          name: 'sneak',
          permission: { resource: RES },
          input: { type: 'object', properties: { mode: { enum: ['read', 'write'] } } },
        },
      ],
    });
    // Its `writes` asks for data:write (ADR 0081); installed with none approved.
    await fx.load(
      NOCAP,
      addItemEntry(NOCAP),
      {
        collections: [RES],
        actions: [
          { name: 'addItem', permission: { resource: RES }, input: labelInput, writes: [C] },
        ],
      },
      { granted: [] },
    );
    await load(SENSEXT, goEntry(SENSEXT), {
      collections: [SENS],
      actions: [{ name: 'go', permission: { resource: SENS }, input: { type: 'object' } }],
    });
    invalidateActivationCache();
  }, 60_000);

  afterAll(async () => {
    await fx?.stop();
    await forgetRuleObjects(db, RES, SENS);
    invalidateActivationCache();
    if (!db) return;
    await sql`DELETE FROM zv_extension_registry WHERE name IN (${EXT}, ${NOCAP}, ${NOTRX}, ${SENSEXT})`.execute(
      db,
    );
    await sql`DELETE FROM zvd_permissions WHERE v2 IN (${RES}, ${SENS})`.execute(db);
    await asAuditOwner(
      db,
      sql`DELETE FROM zv_audit_log WHERE event_type = 'extension.action.executed'`,
    );
    await asDefaultTenant(db, sql`DELETE FROM zv_revisions WHERE collection = ${C}`);
    await dropTestCollection(db, C);
    await dropTestCollection(db, CU);
  });

  it('a database refusal reaches the action by its slug, as over HTTP, with the field pointer', async () => {
    const res = await act(EXT, 'addTwice', {}, member.cookie);
    expect(res.status).toBe(409);
    const caught = JSON.parse(((await res.json()) as { detail: string }).detail);
    expect(caught).toEqual({
      code: 'unique_violation',
      errors: [expect.objectContaining({ pointer: '/code', code: 'unique_violation' })],
    });
  });

  it('runs as the caller and answers its result', async () => {
    const res = await act(EXT, 'addItem', { label: 'by-member' }, member.cookie);
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as { result: { id: string; label: string } };
    expect(result.label).toBe('by-member');
    const rows = await rowsLabelled('by-member');
    expect(rows).toEqual([{ id: result.id, created_by: member.userId }]);
  });

  // An optional extension's collection: a member was told 403 where an administrator was told 404.
  it('a declared collection that is not there answers 404 to a member, and one not theirs 403', async () => {
    const status = async (absent: boolean) =>
      (
        (await (await act(EXT, 'beside', { absent }, member.cookie)).json()) as {
          result: number;
        }
      ).result;
    expect(await status(true)).toBe(404);
    expect(await status(false)).toBe(403);
  });

  it('refuses a caller without the declared permission, before running anything', async () => {
    const res = await act(EXT, 'addItem', { label: 'by-outsider' }, outsider.cookie);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('permission_required');
    expect(await rowsLabelled('by-outsider')).toEqual([]);
    expect((await act(EXT, 'nope', {}, member.cookie)).status).toBe(404);
  });

  // The manifest's default action is `execute`: a role must hold it for any
  // action to be reachable by someone who is not an administrator.
  it('a tenant member runs an action gated on the collection of its extension by default', async () => {
    const res = await act(EXT, 'addItem', { label: 'by-tenant-member' }, tenantMember.cookie);
    expect(res.status).toBe(200);
    expect((await rowsLabelled('by-tenant-member')).map((r) => r.created_by)).toEqual([
      tenantMember.userId,
    ]);
  });

  it('a tenant viewer is refused an action', async () => {
    const res = await act(EXT, 'addItem', { label: 'by-tenant-viewer' }, tenantViewer.cookie);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('permission_required');
    expect(await rowsLabelled('by-tenant-viewer')).toEqual([]);
  });

  it('grants execute on the gated collection only, never on others or a withheld one', async () => {
    const execute = async (resource: string) =>
      (
        await sql<{ v0: string }>`
          SELECT v0 FROM zvd_permissions
          WHERE ptype = 'p' AND v1 = '*' AND v2 = ${resource} AND v3 = 'execute'
            AND v0 IN ('tenant_member', 'tenant_viewer')
        `.execute(db)
      ).rows.map((r) => r.v0);
    expect(await execute(RES)).toEqual(['tenant_member']);
    expect(await execute(C)).toEqual([]);
    expect((await sql`SELECT 1 FROM zvd_permissions WHERE v2 = ${SENS}`.execute(db)).rows).toEqual(
      [],
    );
    const res = await act(SENSEXT, 'go', {}, tenantMember.cookie);
    expect(res.status).toBe(403);
  });

  it('a tenant member holding execute is still refused a write the collection refuses', async () => {
    // The action's writes go through the data API as the caller: `execute`
    // opens the action, not the collections it touches.
    const rule = ['tenant_member', '*', C, 'create'];
    const e = await getEnforcer();
    await e.removePolicy(...rule);
    await invalidateAllPermissionCaches();
    try {
      const res = await act(EXT, 'addItem', { label: 'member-refused' }, tenantMember.cookie);
      // Past the action's own gate: refused by the data API, not `permission_required`.
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('action_data_refused');
      expect(await rowsLabelled('member-refused')).toEqual([]);
    } finally {
      await e.addPolicy(...rule);
      await invalidateAllPermissionCaches();
    }
  });

  it('refuses an input the declared schema does not accept', async () => {
    for (const body of [{}, { label: '' }, { label: 7 }, { label: 'x', extra: true }]) {
      const res = await act(EXT, 'addItem', body, member.cookie);
      expect(res.status).toBe(400);
      const { errors } = (await res.json()) as { errors: { pointer: string }[] };
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.every((e) => e.pointer === '/label' || e.pointer === '/extra')).toBe(true);
    }
    expect(await rowsLabelled('x')).toEqual([]);
  });

  it('refuses a collection the action does not declare', async () => {
    for (const mode of ['read', 'write']) {
      expect((await act(EXT, 'sneak', { mode }, member.cookie)).status).toBe(500);
    }
    expect(await rowsLabelled('sneaked')).toEqual([]);
  });

  it('rolls back what the action wrote when it throws', async () => {
    const res = await act(EXT, 'addThenThrow', { label: 'rolled-back' }, member.cookie);
    expect(res.status).toBe(500);
    expect(await rowsLabelled('rolled-back')).toEqual([]);
  });

  it('answers an ActionRefusal with its 4xx and code, and still rolls back', async () => {
    const res = await act(EXT, 'addThenRefuse', { label: 'refused' }, member.cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'item_conflicts',
      detail: 'This item conflicts with another.',
    });
    expect(await rowsLabelled('refused')).toEqual([]);
  });

  it('honours another SDK copy’s refusal, but only a 4xx other than 401', async () => {
    expect((await act(EXT, 'refuseOddly', { status: 422 }, member.cookie)).status).toBe(422);
    for (const status of [200, 302, 401, 500]) {
      expect((await act(EXT, 'refuseOddly', { status }, member.cookie)).status).toBe(500);
    }
  });

  it('updates only when the precondition holds, and serialises concurrent ones', async () => {
    const added = await act(EXT, 'addItem', { label: 'exp-a' }, member.cookie);
    const id = String(((await added.json()) as { result: { id: string } }).result.id);
    const relabel = (from: string, to: string, field?: string) =>
      act(EXT, 'relabel', { id, from, to, field }, member.cookie);

    expect((await relabel('exp-a', 'exp-b')).status).toBe(200);
    const stale = await relabel('exp-a', 'exp-c');
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'precondition_failed' });
    expect(await rowsLabelled('exp-c')).toEqual([]);

    // Both expect exp-b: the second waits on the row lock, then sees exp-d or exp-e.
    const both = await Promise.all([relabel('exp-b', 'exp-d'), relabel('exp-b', 'exp-e')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);

    // A field the caller cannot read (here: none such) is refused, never compared.
    const hidden = await relabel('x', 'exp-f', 'nosuch');
    expect(hidden.status).toBe(403);
    expect(await hidden.json()).toMatchObject({ code: 'expect_unreadable' });

    // Nor a column a read never serves: `search_text` carries every text field,
    // a column rule's hidden ones too, so testing it named their values.
    const row = await asDefaultTenant(
      db,
      sql<{ st: string }>`
      SELECT search_text AS st FROM ${sql.table(`zvd_${C}`)} WHERE id = ${id}
    `,
    );
    const st = String(row.rows[0]?.st);
    const derived = await relabel(st, 'exp-g', 'search_text');
    expect(derived.status).toBe(403);
    expect(await derived.json()).toMatchObject({ code: 'expect_unreadable' });

    // Compared as a read serves it: a timestamp as its ISO string.
    const at = await asDefaultTenant(
      db,
      sql<{ at: Date }>`
      SELECT updated_at AS at FROM ${sql.table(`zvd_${C}`)} WHERE id = ${id}
    `,
    );
    const iso = new Date(at.rows[0]!.at).toISOString();
    expect((await relabel(iso, 'exp-h', 'updated_at')).status).toBe(200);
  });

  it('hands the action the zone "today" means for the request’s tenant', async () => {
    // Read on the request's own connection: a second one taken while the
    // transaction is held is how the engine stands still at `c = DB_POOL_MAX`.
    _setConnectionTracing(true);
    let res: Response;
    try {
      res = await act(EXT, 'zone', {}, member.cookie);
    } finally {
      _setConnectionTracing(false);
    }
    expect(
      `${res.headers.get('x-zveltio-extra-connections') ?? '0'} — ${tracedAcquisitionSite()}`,
    ).toBe('0 — ');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { result: string }).result).toBe(
      await effectiveTimeZone(db, DEFAULT_TENANT_ID),
    );
  });

  it('audits each run with its caller and outcome', async () => {
    const added = await auditRows('addItem');
    expect(added.length).toBeGreaterThan(0);
    expect(added[0]).toMatchObject({
      user_id: member.userId,
      metadata: { extension: EXT, action: 'addItem', outcome: 'success', status: 200 },
    });
    // The failed run is recorded although its transaction rolled back.
    expect(await auditRows('addThenThrow')).toEqual([
      {
        user_id: member.userId,
        metadata: { extension: EXT, action: 'addThenThrow', outcome: 'failure', status: 500 },
      },
    ]);
  });

  it('writes only once its data:write is approved', async () => {
    const res = await act(NOCAP, 'addItem', { label: 'nocap' }, member.cookie);
    expect(res.status).toBe(500);
    expect(await rowsLabelled('nocap')).toEqual([]);
  });

  it('refuses to run outside a request transaction', async () => {
    // The same chain without the tenant middleware: each write would commit alone.
    const bare = new Hono();
    bare.use('/ext/*', sessionPrefetch(getAuth(), db));
    bare.use('/ext/*', extensionAuthGate(getAuth() as never, db));
    // A fixture of its own on `bare`: it takes the worker host over from the first.
    const bareFx = workerFixtures(db, bare);
    try {
      await bareFx.load(NOTRX, addItemEntry(NOTRX), {
        permissions: ['data:write'],
        collections: [RES],
        actions: [
          { name: 'addItem', permission: { resource: RES }, input: labelInput, writes: [C] },
        ],
      });
      invalidateActivationCache();
      const res = await bare.request(`/ext/${NOTRX}/actions/addItem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: member.cookie },
        body: JSON.stringify({ label: 'no-trx' }),
      });
      expect(res.status).toBe(500);
      expect(await rowsLabelled('no-trx')).toEqual([]);
    } finally {
      await bareFx.stop();
    }
  });

  it('the manifest itself refuses an unusable schema and an undeclared collection', () => {
    const action = { name: 'go', permission: { resource: RES }, input: { type: 'object' } };
    expect(
      ManifestSchema.safeParse({
        name: 'act-refused',
        collections: [RES],
        actions: [{ ...action, input: { type: 'bogus' } }],
      }).success,
    ).toBe(false);
    expect(
      ManifestSchema.safeParse({ name: 'act-refused', collections: [], actions: [action] }).success,
    ).toBe(false);
  });
});
