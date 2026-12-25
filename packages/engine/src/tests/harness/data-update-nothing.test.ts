/**
 * An update that names nothing to write answers the record as it is: no 404, no
 * revision, no change of `updated_at` (handlers/single.ts, handlers/bulk.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hnothing_${Date.now()}`;

d('data update with nothing to write (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let idA = '';
  let idB = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [
        { name: 'label', type: 'text', required: false, unique: false, indexed: false },
        { name: 'score', type: 'integer', required: false, unique: false, indexed: false },
      ],
    } as never);

    for (const label of ['row-a', 'row-b']) {
      const create = await app.request(`/api/data/${COLLECTION}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ label, score: 1 }),
      });
      expect(create.status).toBe(201);
      const body = (await create.json()) as { id?: string };
      if (label === 'row-a') idA = body.id ?? '';
      else idB = body.id ?? '';
    }
    expect(idA).toBeTruthy();
    expect(idB).toBeTruthy();
  });

  afterAll(async () => {
    if (!db) return;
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

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/data/${COLLECTION}/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const revisions = async (id: string) =>
    (
      await db
        .selectFrom('zv_revisions')
        .select('id')
        .where('collection', '=', COLLECTION)
        .where('record_id', '=', id)
        .execute()
    ).length;

  it('answers the unchanged record to PATCH and PUT', async () => {
    const before = (await send('GET', idA)).body;
    const kept = await revisions(idA);
    for (const [method, body] of [
      ['PATCH', {}],
      ['PATCH', { id: idA }],
      ['PUT', {}],
    ] as const) {
      const res = await send(method, idA, body);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(before);
    }
    expect((await send('GET', idA)).body).toEqual(before);
    expect(await revisions(idA)).toBe(kept);
  });

  it('still answers 404 for a record that does not exist', async () => {
    expect((await send('PATCH', crypto.randomUUID(), {})).status).toBe(404);
  });

  it('writes the other entries of a batch', async () => {
    const kept = await revisions(idA);
    const res = await send('PATCH', 'bulk', { records: [{ id: idA }, { id: idB, score: 7 }] });
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect((res.body.records as { id: string }[]).map((r) => r.id)).toEqual([idA, idB]);
    expect(await revisions(idA)).toBe(kept);
  });
});
