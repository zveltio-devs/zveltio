/**
 * Phase C — bulk create/update must enforce column-level write permission,
 * like single POST/PATCH/PUT. Regression: bulkCreate/bulkUpdate skipped the
 * column-access filter, so a role denied write on a column could set it via the
 * bulk endpoints (privilege escalation) even though single-record writes block it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  asDefaultTenant,
  createGodSession,
  createMemberSession,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hbulkro_${Date.now()}`;

d('bulk read-only column enforcement (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let memberCookie = '';
  let colPermId = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await ruleObjects(db, COLLECTION);
    cookie = await createGodSession(app, db);
    // Deny-by-default: without an explicit grant this user is refused 403,
    // which is not the restriction under test and reads like a pass.
    ({ cookie: memberCookie } = await createMemberSession(app, db, {
      grants: [{ collection: COLLECTION, actions: ['read', 'create', 'update', 'delete'] }],
    }));
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [
        { name: 'title', type: 'text', required: true, unique: false, indexed: false },
        { name: 'secret', type: 'text', required: false, unique: false, indexed: false },
      ],
    } as never);

    const perm = await db
      .insertInto('zvd_column_permissions')
      .values({
        collection_name: COLLECTION,
        column_name: 'secret',
        role: '*',
        can_read: true,
        can_write: false,
      })
      .returning('id')
      .executeTakeFirst();
    colPermId = perm?.id ?? '';
    await invalidateColumnPermCache(COLLECTION);
  });

  afterAll(async () => {
    if (!db) return;
    await forgetRuleObjects(db, COLLECTION);
    if (colPermId) {
      await db
        .deleteFrom('zvd_column_permissions')
        .where('id', '=', colPermId)
        .execute()
        .catch(() => {});
    }
    await sql
      .raw(`DROP TABLE IF EXISTS "zvd_${COLLECTION}" CASCADE`)
      .execute(db)
      .catch(() => {});
    await db
      .deleteFrom('zvd_collections')
      .where('name', '=', COLLECTION)
      .execute()
      .catch(() => {});
  });

  it('bulkCreate refuses the batch on a read-only column and writes nothing', async () => {
    const res = await app.request(`/api/data/${COLLECTION}/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: memberCookie },
      body: JSON.stringify({
        records: [{ title: 'ok-row' }, { title: 'sneaky', secret: 'leak' }],
      }),
    });
    expect(res.status).toBe(422); // the read-only row refuses the batch (ADR 0044)
    const body = (await res.json()) as { errors: Array<{ pointer: string; detail: string }> };
    expect(body.errors.map((e) => e.pointer.split('/')[2])).toEqual(['1']);
    expect(body.errors[0]?.detail.toLowerCase()).toContain('read-only');

    // The read-only value never reached the table.
    const leaked = await asDefaultTenant(
      db,
      sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.id(`zvd_${COLLECTION}`)} WHERE secret = 'leak'
    `,
    );
    expect(leaked.rows[0]!.n).toBe(0);
    const stored = await asDefaultTenant(
      db,
      sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.id(`zvd_${COLLECTION}`)} WHERE title = 'ok-row'
    `,
    );
    expect(stored.rows[0]!.n).toBe(0);
  });

  it('bulkUpdate reports a per-row error for a read-only column', async () => {
    // seed a row to update
    const created = await app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: memberCookie },
      body: JSON.stringify({ title: 'seed' }),
    });
    const id = ((await created.json()) as { id: string }).id;

    const res = await app.request(`/api/data/${COLLECTION}/bulk`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie: memberCookie },
      body: JSON.stringify({ records: [{ id, secret: 'leak2' }] }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: unknown[] };
    expect(body.errors).toEqual([
      {
        pointer: '/records/0/secret',
        detail: 'read-only for your role',
        code: 'column_write_denied',
      },
    ]);

    const leaked = await asDefaultTenant(
      db,
      sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.id(`zvd_${COLLECTION}`)} WHERE secret = 'leak2'
    `,
    );
    expect(leaked.rows[0]!.n).toBe(0);
  });
});
