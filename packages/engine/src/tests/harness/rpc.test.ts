/**
 * Phase C — /api/rpc (routes/rpc.ts whitelist + function execution).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { getEnforcer, invalidateUserPermCache } from '../../lib/tenancy/index.js';
import {
  asDefaultTenant,
  asEveryTenant,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const FN = 'harness_rpc_ping';
const ARGS_FN = 'harness_rpc_args';

d('rpc routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let whitelistId: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await sql`
      CREATE OR REPLACE FUNCTION ${sql.raw(`"${FN}"`)}()
      RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'pong'::text $$
    `.execute(db);
    await asEveryTenant(db, sql`DELETE FROM zvd_rpc_functions WHERE function_name = ${FN}`).catch(
      () => {},
    );
    await sql`
      CREATE OR REPLACE FUNCTION ${sql.raw(`"${ARGS_FN}"`)}(n int, doc jsonb DEFAULT '{}', tags text[] DEFAULT '{}')
      RETURNS TABLE (n_out int, doc_out jsonb, tags_out text[]) LANGUAGE sql STABLE
      AS $$ SELECT n, doc, tags $$
    `.execute(db);
    await sql`
      INSERT INTO zvd_rpc_functions (function_name, required_role) VALUES (${ARGS_FN}, 'member')
      ON CONFLICT (function_name) DO NOTHING
    `.execute(db);
    const row = await sql<{ id: string }>`
      INSERT INTO zvd_rpc_functions (function_name, description, required_role, is_enabled)
      VALUES (${FN}, 'harness ping', 'member', true)
      ON CONFLICT (function_name) DO UPDATE SET is_enabled = true
      RETURNING id::text AS id
    `.execute(db);
    whitelistId = row.rows[0]!.id;
  });

  afterAll(async () => {
    if (!db) return;
    await asEveryTenant(
      db,
      sql`
      DELETE FROM zvd_rpc_functions WHERE function_name IN (${FN}, ${ARGS_FN}, 'harness_rpc_member_add')
    `,
    ).catch(() => {});
    for (const fn of [FN, ARGS_FN]) {
      await sql`DROP FUNCTION IF EXISTS ${sql.id(fn)}`.execute(db).catch(() => {});
    }
  });

  it('POST /api/rpc/:fn executes a whitelisted SQL function', async () => {
    const res = await app.request(`/api/rpc/${FN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, string>> };
    expect(body.data.length).toBeGreaterThan(0);
  });

  it('GET /api/rpc lists whitelisted functions for admins', async () => {
    const res = await app.request('/api/rpc', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { functions: Array<{ id: string; function_name: string }> };
    expect(body.functions.some((f) => f.function_name === FN)).toBe(true);
  });

  it('PATCH /api/rpc/:id toggles function metadata', async () => {
    const res = await app.request(`/api/rpc/${whitelistId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ description: 'updated harness fn' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { function: { description: string } };
    expect(body.function.description).toBe('updated harness fn');
  });

  it('takes named arguments, and says which one does not fit', async () => {
    const call = async (args: unknown) => {
      const res = await app.request(`/api/rpc/${ARGS_FN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: typeof args === 'string' ? args : JSON.stringify(args),
      });
      return {
        status: res.status,
        body: (await res.json()) as { data?: Array<Record<string, unknown>>; detail?: string },
      };
    };
    const kept = await call({ n: 3, doc: [1, { a: 'x' }], tags: ['a', 'b'] });
    expect(kept.status).toBe(200);
    expect(kept.body.data).toEqual([{ n_out: 3, doc_out: [1, { a: 'x' }], tags_out: ['a', 'b'] }]);
    // A JSON string is a value like any other; null is SQL's null.
    expect((await call({ n: 1, doc: 'x' })).body.data![0]!.doc_out).toBe('x');
    expect((await call({ n: 1, doc: null })).body.data![0]!.doc_out).toBeNull();

    for (const [args, says] of [
      [{}, 'needs the argument "n"'],
      [{ n: 1, nope: 1 }, 'no argument "nope"'],
      // The function's own result column is not an argument.
      [{ n: 1, n_out: 1 }, 'no argument "n_out"'],
      [{ n: 1, 'n"; --': 1 }, 'no argument "n"; --"'],
      [{ n: 'abc' }, 'value the function cannot read'],
      [[1], 'object of named arguments'],
      ['{"n":', 'not valid JSON'],
    ] as const) {
      const res = await call(args);
      expect([args, res.status]).toEqual([args, 400]);
      expect(res.body.detail).toContain(says);
    }
  });

  it('registers a function that exists, once', async () => {
    const send = async (method: string, path: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
    expect((await send('POST', '/api/rpc', { function_name: 'harness_rpc_absent' })).status).toBe(
      400,
    );
    expect((await send('POST', '/api/rpc', { function_name: FN })).status).toBe(409);
    // A misspelt field would leave the function open to the default role.
    const typo = { function_name: FN, requiredRole: 'admin' };
    expect((await send('POST', '/api/rpc', typo)).status).toBe(400);
    expect((await send('PATCH', `/api/rpc/${whitelistId}`, { is_enabled: 'no' })).status).toBe(400);

    const cleared = await send('PATCH', `/api/rpc/${whitelistId}`, { description: null });
    expect(((await cleared.json()) as { function: unknown }).function).toMatchObject({
      description: null,
      required_role: 'member',
      is_enabled: true,
    });
  });

  it('a member cannot read or change the whitelist', async () => {
    // The whitelist decides which SQL functions anyone may execute. Each of its
    // four routes carries its own `requireInstanceAdmin`, and removing any one
    // of them left every other test here green: they all run as god.
    const { cookie: member } = await createMemberSession(app, db);
    const send = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie: member },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    expect((await send('GET', '/api/rpc')).status).toBe(403);
    expect(
      (await send('POST', '/api/rpc', { function_name: 'harness_rpc_member_add' })).status,
    ).toBe(403);
    expect(
      (await send('PATCH', `/api/rpc/${whitelistId}`, { required_role: 'member' })).status,
    ).toBe(403);
    expect((await send('DELETE', `/api/rpc/${whitelistId}`)).status).toBe(403);

    const rows = await asDefaultTenant(
      db,
      sql<{ n: number }>`
      SELECT count(*)::int AS n FROM zvd_rpc_functions
       WHERE function_name IN (${FN}, 'harness_rpc_member_add')
    `,
    );
    expect(rows.rows[0]!.n).toBe(1);
  });

  it('a function that asks for a role is refused to who does not hold it', async () => {
    const { cookie: member, userId } = await createMemberSession(app, db);
    const role = `harness_rpc_clerk_${Date.now()}`;
    const senior = `${role}_senior`;
    const e = await getEnforcer();
    const ask = async (required: string) => {
      const set = await app.request(`/api/rpc/${whitelistId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ required_role: required }),
      });
      expect(set.status).toBe(200);
      return (await app.request(`/api/rpc/${FN}`, { method: 'POST', headers: { cookie: member } }))
        .status;
    };
    const hold = async (...roles: string[]) => {
      await e.deleteRolesForUser(userId, '*');
      for (const r of ['member', ...roles]) await e.addRoleForUser(userId, r, '*');
      await invalidateUserPermCache(userId);
    };
    try {
      // The role exists: someone else holds it.
      await e.addRoleForUser(senior, role, '*');
      expect(await ask(role)).toBe(403);
      expect(await ask('admin')).toBe(403);
      for (const open of ['member', 'public', '*']) expect(await ask(open)).toBe(200);
      await hold(role);
      expect(await ask(role)).toBe(200);
      // Through a role that holds it.
      await hold(senior);
      expect(await ask(role)).toBe(200);
      // A tenant's admin passes a role of the tenant, not the instance's own two.
      await hold('tenant_admin');
      expect(await ask(role)).toBe(200);
      expect(await ask('admin')).toBe(403);
      await hold('admin');
      expect(await ask('admin')).toBe(200);
      expect(await ask('god')).toBe(403);
    } finally {
      await e.deleteRolesForUser(userId, '*');
      await e.deleteRolesForUser(senior, '*');
      await invalidateUserPermCache(userId);
      await ask('member');
    }
  });

  it('rejects unauthenticated rpc calls', async () => {
    const res = await app.request(`/api/rpc/${FN}`, { method: 'POST' });
    expect(res.status).toBe(401);
  });
});
