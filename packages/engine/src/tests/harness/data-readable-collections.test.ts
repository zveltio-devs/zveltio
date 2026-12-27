/**
 * `GET /api/data` lists the collections the caller may read, with the fields
 * they may see — the App's navigation and generic screens (ADR 0006) are built
 * from it, so it must answer with the same gates `GET /api/data/:collection`
 * runs: no grant, no collection; a hidden column, no field.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const OPEN = `hreadable_${STAMP}`;
const CLOSED = `hunreadable_${STAMP}`;
const BROKEN = `hbroken_${STAMP}`;

type Listed = {
  name: string;
  display_name: string | null;
  virtual_config?: unknown;
  write_only_fields?: Record<string, unknown>[];
  fields: {
    name: string;
    type: string;
    readonly?: boolean;
    defaultValue?: unknown;
    filterOperators: string[];
  }[];
};

d('GET /api/data lists what the caller may read', () => {
  let app: Hono;
  let db: Database;
  let member = '';

  const create = (name: string) =>
    DDLManager.createCollection(db, {
      name,
      displayName: 'Readable',
      fields: ['title', 'salary', 'locked'].map((f) => ({
        name: f,
        type: 'text',
        required: false,
        unique: false,
        indexed: false,
        ...(f === 'title' ? { defaultValue: 'Untitled' } : {}),
      })),
    } as never);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await create(OPEN);
    await create(CLOSED);
    await create(BROKEN);
    ({ cookie: member } = await createMemberSession(app, db, {
      grants: [
        { collection: OPEN, actions: ['read'] },
        { collection: BROKEN, actions: ['read'] },
      ],
    }));
    await db
      .insertInto('zvd_column_permissions')
      .values([
        {
          collection_name: OPEN,
          column_name: 'salary',
          role: 'member',
          can_read: false,
          can_write: false,
        },
        {
          collection_name: OPEN,
          column_name: 'locked',
          role: 'member',
          can_read: true,
          can_write: false,
        },
      ])
      .execute();
    await invalidateColumnPermCache(OPEN);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await db.deleteFrom('zvd_column_permissions').where('collection_name', '=', OPEN).execute();
    await invalidateColumnPermCache(OPEN);
    await dropTestCollection(db, OPEN);
    await dropTestCollection(db, CLOSED);
    await dropTestCollection(db, BROKEN);
  });

  it('without a session lists only what the `public` role may read (ADR 0017)', async () => {
    const res = await app.request('/api/data');
    expect(res.status).toBe(200);
    const names = ((await res.json()) as { collections: Listed[] }).collections.map((c) => c.name);
    expect(names).not.toContain(OPEN);
    expect(names).not.toContain(CLOSED);
  });

  it('names a field served to no one apart, and only to who may write it', async () => {
    const name = `hsecret_${STAMP}`;
    await DDLManager.createCollection(db, {
      name,
      fields: ['title', 'api_key'].map((f) => ({
        name: f,
        type: f === 'title' ? 'text' : 'secret',
        label: f,
        required: false,
        unique: false,
        indexed: false,
      })),
    } as never);
    try {
      const listed = async (actions: string[]) => {
        const { cookie } = await createMemberSession(app, db, {
          grants: [{ collection: name, actions }],
        });
        const res = await app.request('/api/data', { headers: { cookie } });
        const all = ((await res.json()) as { collections: Listed[] }).collections;
        return all.find((c) => c.name === name)!;
      };
      const writer = await listed(['read', 'update']);
      expect(writer.fields.map((f) => f.name)).toEqual(['title']);
      expect(writer.write_only_fields).toEqual([
        {
          name: 'api_key',
          type: 'secret',
          label: 'api_key',
          description: null,
          required: false,
          translations: {},
        },
      ]);
      expect((await listed(['read'])).write_only_fields).toBeUndefined();
    } finally {
      await dropTestCollection(db, name);
    }
  });

  it('lists the granted collection with only its visible fields', async () => {
    const res = await app.request('/api/data', { headers: { cookie: member } });
    expect(res.status).toBe(200);
    const { collections } = (await res.json()) as { collections: Listed[] };
    const names = collections.map((c) => c.name);
    expect(names).toContain(OPEN);
    expect(names).not.toContain(CLOSED);

    const open = collections.find((c) => c.name === OPEN)!;
    expect(open.display_name).toBe('Readable');
    expect('virtual_config' in open).toBe(false);
    const fields = Object.fromEntries(open.fields.map((f) => [f.name, f]));
    expect(fields.title).toBeDefined();
    expect(fields.title!.readonly).toBeUndefined();
    expect(fields.title!.defaultValue).toBe('Untitled');
    expect(fields.title!.filterOperators).toContain('contains');
    expect('defaultValue' in fields.locked!).toBe(false);
    expect(fields.salary).toBeUndefined();
    expect(fields.locked!.readonly).toBe(true);
  });

  it('leaves out a collection whose definition is malformed, not the whole list', async () => {
    // `fields` that is not an array threw in the field map and turned the
    // answer into a 500 for every caller.
    await sql`UPDATE zvd_collections SET fields = '{}'::jsonb WHERE name = ${BROKEN}`.execute(db);
    DDLManager.invalidateCache();
    try {
      const res = await app.request('/api/data', { headers: { cookie: member } });
      expect(res.status).toBe(200);
      const names = ((await res.json()) as { collections: Listed[] }).collections.map(
        (c) => c.name,
      );
      expect(names).toContain(OPEN);
      expect(names).not.toContain(BROKEN);
    } finally {
      await sql`UPDATE zvd_collections SET fields = '[]'::jsonb WHERE name = ${BROKEN}`.execute(db);
      DDLManager.invalidateCache();
    }
  });
});
