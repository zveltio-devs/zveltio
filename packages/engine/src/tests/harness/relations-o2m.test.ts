/**
 * Phase C — /api/relations o2m lifecycle (routes/relations.ts + ddl-manager applyRelationFK).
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
const PARENT = `ho2m_p_${Date.now()}`;
const CHILD = `ho2m_c_${Date.now()}`;

d('relations o2m (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let relationId: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const textField = {
      name: 'title',
      type: 'text',
      required: true,
      unique: false,
      indexed: false,
    } as never;
    await DDLManager.createCollection(db, { name: PARENT, fields: [textField] });
    await DDLManager.createCollection(db, { name: CHILD, fields: [textField] });
  });

  afterAll(async () => {
    if (!db) return;
    for (const name of [CHILD, PARENT]) {
      await sql
        .raw(`DROP TABLE IF EXISTS "zvd_${name}" CASCADE`)
        .execute(db)
        .catch(() => {});
      await db
        .deleteFrom('zvd_collections')
        .where('name', '=', name)
        .execute()
        .catch(() => {});
    }
    await db
      .deleteFrom('zvd_relations')
      .where('source_collection', '=', PARENT)
      .execute()
      .catch(() => {});
  });

  it('POST /api/relations creates o2m virtual field + target FK column', async () => {
    const res = await app.request('/api/relations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        name: `${PARENT}_items`,
        type: 'o2m',
        source_collection: PARENT,
        source_field: 'items',
        target_collection: CHILD,
        target_field: 'parent_id',
        on_delete: 'CASCADE',
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { relation: { id: string } };
    relationId = body.relation.id;

    const cols = await asDefaultTenant(
      db,
      sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = ${`zvd_${CHILD}`} AND column_name = 'parent_id'
    `,
    );
    expect(cols.rows.length).toBe(1);

    const parentRow = await DDLManager.getCollection(db, PARENT);
    const fields =
      typeof parentRow?.fields === 'string'
        ? JSON.parse(parentRow.fields)
        : (parentRow?.fields ?? []);
    expect(
      fields.some((f: { name: string; type: string }) => f.name === 'items' && f.type === 'o2m'),
    ).toBe(true);
  });

  it('DELETE /api/relations/:id cleans up FK and metadata', async () => {
    const res = await app.request(`/api/relations/${relationId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    relationId = '';
  });

  // Made with the collection, the key's column did not exist; made as a field,
  // it existed and the target did not list it. Either way nothing could be linked.
  it.each(['with the collection', 'as a new field'])(
    'an o2m made %s can be linked',
    async (how) => {
      const stamp = `${Date.now()}`;
      const child = `ho2m_k_${stamp}`;
      const parent = `ho2m_o_${stamp}`;
      const send = async (method: string, path: string, body?: unknown) => {
        const res = await app.request(path, {
          method,
          headers: { 'Content-Type': 'application/json', cookie },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        expect(res.status).toBeLessThan(300);
        return (await res.json()) as Record<string, never>;
      };
      const title = { name: 'title', type: 'text' };
      const items = { name: 'items', type: 'o2m', options: { related_collection: child } };
      const whole = how === 'with the collection';
      try {
        await send('POST', '/api/collections', { name: child, fields: [title] });
        await send('POST', '/api/collections', {
          name: parent,
          fields: whole ? [title, items] : [title],
        });
        if (!whole) await send('POST', `/api/collections/${parent}/fields`, items);

        const { id } = await send('POST', `/api/data/${parent}`, { title: 'order' });
        const line = await send('POST', `/api/data/${child}`, {
          title: 'line',
          [`${parent}_id`]: id,
        });
        expect(line[`${parent}_id`]).toBe(id);
        const filter = encodeURIComponent(JSON.stringify({ [`${parent}_id`]: id }));
        const { records } = await send('GET', `/api/data/${child}?filter=${filter}`);
        expect(records).toHaveLength(1);

        const { files } = await send('GET', '/api/admin/schema/export');
        const { steps } = await send('POST', '/api/admin/schema/plan', { files });
        expect(steps).toEqual([] as never);
      } finally {
        await dropTestCollection(db, child);
        await dropTestCollection(db, parent);
      }
    },
  );
});
