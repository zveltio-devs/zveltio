/** The Advisor (lib/advisor.ts, ADR 0096): each check on a state that has the problem and one that has not. */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import type { AdvisorFinding, AdvisorReport } from '../../lib/advisor.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  registerExtensionPublicRoutes,
  unregisterExtensionPublicRoutes,
} from '../../middleware/extension-auth-gate.js';
import {
  asDefaultTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';

d('advisor', () => {
  let app: Hono;
  let db: Database;
  let god: string;
  const tag = Date.now().toString(36);
  const parent = `adv_p_${tag}`;
  const child = `adv_c_${tag}`;
  const email = `adv-${tag}@example.com`;

  const report = async (): Promise<AdvisorReport> => {
    const res = await app.request('/api/admin/advisor?fresh=1', { headers: { cookie: god } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AdvisorReport;
    expect(body.failed).toEqual([]);
    return body;
  };
  const labels = (r: AdvisorReport, check: string) =>
    r.findings.find((f) => f.check === check)?.items.map((i) => i.label) ?? [];
  const grant = (action: string) =>
    sql`INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3) VALUES ('p', 'public', ${TENANT}, ${child}, ${action})`.execute(
      db,
    );

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    await DDLManager.createCollection(db, { name: parent, fields: [{ name: 'n', type: 'text' }] });
    await DDLManager.createCollection(db, {
      name: child,
      fields: [
        { name: 'n', type: 'text' },
        { name: 'parent', type: 'm2o', options: { related_collection: parent } },
      ],
    });
  });

  afterAll(async () => {
    await sql`DELETE FROM zvd_permissions WHERE v0 = 'public' AND v2 = ${child}`.execute(db);
    await sql`DELETE FROM zv_api_keys WHERE name LIKE ${`adv-${tag}%`}`.execute(db);
    await sql`DELETE FROM zv_settings WHERE key = 'advisor_accepted'`.execute(db);
    await asDefaultTenant(db, (trx) =>
      sql`DELETE FROM zvd_webhooks WHERE name = ${`adv-${tag}`}`.execute(trx),
    );
    await sql`DELETE FROM "user" WHERE email = ${email}`.execute(db);
    await dropTestCollection(db, child);
    await dropTestCollection(db, parent);
  });

  it('is for the administrators of the instance', async () => {
    const { cookie: member } = await createMemberSession(app, db);
    const res = await app.request('/api/admin/advisor', { headers: { cookie: member } });
    expect(res.status).toBe(403);
    expect((await app.request('/api/admin/advisor')).status).toBe(401);
  });

  it('names what a visitor may read, create and change, at three levels', async () => {
    const before = await report();
    for (const c of ['public_read', 'public_create', 'public_change'])
      expect(labels(before, c)).not.toContain(child);
    for (const a of ['read', 'create', 'delete']) await grant(a);

    const { findings } = await report();
    const level = (check: string) => {
      const f = findings.find((x) => x.check === check);
      expect(f?.items.map((i) => i.label)).toContain(child);
      return f?.level;
    };
    expect(level('public_read')).toBe('info');
    expect(level('public_create')).toBe('warning');
    expect(level('public_change')).toBe('critical');
    expect(findings[0]?.level).toBe('critical');
  });

  it('degrades health while something critical is open, until it is accepted', async () => {
    const health = async () => {
      const res = await app.request('/api/health/advisor', { headers: { cookie: god } });
      const body = (await res.json()) as {
        ok: boolean;
        critical: boolean;
        detail: { critical: string[] };
      };
      expect(body.critical).toBe(false);
      return { status: res.status, ...body };
    };
    const open = await health();
    expect(open.status).toBe(503);
    expect(open.detail.critical).toContain('public_change');

    const item = `${TENANT}:${child}`;
    const accept = async (accepted: boolean): Promise<AdvisorFinding | undefined> => {
      const res = await app.request('/api/admin/advisor/accepted', {
        method: 'PUT',
        headers: { cookie: god, 'content-type': 'application/json' },
        body: JSON.stringify({ check: 'public_change', item, accepted }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as AdvisorReport).findings.find(
        (f) => f.check === 'public_change',
      );
    };
    const mine = (f?: AdvisorFinding) => f?.items.find((i) => i.id === item)?.accepted;
    const others = (await accept(true))!;
    expect(mine(others)).toBe(true);
    expect(others.open).toBe(others.total - 1);
    expect((await health()).detail.critical.includes('public_change')).toBe(others.open > 0);
    // Twice is once: taking it back leaves nothing behind.
    await accept(true);
    expect(mine(await accept(false))).toBe(false);
  });

  it('says in production that Studio shares the host of the App', async () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, host: process.env.ZVELTIO_CONSOLE_HOST };
    const found = async () => {
      const url = 'http://admin.example.com/api/admin/advisor?fresh=1';
      const res = await app.request(url, { headers: { cookie: god } });
      const { findings } = (await res.json()) as AdvisorReport;
      return findings.some((f) => f.check === 'console_shares_host');
    };
    try {
      delete process.env.ZVELTIO_CONSOLE_HOST;
      expect(await found()).toBe(false);
      process.env.NODE_ENV = 'production';
      expect(await found()).toBe(true);
      process.env.ZVELTIO_CONSOLE_HOST = 'admin.example.com';
      expect(await found()).toBe(false);
    } finally {
      process.env.NODE_ENV = saved.NODE_ENV;
      if (saved.host === undefined) delete process.env.ZVELTIO_CONSOLE_HOST;
      else process.env.ZVELTIO_CONSOLE_HOST = saved.host;
    }
  });

  it('refuses to accept a check that does not exist', async () => {
    const res = await app.request('/api/admin/advisor/accepted', {
      method: 'PUT',
      headers: { cookie: god, 'content-type': 'application/json' },
      body: JSON.stringify({ check: 'nope', item: 'x', accepted: true }),
    });
    expect(res.status).toBe(400);
  });

  it('finds a relation whose index is gone, and says the statement that makes it', async () => {
    const id = `zvd_${child}.parent`;
    const find = async () =>
      (await report()).findings
        .find((f) => f.check === 'relation_without_index')
        ?.items.find((i) => i.id === id);
    expect(await find()).toBeUndefined();
    const { rows } = await sql<{ name: string }>`
      SELECT indexrelid::regclass::text AS name FROM pg_index
       WHERE indrelid = ${`zvd_${child}`}::regclass AND pg_get_indexdef(indexrelid) LIKE '%parent%'`.execute(
      db,
    );
    for (const r of rows) await sql.raw(`DROP INDEX ${r.name}`).execute(db);
    const found = await find();
    expect(found?.label).toBe(`${child}.parent`);
    await sql.raw(String(found?.detail?.sql).replace(' CONCURRENTLY', '')).execute(db);
    expect(await find()).toBeUndefined();
  });

  it('names the routes an extension serves without a session, and no other of its routes', async () => {
    const name = `adv-${tag}`;
    registerExtensionPublicRoutes(name, [
      { method: 'POST', path: '/orders', access: 'public' },
      { method: 'GET', path: '/orders', access: 'caller' },
    ]);
    const mine = async () =>
      labels(await report(), 'public_extension_route').filter((l) => l.includes(`/ext/${name}/`));
    expect(await mine()).toEqual([`POST /ext/${name}/orders`]);
    unregisterExtensionPublicRoutes(name);
    expect(await mine()).toEqual([]);
  });

  it('names a key that passes row rules, an old one and an unused one, and no revoked key', async () => {
    const key = (name: string, extra: ReturnType<typeof sql>) =>
      sql`INSERT INTO zv_api_keys (name, key_hash, key_prefix, tenant_id, rls_bypass, created_at, last_used_at, is_active)
          SELECT ${`adv-${tag}-${name}`}, ${`h-${tag}-${name}`}, 'zvk_', ${TENANT}::uuid, ${extra}`.execute(
        db,
      );
    await key('bypass', sql`true, now(), now(), true`);
    await key('old', sql`false, now() - interval '2 years', now(), true`);
    await key('unused', sql`false, now() - interval '100 days', NULL, true`);
    await key('revoked', sql`true, now() - interval '2 years', NULL, false`);
    const r = await report();
    const mine = (check: string) => labels(r, check).filter((l) => l.startsWith(`adv-${tag}`));
    expect(mine('key_passes_row_rules')).toEqual([`adv-${tag}-bypass`]);
    expect(mine('key_old')).toEqual([`adv-${tag}-old`]);
    expect(mine('key_unused')).toEqual([`adv-${tag}-unused`]);
  });

  it('names a webhook whose last three deliveries failed, and not once one arrives', async () => {
    const { rows } = await asDefaultTenant(db, (trx) =>
      sql<{ id: string }>`
        INSERT INTO zvd_webhooks (name, url, events) VALUES (${`adv-${tag}`}, 'https://example.com', '{insert}')
        RETURNING id::text`.execute(trx),
    );
    const id = rows[0]!.id;
    const deliver = (status: number | null) =>
      asDefaultTenant(db, (trx) =>
        sql`INSERT INTO zvd_webhook_deliveries (webhook_id, url, method, payload, status, error, created_at)
            VALUES (${id}::uuid, 'https://example.com', 'POST', '{}', ${status}, 'boom', clock_timestamp())`.execute(
          trx,
        ),
      );
    await deliver(500);
    await deliver(null);
    expect(labels(await report(), 'webhook_failing')).not.toContain(`adv-${tag}`);
    await deliver(503);
    expect(labels(await report(), 'webhook_failing')).toContain(`adv-${tag}`);
    await deliver(200);
    expect(labels(await report(), 'webhook_failing')).not.toContain(`adv-${tag}`);
  });

  it('names an account nobody signed in to for ninety days, and one without a second factor', async () => {
    await sql`
      INSERT INTO "user" (id, name, email, "createdAt")
      VALUES (${`adv-${tag}`}, 'Idle', ${email}, now() - interval '1 year')`.execute(db);
    // Accounts of other files' tests may fill the shown hundred: count, then look at this one's.
    const before = await report();
    const total = (r: AdvisorReport, c: string) =>
      r.findings.find((f) => f.check === c)?.total ?? 0;
    await sql`UPDATE "user" SET banned = true WHERE email = ${email}`.execute(db);
    const after = await report();
    for (const c of ['account_idle', 'person_without_second_factor'])
      expect(total(before, c) - total(after, c)).toBe(1);
  });

  it('misses a backup only on an instance older than a week', async () => {
    const recent = await sql`
      SELECT 1 FROM zv_backups WHERE status = 'completed' AND created_at > now() - interval '7 days'`.execute(
      db,
    );
    await sql`UPDATE "user" SET "createdAt" = now() - interval '1 year', banned = false WHERE email = ${email}`.execute(
      db,
    );
    const has = (await report()).findings.some((f) => f.check === 'backup_missing');
    expect(has).toBe(recent.rows.length === 0);
    await sql`INSERT INTO zv_backups (filename, status) VALUES (${`adv-${tag}.dump`}, 'completed')`.execute(
      db,
    );
    try {
      const { findings } = await report();
      expect(findings.some((f) => f.check === 'backup_missing')).toBe(false);
    } finally {
      await sql`DELETE FROM zv_backups WHERE filename = ${`adv-${tag}.dump`}`.execute(db);
    }
  });
});
