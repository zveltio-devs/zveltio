/**
 * What `POST /api/sync/push` enforces, and what it reports.
 *
 * Three defects, each measured on this harness before the repair:
 *
 * - a column a role may not write through `/api/data` was writable through the
 *   push path: `PATCH` answered 403 and left the value alone, the push wrote it;
 * - one failing operation aborted the request's Postgres transaction, so every
 *   later operation in the same push answered `25P02 current transaction is
 *   aborted` and was lost — a batch is capped at 500, so one bad row took 499
 *   good ones with it;
 * - the Electric token's `tenant_id` claim came from `user.tenantId`, a property
 *   better-auth never sets, so it was never emitted at all. There is no token
 *   now: shapes are built by the engine (electric-shapes.test.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/permissions.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLUMNS = `hpushcol_${Date.now()}`;
const A = `hpusha_${Date.now()}`;
const B = `hpushb_${Date.now()}`;

d('sync push guards (in-process)', () => {
  let app: Hono;
  let db: Database;
  let godCookie = '';
  let memberCookie = '';
  let memberId = '';
  let recordId = '';

  const push = (cookie: string, operations: unknown[]) =>
    app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ operations }),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    godCookie = await createGodSession(app, db);

    await DDLManager.createCollection(db, {
      name: COLUMNS,
      fields: [
        { name: 'title', type: 'text', required: true, unique: false, indexed: false },
        { name: 'salary', type: 'text', required: false, unique: false, indexed: false },
      ],
    } as never);
    for (const name of [A, B]) {
      await DDLManager.createCollection(db, {
        name,
        fields: [{ name: 'code', type: 'text', required: true, unique: true, indexed: true }],
      } as never);
    }

    const created = await app.request(`/api/data/${COLUMNS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: godCookie },
      body: JSON.stringify({ title: 'row', salary: '100' }),
    });
    recordId = ((await created.json()) as { id?: string }).id ?? '';
    await app.request(`/api/data/${A}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: godCookie },
      body: JSON.stringify({ code: 'TAKEN' }),
    });

    const email = `harness-push-${Date.now()}@test.local`;
    const password = 'MemberUser123!';
    const signUp = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'Member' }),
    });
    memberId = ((await signUp.json()) as { user?: { id: string } }).user?.id ?? '';
    await sql`UPDATE "user" SET role = 'member' WHERE id = ${memberId}`.execute(db);
    const enforcer = await getEnforcer();
    await enforcer.addPolicy(memberId, '*', COLUMNS, 'read');
    await enforcer.addPolicy(memberId, '*', COLUMNS, 'update');
    await invalidateUserPermCache(memberId);
    const signIn = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    memberCookie = (signIn.headers.get('set-cookie') ?? '')
      .split(',')
      .map((c) => c.split(';')[0]!.trim())
      .filter(Boolean)
      .join('; ');

    await app.request('/api/admin/column-permissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: godCookie },
      body: JSON.stringify({
        collection_name: COLUMNS,
        column_name: 'salary',
        role: 'member',
        can_read: true,
        can_write: false,
      }),
    });
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name = ${COLUMNS}`
      .execute(db)
      .catch(() => {});
    if (memberId) {
      const enforcer = await getEnforcer();
      await enforcer.removePolicy(memberId, '*', COLUMNS, 'read').catch(() => {});
      await enforcer.removePolicy(memberId, '*', COLUMNS, 'update').catch(() => {});
    }
    for (const name of [COLUMNS, A, B]) {
      await sql
        .raw(`DROP TABLE IF EXISTS "zvd_${name}" CASCADE`)
        .execute(db)
        .catch(() => {});
      await db
        .deleteFrom('zvd_collections')
        .where('name', '=', name)
        .execute()
        .catch(() => {});
    }
  });

  it('refuses a column the role may not write, exactly as PATCH does', async () => {
    const patched = await app.request(`/api/data/${COLUMNS}/${recordId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: memberCookie },
      body: JSON.stringify({ salary: 'API-999' }),
    });
    expect(patched.status).toBe(403);

    const res = await push(memberCookie, [
      { collection: COLUMNS, recordId, operation: 'update', payload: { salary: 'SYNC-999' } },
    ]);
    const body = (await res.json()) as {
      results: { status: string; error?: string; errors?: unknown[] }[];
    };
    expect(body.results[0]?.status).toBe('error');
    expect(body.results[0]?.error).toMatch(/read-only for your role/);
    // ADR 0072: the refusal points at the field inside the push body.
    expect(body.results[0]?.errors).toEqual([
      {
        pointer: '/operations/0/payload/salary',
        detail: 'read-only for your role',
        code: 'column_write_denied',
      },
    ]);

    const row = await asDefaultTenant(
      db,
      sql<{ salary: string }>`
      SELECT salary FROM ${sql.id(`zvd_${COLUMNS}`)} WHERE id = ${recordId}
    `,
    );
    expect(row.rows[0]?.salary).toBe('100');
  });

  // A field refusal carried only a sentence (`error`); a client had to parse it
  // to know which field to mark. Each now carries `errors[]` (ADR 0072), its
  // pointer at the field's place in this request's body.
  it('a field refusal points at its operation and field', async () => {
    // Results come refusals first; a client matches them by `recordId`.
    const bad = crypto.randomUUID();
    const res = await push(godCookie, [
      { collection: COLUMNS, recordId, operation: 'update', payload: { title: 'ok' } },
      { collection: COLUMNS, recordId: bad, operation: 'update', payload: { 'no/such': 1 } },
    ]);
    const body = (await res.json()) as {
      results: { recordId: string; status: string; error?: string; errors?: unknown[] }[];
    };
    const good = body.results.find((r) => r.recordId === recordId);
    const refused = body.results.find((r) => r.recordId === bad);
    expect(good?.status).toBe('ok');
    expect(good?.errors).toBeUndefined();
    expect(refused?.status).toBe('error');
    expect(refused?.error).toMatch(/Unknown field "no\/such"/);
    expect(refused?.errors).toEqual([
      { pointer: '/operations/1/payload/no~1such', detail: 'unknown field', code: 'unknown_field' },
    ]);
  });

  it('a failing operation does not take the rest of the push with it', async () => {
    const goodId = crypto.randomUUID();
    const res = await push(godCookie, [
      {
        collection: A,
        recordId: crypto.randomUUID(),
        operation: 'create',
        payload: { code: 'TAKEN' },
      },
      { collection: B, recordId: goodId, operation: 'create', payload: { code: 'FRESH' } },
    ]);
    const body = (await res.json()) as { results: { status: string; error?: string }[] };
    expect(body.results[0]?.status).toBe('error');
    expect(body.results[0]?.error).toMatch(/duplicate key/);
    // The second operation must not be blamed for the first one's failure.
    expect(body.results[1]?.error ?? '').not.toMatch(/transaction is aborted/);
    expect(body.results[1]?.status).toBe('ok');

    const written = await asDefaultTenant(
      db,
      sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.id(`zvd_${B}`)} WHERE id = ${goodId}
    `,
    );
    expect(written.rows[0]?.n).toBe(1);
  });

  it('a create under the id of a row the caller cannot read is refused, not called a conflict', async () => {
    await (await getEnforcer()).addPolicy(memberId, '*', COLUMNS, 'create');
    await invalidateUserPermCache(memberId);
    const create = (id: string) => ({
      collection: `zvd_${COLUMNS}`,
      recordId: id,
      operation: 'create',
      payload: { title: 'mine' },
      clientTimestamp: Date.now(),
    });
    const answer = async (id: string) =>
      ((await (await push(memberCookie, [create(id)])).json()) as { results: unknown[] })
        .results[0] as { status: string; error?: string };
    expect((await answer(recordId)).status).toBe('conflict');

    const rule = await app.request('/api/admin/rls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: godCookie },
      body: JSON.stringify({
        collection: COLUMNS,
        role: 'member',
        filter_field: 'created_by',
        filter_value_source: 'user_id',
      }),
    });
    expect(rule.status).toBe(201);
    const hidden = await answer(recordId);
    expect(hidden.status).toBe('error');
    expect(hidden.error).toStartWith('The database refused this row');
    // Their own, sent again because the first answer was lost.
    const own = crypto.randomUUID();
    expect((await answer(own)).status).toBe('ok');
    expect((await answer(own)).status).toBe('conflict');
    const { policy } = (await rule.json()) as { policy: { id: string } };
    await app.request(`/api/admin/rls/${policy.id}`, {
      method: 'DELETE',
      headers: { cookie: godCookie },
    });
  });

  // Sync addressed any `zvd_` table by name — a junction (`zvd_jnc_*`), an
  // engine table such as `zvd_permissions` — behind a Casbin `data:<name>`
  // check that a god or a `*` grant passes. Only a registered collection syncs.
  it('push and pull refuse a zvd_ table that is not a registered collection', async () => {
    const table = `zvd_jnc_hpush_${Date.now()}`;
    const rowId = crypto.randomUUID();
    await sql`CREATE TABLE ${sql.id(table)} (id uuid PRIMARY KEY, a_id uuid,
              created_at timestamptz NOT NULL DEFAULT now(),
              updated_at timestamptz NOT NULL DEFAULT now())`.execute(db);
    try {
      await asDefaultTenant(db, sql`INSERT INTO ${sql.id(table)} (id) VALUES (${rowId})`);
      const res = await push(godCookie, [
        { collection: table, recordId: rowId, operation: 'delete', clientTimestamp: Date.now() },
      ]);
      const body = (await res.json()) as { results: { status: string; error?: string }[] };
      expect(body.results[0]?.status).toBe('error');
      const left = await asDefaultTenant(
        db,
        sql`SELECT 1 FROM ${sql.id(table)} WHERE id = ${rowId}`,
      );
      expect(left.rows).toHaveLength(1);

      const pulled = await app.request('/api/sync/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: godCookie },
        body: JSON.stringify({ collections: [table, 'permissions'] }),
      });
      const changes = ((await pulled.json()) as { changes?: { collection: string }[] }).changes;
      expect(pulled.status).toBe(200);
      expect(changes).toEqual([]);
    } finally {
      await sql`DROP TABLE IF EXISTS ${sql.id(table)}`.execute(db);
    }
  });
});
