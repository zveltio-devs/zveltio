/**
 * Phase C — DDLManager.addField with defaultValue (ddl-manager.ts column DDL).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hdef_${Date.now()}`;

d('collections add field default (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const tableName = `zvd_${COLLECTION}`;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [{ name: 'title', type: 'text', required: true, unique: false, indexed: false }],
    } as never);
    await DDLManager.addField(db, COLLECTION, {
      name: 'phase',
      type: 'text',
      required: false,
      unique: false,
      indexed: false,
      defaultValue: 'draft',
    } as never);
  });

  afterAll(async () => {
    if (!db) return;
    await sql
      .raw(`DROP TABLE IF EXISTS "${tableName}" CASCADE`)
      .execute(db)
      .catch(() => {});
    await db
      .deleteFrom('zvd_collections')
      .where('name', '=', COLLECTION)
      .execute()
      .catch(() => {});
  });

  it('addField with defaultValue applies a column DEFAULT in Postgres', async () => {
    const def = await sql<{ column_default: string | null }>`
      SELECT column_default FROM information_schema.columns
      WHERE table_name = ${tableName} AND column_name = 'phase'
    `.execute(db);
    expect(def.rows[0]?.column_default).toBeTruthy();
    expect(String(def.rows[0]?.column_default)).toContain('draft');

    const res = await app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: 'no-phase-sent' }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as { phase?: string };
    expect(body.phase).toBe('draft');
  });

  // The default is given as a record's value is, and stored as one: a list and a
  // point were refused by Postgres, and base64 was stored as its own text.
  const SHAPED = {
    labels: ['tags', ['a "b"', 'c,d\\e'], ['new']],
    place: ['location', { lat: 45.5, lng: 25.25 }, { lat: 0, lng: -1 }],
    bytes: ['bytea', Buffer.from('ăî').toString('base64'), 'AAE='],
  } as const;

  it('a list, a point and bytes are defaults like any other', async () => {
    const add = (name: string, type: string, defaultValue: unknown) =>
      DDLManager.addField(db, COLLECTION, { name, type, defaultValue } as never);
    const create = async () => {
      const res = await app.request(`/api/data/${COLLECTION}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ title: 'defaults' }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as Record<string, unknown>;
    };
    for (const [name, [type, value]] of Object.entries(SHAPED)) await add(name, type, value);
    const first = await create();
    for (const [name, [, value]] of Object.entries(SHAPED)) expect(first[name]).toEqual(value);

    const patch = (field: string, default_value: unknown) =>
      app.request(`/api/collections/${COLLECTION}/fields/${field}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ default_value }),
      });
    for (const [name, [, , next]] of Object.entries(SHAPED)) {
      expect((await patch(name, next)).status).toBe(200);
    }
    for (const [name, bad] of [
      ['bytes', 'not base64'],
      ['place', { lat: 200, lng: 0 }],
      ['labels', [{ a: 1 }]],
    ] as const) {
      expect((await patch(name, bad)).status).toBe(400);
    }
    const second = await create();
    for (const [name, [, , next]] of Object.entries(SHAPED)) expect(second[name]).toEqual(next);

    await expect(add('pw', 'password', 'hunter2')).rejects.toThrow('takes no default');
  });
});
