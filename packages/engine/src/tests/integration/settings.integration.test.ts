/**
 * Settings — Integration Tests
 *
 * Tests reading and writing engine settings.
 * Requires TEST_DATABASE_URL and a running engine on TEST_PORT.
 *
 * Run with:
 * TEST_DATABASE_URL=postgresql://... TEST_PORT=3099 bun test packages/engine/src/tests/integration/settings.integration.test.ts
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { sql } from 'kysely';
import { createDb } from '../../db/index.js';
import type { Database } from '../../db/index.js';
import { openConfigWindowOver } from '../../testing/step-up.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const TEST_PORT = process.env.TEST_PORT || '3099';
const BASE_URL = `http://localhost:${TEST_PORT}`;
const skipAll = !TEST_DB_URL;

let db: Database;
let godCookie: string;
let regularCookie: string;

beforeAll(async () => {
  if (skipAll) return;
  db = createDb(TEST_DB_URL!);

  const godEmail = `god-settings-${Date.now()}@test.local`;
  await fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: godEmail, password: 'GodPass-4821-x', name: 'Settings God' }),
  });
  // One god per instance since migration 008 — the previous holder is
  // stood down first, the same move the in-process harness makes.
  await sql`UPDATE "user" SET role = 'member' WHERE role = 'god'`.execute(db);
  await sql`UPDATE "user" SET role = 'god' WHERE email = ${godEmail}`.execute(db);
  const godRes = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: godEmail, password: 'GodPass-4821-x' }),
  });
  // Configuration needs the session's step-up window (lib/step-up.ts).
  godCookie = await openConfigWindowOver(
    BASE_URL,
    godRes.headers.get('set-cookie') ?? '',
    'GodPass-4821-x',
  );

  const regEmail = `reg-settings-${Date.now()}@test.local`;
  await fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: regEmail, password: 'RegPass-4821-x', name: 'Regular' }),
  });
  const regRes = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: regEmail, password: 'RegPass-4821-x' }),
  });
  regularCookie = regRes.headers.get('set-cookie') ?? '';
});

afterAll(async () => {
  if (skipAll || !db) return;
  await db.destroy().catch(() => {});
});

async function siteName(): Promise<unknown> {
  const res = await fetch(`${BASE_URL}/api/settings/site_name`, { headers: { Cookie: godCookie } });
  expect(res.status).toBe(200);
  return ((await res.json()) as any).value;
}

describe.skipIf(skipAll)('Settings — Integration', () => {
  it('GET /api/settings — returns settings object (god)', async () => {
    const res = await fetch(`${BASE_URL}/api/settings`, {
      headers: { Cookie: godCookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(typeof (body.settings ?? body)).toBe('object');
  });

  it('GET /api/settings — returns 401 unauthenticated', async () => {
    const res = await fetch(`${BASE_URL}/api/settings`);
    expect(res.status).toBe(401);
  });

  it('GET /api/settings — returns 403 for non-admin', async () => {
    const res = await fetch(`${BASE_URL}/api/settings`, {
      headers: { Cookie: regularCookie },
    });
    expect(res.status).toBe(403);
  });

  it('PATCH /api/settings — updates a setting (god)', async () => {
    const res = await fetch(`${BASE_URL}/api/settings/bulk`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: godCookie },
      body: JSON.stringify({ site_name: 'Zveltio Test' }),
    });
    expect(res.status).toBeOneOf([200, 204]);
    expect(await siteName()).toBe('Zveltio Test');
  });

  it('GET /api/settings/public — returns public settings without auth', async () => {
    const res = await fetch(`${BASE_URL}/api/settings/public`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(typeof body).toBe('object');
  });

  // Aimed at `/bulk`, the route that writes. `PATCH /api/settings` has no
  // handler, so a request there is refused by the guard whether or not the
  // guard protects anything a member could actually reach.
  it('PATCH /api/settings/bulk — rejects non-admin update', async () => {
    const res = await fetch(`${BASE_URL}/api/settings/bulk`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: regularCookie },
      body: JSON.stringify({ site_name: 'Hacked' }),
    });
    expect(res.status).toBe(403);
    expect(await siteName()).toBe('Zveltio Test');
  });
});
