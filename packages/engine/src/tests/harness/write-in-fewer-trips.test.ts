/**
 * The two functions a data write calls (migration 167), as the request role and as
 * the engine, and the session read that skips Better Auth's endpoint
 * (lib/live-session.ts) against the endpoint itself.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { auth } from '../../lib/auth.js';
import { DEFAULT_TENANT_ID, withTenantIsolation } from '../../lib/tenancy/index.js';
import {
  asDefaultTenant,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `trips_${Date.now()}`;

let app: Hono;
let db: Database;
let member: { cookie: string; userId: string };

beforeAll(async () => {
  if (!harnessAvailable()) return;
  ({ app, db } = await getTestApp());
  member = await createMemberSession(app, db);
});

d('zveltio_change_subscribers', () => {
  const subscribers = (trx: Database, tenant: string) =>
    sql<{ hooks: { id: string; retry_attempts: number }[] | null; role: string }>`
      SELECT s.hooks, current_setting('role') AS role
        FROM zveltio_change_subscribers(${tenant}::uuid, 'insert', 'data_create', ${COLLECTION}) s`
      .execute(trx)
      .then((r) => r.rows[0]!);
  let hook = '';

  beforeAll(async () => {
    const made = await asDefaultTenant(
      db,
      sql<{ id: string }>`
        INSERT INTO zvd_webhooks (name, url, events, collections, active, retry_attempts, tenant_id)
        VALUES (${COLLECTION}, 'https://example.com/h', ARRAY['insert'], ARRAY[${COLLECTION}],
                true, 4, ${DEFAULT_TENANT_ID}::uuid)
        RETURNING id`,
    );
    hook = made.rows[0]!.id;
  });
  afterAll(async () => {
    if (db) await asDefaultTenant(db, sql`DELETE FROM zvd_webhooks WHERE id = ${hook}::uuid`);
  });

  it('finds the hook from inside a request, and hands the request role back', async () => {
    await withTenantIsolation(DEFAULT_TENANT_ID, async (trx) => {
      const { rows } = await sql<{ role: string }>`SELECT current_setting('role') AS role`.execute(
        trx,
      );
      const found = await subscribers(trx, DEFAULT_TENANT_ID);
      expect(found.hooks).toEqual([{ id: hook, retry_attempts: 4 }]);
      expect(rows[0]!.role).not.toBe('none');
      const after = await sql<{ role: string }>`SELECT current_setting('role') AS role`.execute(
        trx,
      );
      expect(after.rows[0]!.role).toBe(rows[0]!.role);
    });
  });

  it("refuses another tenant's subscribers to the request role", async () => {
    await expect(
      withTenantIsolation(DEFAULT_TENANT_ID, (trx) => subscribers(trx, crypto.randomUUID())),
    ).rejects.toThrow('another tenant');
  });

  it('reads the engine’s table, not one put in front of it', async () => {
    const schema = `shadow_${Date.now()}`;
    await db
      .transaction()
      .execute(async (trx) => {
        await sql.raw(`CREATE SCHEMA ${schema}`).execute(trx);
        await sql
          .raw(`CREATE TABLE ${schema}.zvd_webhooks (LIKE public.zvd_webhooks)`)
          .execute(trx);
        await sql`SELECT set_config('search_path', ${`${schema}, public`}, true),
                         set_config('zveltio.current_tenant', ${DEFAULT_TENANT_ID}, true)`.execute(
          trx,
        );
        expect((await subscribers(trx, DEFAULT_TENANT_ID)).hooks?.[0]?.id).toBe(hook);
        throw new Error('roll back');
      })
      .catch((e: Error) => expect(e.message).toBe('roll back'));
  });
});

d('zveltio_log_revision', () => {
  const log = (trx: Database, record: string, data: string, tenant = DEFAULT_TENANT_ID) =>
    sql<{ failed: string | null }>`
      SELECT zveltio_log_revision(${COLLECTION}, ${record}, 'create', ${data}, NULL,
                                  ${member.userId}, ${tenant}::uuid, NULL) AS failed`
      .execute(trx)
      .then((r) => r.rows[0]!.failed);
  const kept = (record: string) =>
    asDefaultTenant(
      db,
      sql<{ t: string }>`SELECT jsonb_typeof(data) AS t FROM zv_revisions
                          WHERE collection = ${COLLECTION} AND record_id = ${record}`,
    ).then((r) => r.rows);

  it('writes the row, its JSON as an object', async () => {
    const id = crypto.randomUUID();
    expect(
      await withTenantIsolation(DEFAULT_TENANT_ID, (trx) => log(trx, id, '{"a":1}')),
    ).toBeNull();
    expect(await kept(id)).toEqual([{ t: 'object' }]);
  });

  it('answers a failure and leaves the transaction usable', async () => {
    const id = crypto.randomUUID();
    await withTenantIsolation(DEFAULT_TENANT_ID, async (trx) => {
      expect(await log(trx, crypto.randomUUID(), 'not json')).toContain('22P02');
      expect(await log(trx, id, '{}')).toBeNull();
    });
    expect(await kept(id)).toHaveLength(1);
  });

  it("writes as the caller: another tenant's row is refused by the table's policy", async () => {
    const failed = await withTenantIsolation(DEFAULT_TENANT_ID, (trx) =>
      log(trx, crypto.randomUUID(), '{}', crypto.randomUUID()),
    );
    expect(failed).toContain('42501');
  });
});

d('a live session read the short way', () => {
  // `query` makes the wrapper hand the call to Better Auth's own endpoint.
  const slow = (headers: Headers) => auth.api.getSession({ headers, query: {} });

  it('is what Better Auth answers, field for field', async () => {
    const headers = new Headers({ cookie: member.cookie });
    const short = await auth.api.getSession({ headers });
    expect(short?.user.id).toBe(member.userId);
    expect(JSON.parse(JSON.stringify(short))).toEqual(
      JSON.parse(JSON.stringify(await slow(headers))),
    );
  });

  it('ends with the session', async () => {
    const other = await createMemberSession(app, db);
    const headers = new Headers({ cookie: other.cookie });
    expect(await auth.api.getSession({ headers })).not.toBeNull();
    const out = await app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: other.cookie },
      body: '{}',
    });
    expect(out.status).toBe(200);
    expect(await auth.api.getSession({ headers })).toBeNull();
  });
});
