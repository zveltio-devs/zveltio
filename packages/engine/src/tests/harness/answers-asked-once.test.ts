/**
 * Contract routes the other suites reach only through the code behind them, asked over HTTP
 * so that their answer is seen and written down (ADR 0097, testing/answer-watch.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { backupDir } from '../../lib/storage/config.js';
import { TENANT_ADMIN_LIMITS_SETTING } from '../../middleware/rate-limit.js';
import {
  createSteppedUpGod,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';

d('answers asked over HTTP', () => {
  let db: Database;
  let app: Hono;
  let cookie: string;
  const run = Date.now().toString(36);
  const parent = `once_p_${run}`;
  const child = `once_c_${run}`;
  const file = `once-${run}.sql`;

  const ask = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await app.request(`/api${path}`, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect([200, 201], `${method} ${path}: ${await res.clone().text()}`).toContain(res.status);
    return res.json();
  };

  beforeAll(async () => {
    const test = await getTestApp();
    db = test.db;
    ({ app, cookie } = await createSteppedUpGod(test.app, db));
    await DDLManager.createCollection(db, { name: parent, fields: [{ name: 'n', type: 'text' }] });
    await DDLManager.createCollection(db, {
      name: child,
      fields: [{ name: 'parent', type: 'm2o', options: { related_collection: parent } }],
    });
  });
  afterAll(async () => {
    if (!db) return;
    rmSync(join(backupDir(), file), { force: true });
    await sql`DELETE FROM zv_backups WHERE filename = ${file}`.execute(db);
    await sql`DELETE FROM zv_settings WHERE key = ${TENANT_ADMIN_LIMITS_SETTING}`.execute(db);
    await sql`DELETE FROM zv_api_keys WHERE name = ${`once-${run}`}`.execute(db);
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${child}`.execute(db);
    await dropTestCollection(db, child);
    await dropTestCollection(db, parent);
  });

  it('restore points', async () => {
    const { restore_point } = await ask('POST', '/backup/pitr/restore-points', { name: run });
    const { restore_points } = await ask('GET', '/backup/pitr/restore-points');
    expect(restore_points.map((p: { id: string }) => p.id)).toContain(restore_point.id);
    await ask('DELETE', `/backup/pitr/restore-points/${restore_point.id}`);
  });

  it('a backup: its check, before and after its file changes, and the totals', async () => {
    mkdirSync(backupDir(), { recursive: true });
    writeFileSync(join(backupDir(), file), 'dump');
    const { rows } = await sql<{ id: string }>`
      INSERT INTO zv_backups (filename, size_bytes, status, completed_at)
      VALUES (${file}, 4, 'completed', now()) RETURNING id`.execute(db);
    const id = rows[0]!.id;
    expect((await ask('POST', `/backup/integrity/${id}`)).is_valid).toBe(true);
    rmSync(join(backupDir(), file));
    expect((await ask('POST', `/backup/integrity/${id}`)).is_valid).toBe(false);
    expect((await ask('GET', `/backup/integrity/${id}`)).checks).toHaveLength(2);
    await ask('GET', '/backup/stats');
  });

  it('a backup schedule', async () => {
    const { schedule_id } = await ask('POST', '/backup/schedules', {
      name: run,
      cron_expression: '0 3 * * *',
    });
    await ask('DELETE', `/backup/schedules/${schedule_id}`);
  });

  it("a tenant's own rate limit", async () => {
    await sql`INSERT INTO zv_settings (key, value) VALUES (${TENANT_ADMIN_LIMITS_SETTING}, 'true')
      ON CONFLICT (key) DO UPDATE SET value = 'true'`.execute(db);
    const { limits } = await ask('GET', '/tenants/current/rate-limits');
    const path = `/tenants/current/rate-limits/${limits[0].tier}`;
    await ask('PUT', path, { window_ms: 60_000, max_requests: 100_000 });
    await ask('DELETE', path);
  });

  it("a collection's relation, plan and tenant isolation", async () => {
    const { relations } = await ask('GET', '/relations');
    const made = relations.find(
      (r: { source_collection: string }) => r.source_collection === child,
    );
    expect((await ask('GET', `/relations/${made.id}`)).relation.id).toBe(made.id);
    await ask('POST', '/admin/explain', { collection: child });
    await ask('POST', `/tenants/${TENANT}/enable-rls/${child}`);
  });

  it('a test case of a validation rule', async () => {
    const { rule } = await ask('POST', '/validation/rules', {
      collection: child,
      field_name: 'parent',
      rule_type: 'required',
      rule_config: {},
      error_message: 'needed',
    });
    const { test_case } = await ask('POST', `/validation/rules/${rule.id}/test-cases`, {
      label: 'empty',
      input_value: '',
      expected_result: false,
    });
    await ask('DELETE', `/validation/rules/${rule.id}/test-cases/${test_case.id}`);
  });

  it('what a key was used for', async () => {
    const { rows } = await sql<{ id: string }>`
      INSERT INTO zv_api_keys (name, key_hash, key_prefix, tenant_id)
      VALUES (${`once-${run}`}, ${crypto.randomUUID()}, 'zvk_once', ${TENANT}::uuid)
      RETURNING id`.execute(db);
    await sql`INSERT INTO zv_api_key_access_log (api_key_id, ip_address, method, path)
      VALUES (${rows[0]!.id}, '192.0.2.1', 'GET', '/api/me')`.execute(db);
    expect((await ask('GET', `/admin/api-keys/${rows[0]!.id}/access-log`)).logs).toHaveLength(1);
  });

  it('the health of the engine, its extensions and its socket', async () => {
    await ask('GET', '/admin/extensions/health');
    await ask('GET', '/ws/info');
    const deep = await app.request('/api/health/deep', { headers: { cookie } });
    expect(await deep.json()).toHaveProperty('checks.database.ok', true);
  });
});
