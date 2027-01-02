/**
 * Phase C — SDK sync routes driven through the in-process app.
 *
 * Exercises routes/sync.ts push/pull validation and a happy-path create on a
 * harness-provisioned collection. No separate engine process required.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  createGodSession,
  getTestApp,
  harnessAvailable,
  syncPull,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

const COLLECTION = `hsync_${Date.now()}`;

d('sync routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  const json = (path: string, body: unknown) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify(body),
  });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [
        { name: 'title', type: 'text', required: false, unique: false, indexed: false },
        { name: 'embedding', type: 'text', required: false, unique: false, indexed: false },
        { name: 'secret', type: 'password', required: false, unique: false, indexed: false },
        {
          name: 'api_key',
          type: 'text',
          required: false,
          unique: false,
          indexed: false,
          encrypted: true,
        },
      ],
    } as never);
  });

  afterAll(async () => {
    if (!db) return;
    await asDefaultTenant(db, sql.raw(`DELETE FROM "zvd_${COLLECTION}"`)).catch(() => {});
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

  it('rejects unauthenticated push', async () => {
    const res = await app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations: [] }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects invalid push body', async () => {
    const res = await app.request('/api/sync/push', json('/api/sync/push', {}));
    expect(res.status).toBe(400);
  });

  it('an operation that is not one is refused alone', async () => {
    const id = crypto.randomUUID();
    const res = await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          null,
          'x',
          { collection: 5, recordId: id, operation: 'create' },
          { collection: COLLECTION, recordId: id, operation: 'create', payload: { title: 'ok' } },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as { results: { recordId: string; status: string }[] };
    expect(results.map((r) => r.status).sort()).toEqual(['error', 'error', 'error', 'ok']);
  });

  it('writes a field named `embedding`, and passes over every column of the engine', async () => {
    const id = crypto.randomUUID();
    const push = await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          {
            collection: COLLECTION,
            recordId: id,
            operation: 'create',
            payload: {
              title: 'e',
              embedding: 'kept',
              updated_by: 'someone',
              created_by: 'someone',
              search_text: 'x',
            },
          },
        ],
      }),
    );
    const { results } = (await push.json()) as { results: unknown[] };
    expect(results).toEqual([expect.objectContaining({ recordId: id, status: 'ok' })]);
    const row = await app.request(`/api/data/${COLLECTION}/${id}`, { headers: { cookie } });
    const body = (await row.json()) as Record<string, unknown>;
    expect(body.embedding).toBe('kept');
    expect(body.created_by).not.toBe('someone');
    expect(body.updated_by).not.toBe('someone');
  });

  it('push create on a real collection returns ok', async () => {
    const recordId = crypto.randomUUID();
    const res = await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          {
            collection: COLLECTION,
            recordId,
            operation: 'create',
            payload: { title: 'synced' },
            clientTimestamp: Date.now(),
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { recordId: string; status: string }[] };
    expect(body.results[0]?.status).toBe('ok');
    expect(body.results[0]?.recordId).toBe(recordId);
  });

  it('hashes a password field pushed by a client', async () => {
    // Sanitizing a push stopped at the column allowlist — it blocked `role`
    // and `tenant_id`, then handed the values straight to the INSERT. So no
    // field type's `deserialize` ran, and `password`'s deserialize IS the
    // hashing step: a password written offline synced up as plaintext.
    const recordId = crypto.randomUUID();
    const plaintext = 'correct horse battery staple';
    const res = await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          {
            collection: COLLECTION,
            recordId,
            operation: 'create',
            payload: { title: 'pw', secret: plaintext },
            clientTimestamp: Date.now(),
          },
        ],
      }),
    );
    expect(res.status).toBe(200);

    const rows = (await asDefaultTenant(
      db,
      sql.raw(`SELECT secret FROM "zvd_${COLLECTION}" WHERE id = '${recordId}'`),
    )) as { rows: { secret: string }[] };
    expect(rows.rows.length).toBe(1);
    const stored = rows.rows[0]!.secret;
    expect(stored).not.toBe(plaintext);
    expect(await Bun.password.verify(plaintext, stored)).toBe(true);
  });

  it('a pushed create leaves a revision, like a bulk write does', async () => {
    // A sync push landed rows in the table and nowhere else: no revision (so
    // `?as_of=` could not see them), no webhook, no realtime nudge for the
    // colleague looking at the same list.
    const recordId = crypto.randomUUID();
    await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          {
            collection: COLLECTION,
            recordId,
            operation: 'create',
            payload: { title: 'revsync' },
            clientTimestamp: Date.now(),
          },
        ],
      }),
    );

    // afterWrite is fire-and-forget, as it is in the bulk handler.
    await new Promise((r) => setTimeout(r, 250));
    const revs = await asDefaultTenant(db, (t) =>
      t.selectFrom('zv_revisions').select('action').where('record_id', '=', recordId).execute(),
    );
    expect(revs.length).toBeGreaterThan(0);
    expect(revs[0]!.action).toBe('create');
  });

  it('a create whose id already exists is a conflict, not an ok', async () => {
    // `onConflict(...).doNothing()` skips the row. Every create was still
    // reported `ok`, so the client marked its offline write as synced and threw
    // its copy away while the server row kept the OLD values — and `afterWrite`
    // wrote a revision for a write that never happened.
    const recordId = crypto.randomUUID();
    const push = (title: string) =>
      app.request(
        '/api/sync/push',
        json('/api/sync/push', {
          operations: [
            { collection: COLLECTION, recordId, operation: 'create', payload: { title } },
          ],
        }),
      );

    const first = (await (await push('first')).json()) as { results: { status: string }[] };
    expect(first.results[0]?.status).toBe('ok');

    const second = (await (await push('SECOND')).json()) as { results: { status: string }[] };
    expect(second.results[0]).toMatchObject({ status: 'conflict' });

    const rows = await asDefaultTenant(
      db,
      sql<{ title: string }>`
      SELECT title FROM ${sql.id(`zvd_${COLLECTION}`)} WHERE id = ${recordId}
    `,
    );
    expect(rows.rows[0]?.title).toBe('first');

    // And no revision for the write that did not happen.
    await new Promise((r) => setTimeout(r, 250));
    const revs = await asDefaultTenant(db, (t) =>
      t.selectFrom('zv_revisions').select('action').where('record_id', '=', recordId).execute(),
    );
    expect(revs.length).toBe(1);
  });

  it('an update or delete that matches no row is a conflict, not an ok', async () => {
    // The RLS conditions live in the WHERE, so a row the caller may not touch
    // does not match and the statement affects nothing. Reporting `ok` told the
    // client its offline edit had landed on a row it is not allowed to write.
    const ghost = crypto.randomUUID();
    const send = (operation: string) =>
      app.request(
        '/api/sync/push',
        json('/api/sync/push', {
          operations: [
            { collection: COLLECTION, recordId: ghost, operation, payload: { title: 'x' } },
          ],
        }),
      );

    const upd = (await (await send('update')).json()) as { results: { status: string }[] };
    expect(upd.results[0]?.status).toBe('conflict');

    const del = (await (await send('delete')).json()) as { results: { status: string }[] };
    expect(del.results[0]?.status).toBe('conflict');
  });

  it('pull decrypts an encrypted field instead of shipping ciphertext', async () => {
    // The offline client has no key. Pull applied row policies and deleted
    // hidden columns and stopped there, so a field marked `encrypted: true`
    // arrived as `enc:v1:…` — unreadable on the device, while `GET /api/data`
    // returned it in the clear. Two read paths, two answers.
    const recordId = crypto.randomUUID();
    const secret = 'sk_live_sync_pull_probe';
    await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          {
            collection: COLLECTION,
            recordId,
            operation: 'create',
            payload: { title: 'crypt', api_key: secret },
            clientTimestamp: Date.now(),
          },
        ],
      }),
    );

    // Stored encrypted — the push path's job, asserted so a failure here is
    // unambiguous about which half broke.
    const stored = (await asDefaultTenant(
      db,
      sql.raw(`SELECT api_key FROM "zvd_${COLLECTION}" WHERE id = '${recordId}'`),
    )) as { rows: { api_key: string }[] };
    expect(stored.rows[0]!.api_key.startsWith('enc:v2:')).toBe(true);

    const res = await syncPull(app, cookie, { collections: [COLLECTION] });
    expect(res.status).toBe(200);
    const body = res.body as {
      changes?: { id: string; data: Record<string, unknown> }[];
    };
    const mine = (body.changes ?? []).find((c) => c.id === recordId);
    expect(mine).toBeDefined();
    expect(mine!.data.api_key).toBe(secret);
  });

  it('the harness waits for the sessions that hold the watermark back (DR-TASKS 989)', async () => {
    const recordId = crypto.randomUUID();
    let release = () => {};
    const held = db.transaction().execute(async (trx) => {
      await sql`SELECT 1`.execute(trx);
      await new Promise<void>((resolve) => {
        release = resolve;
        setTimeout(resolve, 700);
      });
    });
    try {
      await Bun.sleep(50);
      await app.request(
        '/api/sync/push',
        json('/api/sync/push', {
          operations: [
            {
              collection: COLLECTION,
              recordId,
              operation: 'create',
              payload: { title: 'held' },
              clientTimestamp: Date.now(),
            },
          ],
        }),
      );
      const { body } = await syncPull(app, cookie, { collections: [COLLECTION] });
      expect((body as { changes: { id: string }[] }).changes.map((c) => c.id)).toContain(recordId);
    } finally {
      release();
      await held;
    }
  });

  it('pull returns changes for the collection', async () => {
    const res = await app.request(
      '/api/sync/pull',
      json('/api/sync/pull', {
        collections: [COLLECTION],
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { changes: unknown[]; hasMore: boolean };
    expect(Array.isArray(body.changes)).toBe(true);
    expect(body.hasMore).toBe(false);
  });

  it('rejects system table writes via push', async () => {
    const res = await app.request(
      '/api/sync/push',
      json('/api/sync/push', {
        operations: [
          {
            collection: 'user',
            recordId: crypto.randomUUID(),
            operation: 'create',
            payload: { email: 'nope@test.local' },
            clientTimestamp: Date.now(),
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: { status: string; error?: string }[] };
    expect(body.results[0]?.status).toBe('error');
  });
});
