/**
 * Webhooks — Integration Tests
 *
 * Tests webhook creation, triggering on insert, and delivery tracking.
 * Requires TEST_DATABASE_URL and a running engine on TEST_PORT.
 *
 * Run with:
 * TEST_DATABASE_URL=postgresql://... TEST_PORT=3099 bun test packages/engine/src/tests/integration/webhooks.integration.test.ts
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { asDefaultTenant } from '../../testing/app-harness.js';
import { openConfigWindowOver } from '../../testing/step-up.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const TEST_PORT = process.env.TEST_PORT || '3099';
const BASE_URL = `http://localhost:${TEST_PORT}`;
const skipAll = !TEST_DB_URL;

const COLLECTION = `test_webhooks_${Date.now()}`;
let db: Database;
let godCookie: string;
let webhookId: string;
let inactiveWebhookId: string;

async function signUp(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, name: 'Webhook God' }),
  });
  const body = await res.json();
  return body.user?.id ?? body.id;
}

async function signIn(email: string, password: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0];
}

/** Waits up to maxMs for at least one delivery to appear for a webhook. */
async function waitForDelivery(whId: string, maxMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    // The delivery is the default tenant's row; the bare pool of a plain owner
    // sees none (FORCE RLS).
    const rows = await asDefaultTenant(
      db,
      sql<{ id: string }>`
        SELECT id FROM zvd_webhook_deliveries WHERE webhook_id = ${whId} LIMIT 1
      `,
    );
    if (rows.rows.length > 0) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  // Intermittent in CI only (DR-TASKS 2026-11-16): say whether the job was never
  // queued, never picked up, or failed, so the next failure names its cause.
  const jobs = await sql<Record<string, unknown>>`
    SELECT id, state, retry_count, created_on, started_on, completed_on, output
      FROM pgboss.job WHERE name = 'webhook.deliver' AND data->>'webhookId' = ${whId}
  `.execute(db);
  const queue = await sql<Record<string, unknown>>`
    SELECT state, count(*)::int AS n FROM pgboss.job WHERE name = 'webhook.deliver' GROUP BY state
  `.execute(db);
  console.error(
    '[webhooks test] no delivery row; jobs:',
    JSON.stringify(jobs.rows),
    'queue:',
    JSON.stringify(queue.rows),
  );
  return false;
}

beforeAll(async () => {
  if (skipAll) return;

  process.env.DATABASE_URL = TEST_DB_URL!;
  const { initDatabase } = await import('../../db/index.js');
  db = await initDatabase();

  const ts = Date.now();
  const email = `webhook-god-${ts}@test.local`;
  const pass = 'TestPass-4821-x';

  const userId = await signUp(email, pass);
  // One god per instance since migration 008 — the previous holder is
  // stood down first, the same move the in-process harness makes.
  await sql`UPDATE "user" SET role = 'member' WHERE role = 'god'`.execute(db);
  await sql`UPDATE "user" SET role = 'god' WHERE id = ${userId}`.execute(db);
  godCookie = await openConfigWindowOver(BASE_URL, await signIn(email, pass), pass);
  // A webhook is saved as a role its saver holds (ADR 0004), and a god holds
  // none by being god: the default one, which reads the test collection.
  const assigned = await fetch(`${BASE_URL}/api/permissions/roles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: godCookie },
    body: JSON.stringify({ userId, role: 'tenant_member' }),
  });
  expect(assigned.ok).toBe(true);

  // Create test collection
  await fetch(`${BASE_URL}/api/collections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: godCookie },
    body: JSON.stringify({
      name: COLLECTION,
      fields: [{ name: 'title', type: 'text' }],
    }),
  });

  // Create active webhook (points to a test endpoint — delivery will fail but entry is created)
  const whRes = await fetch(`${BASE_URL}/api/webhooks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: godCookie },
    body: JSON.stringify({
      name: `Test Webhook ${ts}`,
      url: 'https://httpbin.org/post',
      events: ['insert'],
      collections: [COLLECTION],
      active: true,
      // The delivery row is written after the POST returns. The default 5 s
      // timeout against a slow httpbin.org outlasted the test's wait window.
      timeout: 1000,
    }),
  });
  expect(whRes.status).toBe(201);
  const whBody = (await whRes.json()) as any;
  webhookId = whBody.webhook?.id ?? whBody.id;

  // Create inactive webhook
  const inactiveRes = await fetch(`${BASE_URL}/api/webhooks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: godCookie },
    body: JSON.stringify({
      name: `Inactive Webhook ${ts}`,
      url: 'https://httpbin.org/post',
      events: ['insert'],
      collections: [COLLECTION],
      active: false,
    }),
  });
  const inactiveBody = (await inactiveRes.json()) as any;
  inactiveWebhookId = inactiveBody.webhook?.id ?? inactiveBody.id;
}, 30_000);

afterAll(async () => {
  if (skipAll || !db) return;

  for (const id of [webhookId, inactiveWebhookId].filter(Boolean)) {
    await fetch(`${BASE_URL}/api/webhooks/${id}`, {
      method: 'DELETE',
      headers: { Cookie: godCookie },
    }).catch(() => {});
  }

  await fetch(`${BASE_URL}/api/collections/${COLLECTION}`, {
    method: 'DELETE',
    headers: { Cookie: godCookie },
  }).catch(() => {});

  await db.destroy().catch(() => {});
});

describe.skipIf(skipAll)('Webhooks — Integration', () => {
  it('insert into collection creates a webhook delivery entry', async () => {
    const res = await fetch(`${BASE_URL}/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: godCookie },
      body: JSON.stringify({ title: 'Webhook trigger test' }),
    });
    // POST returns 201 Created
    expect(res.status).toBe(201);

    const delivered = await waitForDelivery(webhookId, 10_000);
    expect(delivered).toBe(true);
  }, 15_000);

  it('webhook delivery record is persisted in zvd_webhook_deliveries', async () => {
    const rows = await asDefaultTenant(
      db,
      sql<{ id: string; status: string }>`
        SELECT id, status FROM zvd_webhook_deliveries
        WHERE webhook_id = ${webhookId}
        ORDER BY created_at DESC
        LIMIT 1
      `,
    );

    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows[0]).toHaveProperty('id');
  });

  it('POST /api/webhooks/:id/test — test endpoint responds', async () => {
    // The fixture webhook points at https://httpbin.org/post (external).
    // The engine's /test endpoint does a real outbound request with an
    // AbortSignal.timeout of `webhook.timeout || 5000`, and Bun's test
    // framework has its own 5000 ms wall-clock — so when httpbin is slow
    // on the CI runner, both timers race and the test flakes.
    //
    // Two-step fix: bump the test wall-clock to 15 s (httpbin's 95p) so
    // we don't tie at exactly 5 s, AND assert that even on timeout the
    // engine still returns a structured response — that's what the test
    // really cares about, the outbound delivery success is covered by other
    // tests. The handler answers 200 either way and carries the outcome in
    // `success`, so pin that shape rather than "anything below 500", which a
    // 404 for a lost fixture or a 403 from the guard would also satisfy.
    const res = await fetch(`${BASE_URL}/api/webhooks/${webhookId}/test`, {
      method: 'POST',
      headers: { Cookie: godCookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success?: unknown };
    expect(typeof body.success).toBe('boolean');
  }, 15_000);

  it('inactive webhook does NOT trigger on insert', async () => {
    // Delete any existing deliveries for the inactive webhook
    await asDefaultTenant(
      db,
      sql`DELETE FROM zvd_webhook_deliveries WHERE webhook_id = ${inactiveWebhookId}`,
    );

    // Insert a record
    await fetch(`${BASE_URL}/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: godCookie },
      body: JSON.stringify({ title: 'Should not trigger inactive webhook' }),
    });

    // Wait briefly and confirm no delivery was created
    await new Promise((r) => setTimeout(r, 1000));
    // Read as the tenant, or a plain owner's bare pool sees none and this passes
    // for the wrong reason.
    const rows = await asDefaultTenant(
      db,
      sql<{ id: string }>`
        SELECT id FROM zvd_webhook_deliveries WHERE webhook_id = ${inactiveWebhookId} LIMIT 1
      `,
    );

    expect(rows.rows.length).toBe(0);
  }, 10_000);
});
