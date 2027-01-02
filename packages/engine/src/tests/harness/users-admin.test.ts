/**
 * Phase C — users admin routes: list (+ search/pagination), detail, the
 * self-delete guard, and deleting a throwaway user. Drives routes/users.ts.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('users admin (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let selfId = '';
  let throwawayId = '';
  const throwawayEmail = `harness-throwaway-${Date.now()}@test.local`;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    // Identify the god session's own user id via /me-style lookup on the list.
    const meRow = await sql<{
      id: string;
    }>`SELECT id FROM "user" WHERE role = 'god' ORDER BY "createdAt" DESC LIMIT 1`.execute(db);
    selfId = meRow.rows[0]?.id ?? '';
    // Create a throwaway user to delete.
    await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: throwawayEmail,
        password: 'Plum-4821-orchard',
        name: 'Throwaway',
      }),
    });
    const row = await sql<{
      id: string;
    }>`SELECT id FROM "user" WHERE email = ${throwawayEmail}`.execute(db);
    throwawayId = row.rows[0]?.id ?? '';
  });

  afterAll(async () => {
    if (!db) return;
    if (throwawayId)
      await sql`DELETE FROM "user" WHERE id = ${throwawayId}`.execute(db).catch(() => {});
  });

  it('lists users (GET /)', async () => {
    const res = await app.request('/api/users', { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { users: unknown[] }).users.length).toBeGreaterThanOrEqual(1);
  });

  it('lists users with search + pagination', async () => {
    const res = await app.request(
      `/api/users?search=${encodeURIComponent(throwawayEmail)}&page=1&limit=5`,
      { headers: { cookie } },
    );
    expect(res.status).toBe(200);
    // The filter applies to the page AND to its total: the count used to read
    // the whole table, so every search reported every user as a match.
    const body = (await res.json()) as {
      users: Array<{ email: string; roles: string[] }>;
      pagination: { total: number };
    };
    expect(body.users.map((u) => u.email)).toEqual([throwawayEmail]);
    // Self-registered: `member` lives only in the user column (no Casbin row
    // since #785), and the list still names it.
    expect(body.users[0]?.roles).toContain('member');
    expect(body.pagination.total).toBe(1);

    // In any letter case: a name is stored as it was typed.
    const upper = await app.request(
      `/api/users?search=${encodeURIComponent(throwawayEmail.toUpperCase())}`,
      { headers: { cookie } },
    );
    expect(((await upper.json()) as typeof body).users.map((u) => u.email)).toEqual([
      throwawayEmail,
    ]);
  });

  it('reads a user detail (GET /:id)', async () => {
    const res = await app.request(`/api/users/${throwawayId}`, { headers: { cookie } });
    expect(res.status).toBe(200);
  });

  it('404s an unknown user (GET /:id)', async () => {
    const res = await app.request('/api/users/nonexistent-user-id-xyz', { headers: { cookie } });
    expect(res.status).toBe(404);
  });

  it('refuses to delete your own account (DELETE /:id)', async () => {
    const res = await app.request(`/api/users/${selfId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(400);
  });

  it('deletes a throwaway user (DELETE /:id)', async () => {
    const res = await app.request(`/api/users/${throwawayId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect([200, 204]).toContain(res.status);
    const left = await sql<{ n: number }>`
      SELECT COUNT(*)::int AS n FROM "user" WHERE id = ${throwawayId}
    `.execute(db);
    expect(left.rows[0]?.n).toBe(0);
    throwawayId = '';
  });

  it('rejects unauthenticated listing', async () => {
    const res = await app.request('/api/users');
    expect(res.status).toBe(401);
  });
});
