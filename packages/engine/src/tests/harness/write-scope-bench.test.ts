/**
 * ADR 0075 slice 7d: what write scope costs through the data API.
 *
 * Opt-in, never in CI: `ZV_BENCH_WRITE_SCOPE=1` plus TEST_DATABASE_URL. Rows and
 * repetitions: `ZV_BENCH_ROWS` (default 100000), `ZV_BENCH_REPS` (default 3).
 *
 * Each variant inserts, updates and deletes ROWS rows through the bulk routes
 * (500 a request, the routes' cap), median of REPS:
 *   self        a `write_scope: self` member writes its own unit (today's path);
 *   subtree N   a `write_scope: subtree` member writes rows spread round-robin
 *               over N child units (insert names `tenant_id`).
 *   share       (ADR 0080 d) a `self` member of a child unit holding a
 *               `read_write` share of the collection from HQ writes HQ's rows
 *               (insert names HQ). The share stands for every variant, so
 *               `self` is the non-grantee on a shared collection.
 * `ZV_BENCH_VARIANTS` (comma list of labels) runs a subset.
 *
 * The ADR's table (W3) was measured in SQL; this one adds the whole pipeline
 * (Casbin, validation, revisions, events), so compare the ratio to `self`,
 * not the milliseconds.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() && process.env.ZV_BENCH_WRITE_SCOPE ? describe : describe.skip;
const ROWS = Number(process.env.ZV_BENCH_ROWS ?? 100_000);
const REPS = Number(process.env.ZV_BENCH_REPS ?? 3);
const BATCH = 500;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const COLL = `b75ws_${SFX}`;
type Unit = { id: string; slug: string };
const unit = (k: string): Unit => ({
  id: crypto.randomUUID(),
  slug: `b75ws-${k}-${SFX.replace('_', '-')}`,
});
const HQ = unit('hq');
const CHILDREN = Array.from({ length: 500 }, (_, i) => unit(`c${i}`));

d('write scope bench (ADR 0075 slice 7d)', () => {
  let app: Hono;
  let db: Database;
  let selfCookie: string;
  let subtreeCookie: string;
  let granteeCookie: string;

  const call = (from: Unit, cookie: string, method: string, body: unknown) =>
    app.request(`/api/data/${COLL}/bulk`, {
      method,
      headers: { cookie, 'x-tenant-slug': from.slug, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

  /** Insert, update, delete ROWS rows; ms for each phase. */
  async function round(
    cookie: string,
    units: Unit[],
    from = HQ,
  ): Promise<[number, number, number]> {
    const ids: string[] = [];
    let t = performance.now();
    for (let i = 0; i < ROWS; i += BATCH) {
      const records = Array.from({ length: Math.min(BATCH, ROWS - i) }, (_, j) => ({
        name: `r${i + j}`,
        ...(units.length ? { tenant_id: units[(i + j) % units.length]!.id } : {}),
      }));
      const res = await call(from, cookie, 'POST', { records });
      expect(res.status).toBe(201);
      for (const r of ((await res.json()) as { records: { id: string }[] }).records) ids.push(r.id);
    }
    const insert = performance.now() - t;

    t = performance.now();
    for (let i = 0; i < ids.length; i += BATCH) {
      const records = ids.slice(i, i + BATCH).map((id) => ({ id, name: `u-${id.slice(0, 8)}` }));
      const res = await call(from, cookie, 'PATCH', { records });
      expect(res.status).toBe(200);
    }
    const update = performance.now() - t;

    t = performance.now();
    for (let i = 0; i < ids.length; i += BATCH) {
      const res = await call(from, cookie, 'DELETE', { ids: ids.slice(i, i + BATCH) });
      expect(res.status).toBe(200);
    }
    return [insert, update, performance.now() - t];
  }

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    const god = await createGodSession(app, db);
    await sql`INSERT INTO zv_tenants (id, slug, name, status)
              VALUES (${HQ.id}::uuid, ${HQ.slug}, ${HQ.slug}, 'active')`.execute(db);
    for (const c of CHILDREN) {
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${c.id}::uuid, ${c.slug}, ${c.slug}, 'active', ${HQ.id}::uuid)`.execute(db);
    }
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [{ name: 'name', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    const grants = [{ collection: COLL, actions: ['read', 'create', 'update', 'delete'] }];
    const enrol = async (read: string, write: string) => {
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, write_scope)
                VALUES (${HQ.id}::uuid, ${m.userId}, 'member', ${read}, ${write})`.execute(db);
      return m.cookie;
    };
    selfCookie = await enrol('self', 'self');
    subtreeCookie = await enrol('subtree', 'subtree');
    const grantee = await createMemberSession(app, db, { grants });
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              VALUES (${CHILDREN[0]!.id}::uuid, ${grantee.userId}, 'member')`.execute(db);
    granteeCookie = grantee.cookie;
    const shared = await app.request(`/api/tenants/${HQ.id}/shares`, {
      method: 'POST',
      headers: { cookie: god, 'content-type': 'application/json' },
      body: JSON.stringify({
        grantee_tenant_id: CHILDREN[0]!.id,
        collection: COLL,
        access: 'read_write',
      }),
    });
    expect(shared.status).toBeLessThan(300);
  }, 300_000);

  afterAll(async () => {
    if (!db) return;
    await dropTestCollection(db, COLL).catch(() => {});
    const ids = [...CHILDREN, HQ].map((t) => t.id);
    await sql`DELETE FROM zv_revisions WHERE collection = ${COLL}`.execute(db).catch(() => {});
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`
      .execute(db)
      .catch(() => {});
    await sql`DELETE FROM zv_tenants WHERE id = ANY(${ids}::uuid[])`.execute(db).catch(() => {});
  }, 300_000);

  it(
    `insert / update / delete ${ROWS} rows, median of ${REPS}`,
    async () => {
      const only = process.env.ZV_BENCH_VARIANTS?.split(',');
      const variants = (
        [
          ['self', selfCookie, [], HQ],
          ['subtree 10', subtreeCookie, CHILDREN.slice(0, 10), HQ],
          ['subtree 500', subtreeCookie, CHILDREN, HQ],
          ['share', granteeCookie, [HQ], CHILDREN[0]!],
        ] as [string, string, Unit[], Unit][]
      ).filter(([label]) => !only || only.includes(label));
      const lines: string[] = [];
      let base: number[] = [];
      for (const [label, cookie, units, from] of variants) {
        const runs: [number, number, number][] = [];
        for (let r = 0; r < REPS; r++) runs.push(await round(cookie, units, from));
        const med = [0, 1, 2].map((k) => Math.round(median(runs.map((x) => x[k]!))));
        if (!base.length) base = med;
        const ratio = med.map((m, k) => (m / base[k]!).toFixed(2)).join(' / ');
        lines.push(`| ${label} | ${med.join(' / ')} | ${ratio} |`);
      }
      console.log(
        `\nwrite scope, ${ROWS} rows, insert / update / delete ms (median of ${REPS}):\n` +
          `| Variant | ms | ratio to self |\n|---|---|---|\n${lines.join('\n')}\n`,
      );
    },
    24 * 3_600_000,
  );
});
