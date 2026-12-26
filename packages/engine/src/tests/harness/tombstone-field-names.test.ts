/**
 * A record is deleted whatever its collection's fields are called. The
 * tombstone trigger reads the deleted rows beside its own variables, and a field
 * with a variable's name (`t`, `tg_table_name`) made every delete a 500 (158).
 * And `zvd_relations` takes no `m2a` (159, ADR 0090).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asDefaultTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `tomb_${String(Date.now()).slice(-7)}`;

d('fields named as the tombstone trigger’s variables', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: ['t', 'tg_table_name', 'collection', 'row_id'].map((name) => ({
        name,
        type: 'text',
      })),
    });
  });

  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  it('a record is deleted and leaves its tombstone', async () => {
    const made = await app.request(`/api/data/${C}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ t: 'a', tg_table_name: 'b', collection: 'c', row_id: 'd' }),
    });
    const text = await made.text();
    expect(made.status, text).toBe(201);
    const id = JSON.parse(text).record?.id ?? JSON.parse(text).id;
    const gone = await app.request(`/api/data/${C}/${id}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(gone.status, await gone.text()).toBeLessThan(300);
    const { rows } = await asDefaultTenant(
      db,
      sql<{ row_id: string }>`
        SELECT row_id::text FROM zv_sync_tombstones WHERE collection = ${`zvd_${C}`}`,
    );
    expect(rows).toEqual([{ row_id: id }]);
  });

  it('a relation of type m2a is refused by the database', async () => {
    const insert = sql`
      INSERT INTO zvd_relations (name, type, source_collection, source_field, target_collection)
      VALUES (${`${C}_m2a`}, 'm2a', ${C}, 't', ${C})`.execute(db);
    await expect(insert).rejects.toThrow(/zvd_relations_type_check/);
  });
});
