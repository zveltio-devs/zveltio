/**
 * `GET /api/admin/schema/export`: the live schema as files, byte-stable.
 *
 * A pull with no change must produce no diff, so the output is checked twice
 * for the same bytes, and its keys for sorted order. What is out of the
 * artifact — engine collections and grants scoped to one tenant — is checked
 * as absent, not assumed.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { serialize } from '../../lib/schema-artifact/export.js';
import { collectionsFromSchemaFiles, emitCollectionTypes } from '@zveltio/sdk/codegen';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = 'schema_export_probe';
const ROLE = 'schema_export_role';
const TENANT = '00000000-0000-0000-0000-0000000000aa';

d('schema export', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  const pull = async () => {
    const res = await app.request('/api/admin/schema/export', { headers: { cookie } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { files: Record<string, string> }).files;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      displayName: 'Probe',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'body', type: 'text' },
      ],
    } as never);
    await sql`INSERT INTO zvd_rls_policies (collection, role, filter_field, filter_value_source)
              VALUES (${COLLECTION}, ${ROLE}, 'title', 'user.id')`.execute(db);
    await sql`INSERT INTO zvd_column_permissions (collection_name, column_name, role, can_read, can_write)
              VALUES (${COLLECTION}, 'body', ${ROLE}, true, false)`.execute(db);
    await sql`INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3) VALUES
                ('p', ${ROLE}, '*', ${COLLECTION}, 'update'),
                ('p', ${ROLE}, '*', ${COLLECTION}, 'read'),
                ('p', ${ROLE}, ${TENANT}, ${COLLECTION}, 'delete')`.execute(db);
  });

  afterAll(async () => {
    await sql`DELETE FROM zvd_permissions WHERE v0 = ${ROLE}`.execute(db);
    await sql`DELETE FROM zvd_rls_policies WHERE role = ${ROLE}`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE role = ${ROLE}`.execute(db);
    await dropTestCollection(db, COLLECTION);
  });

  it('gives `generate-types --from` the types the engine gives (RFC §8)', async () => {
    const fromFiles = collectionsFromSchemaFiles(await pull()).find((c) => c.name === COLLECTION)!;
    const res = await app.request(`/api/admin/types/${COLLECTION}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const engine = await res.text();
    expect(engine).toContain('title: string;');
    expect(emitCollectionTypes(fromFiles)).toBe(engine);
    const all = await (await app.request('/api/admin/types', { headers: { cookie } })).text();
    expect(all).toContain(engine);
  });

  // The record type names what the data API answers, no more and no less:
  // `status` stopped being a system column, so a type that still had it promised
  // a key no row carries.
  it('types the record with the keys a data API row carries', async () => {
    const created = await app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: 'typed', body: 'b' }),
    });
    expect(created.status).toBe(201);
    const list = await app.request(`/api/data/${COLLECTION}`, { headers: { cookie } });
    const row = ((await list.json()) as { records: Record<string, unknown>[] }).records[0]!;
    const types = await (
      await app.request(`/api/admin/types/${COLLECTION}`, { headers: { cookie } })
    ).text();
    const keys = [...types.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);
    expect(keys.sort()).toEqual(Object.keys(row).sort());
  });

  // An enum is its values, and a required field with a default may be left out
  // of a create: the engine refuses another value and stores the default. Both
  // generators say so, and the API agrees.
  it('types an enum as its values and a defaulted required field as optional input', async () => {
    const name = 'schema_export_enum_probe';
    await DDLManager.createCollection(db, {
      name,
      displayName: 'Enum probe',
      fields: [
        { name: 'title', type: 'text', required: true },
        {
          name: 'stage',
          type: 'enum',
          required: true,
          defaultValue: 'new',
          options: { values: ['new', 'won'] },
        },
        { name: 'note', type: 'text' },
      ],
    } as never);
    try {
      const engine = await (
        await app.request(`/api/admin/types/${name}`, { headers: { cookie } })
      ).text();
      expect(engine).toContain(
        'export interface Schema_export_enum_probeInput {\n  title: string;\n  stage?: "new" | "won";\n  note?: string | null;\n}',
      );
      expect(engine).toContain(
        'extends Schema_export_enum_probeInput {\n  stage: "new" | "won";\n  id: string;',
      );
      const fromFiles = collectionsFromSchemaFiles(await pull()).find((c) => c.name === name)!;
      expect(emitCollectionTypes(fromFiles)).toBe(engine);

      const post = (body: unknown) =>
        app.request(`/api/data/${name}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify(body),
        });
      const created = await post({ title: 'no stage' });
      expect(created.status).toBe(201);
      const list = await app.request(`/api/data/${name}`, { headers: { cookie } });
      const rows = ((await list.json()) as { records: { stage: string; note: string | null }[] })
        .records;
      expect(rows.map((r) => [r.stage, r.note])).toEqual([['new', null]]);
      expect((await post({ title: 'bad', stage: 'lost' })).status).toBe(422);
    } finally {
      await dropTestCollection(db, name);
    }
  });

  it('writes a collection with its fields, row rules and column permissions', async () => {
    const files = await pull();
    const col = JSON.parse(files[`collections/${COLLECTION}.json`]);
    expect(col.name).toBe(COLLECTION);
    expect(col.displayName).toBe('Probe');
    expect(col.fields.map((f: { name: string }) => f.name)).toEqual(['title', 'body']);
    expect(col.fields[0].required).toBe(true);
    // A false flag is the default and is not written.
    expect('required' in col.fields[1]).toBe(false);
    expect(col.rowRules).toEqual([{ role: ROLE, field: 'title', op: 'eq', value: 'user.id' }]);
    expect(col.columnPermissions).toEqual([
      { role: ROLE, column: 'body', read: true, write: false },
    ]);
  });

  it('keeps global grants and leaves tenant-scoped ones out', async () => {
    const roles = JSON.parse((await pull())['roles.json']).roles as {
      name: string;
      permissions: { resource: string; actions: string[] }[];
    }[];
    expect(roles.find((r) => r.name === ROLE)?.permissions).toEqual([
      { resource: COLLECTION, actions: ['read', 'update'] },
    ]);
  });

  // A grant made to one user (better-auth id, `p <user id> * …`) is that
  // user's, not a role's: pulled as a role, apply elsewhere refuses its name
  // and a plan here offers to remove it when the files leave it out.
  it("leaves a user's own grants out of roles.json, and the plan leaves them alone", async () => {
    const [{ id }] = (await sql<{ id: string }>`SELECT id FROM "user" LIMIT 1`.execute(db)).rows;
    await sql`INSERT INTO zvd_permissions (ptype, v0, v1, v2, v3)
              VALUES ('p', ${id}, '*', ${COLLECTION}, 'read')`.execute(db);
    try {
      const files = await pull();
      const roles = JSON.parse(files['roles.json']).roles as { name: string }[];
      expect(roles.map((r) => r.name)).not.toContain(id);
      const without = { roles: roles.filter((r) => r.name !== id) };
      const res = await plan({ ...files, 'roles.json': serialize(without) });
      expect(((await res.json()) as { steps: unknown[] }).steps).toEqual([]);
    } finally {
      await sql`DELETE FROM zvd_permissions WHERE ptype = 'p' AND v0 = ${id} AND v2 = ${COLLECTION}`.execute(
        db,
      );
    }
  });

  it('leaves engine collections out', async () => {
    const system = await sql<{ name: string }>`
      SELECT name FROM zvd_collections WHERE is_system LIMIT 1`.execute(db);
    const files = await pull();
    for (const { name } of system.rows) expect(files[`collections/${name}.json`]).toBeUndefined();
  });

  it('gives the same bytes twice, with sorted keys', async () => {
    const a = await pull();
    expect(await pull()).toEqual(a);
    for (const content of Object.values(a)) {
      expect(serialize(JSON.parse(content))).toBe(content);
    }
    expect(Object.keys(JSON.parse(a[`collections/${COLLECTION}.json`]))).toEqual([
      '$schema',
      'name',
      'columnPermissions',
      'displayName',
      'fields',
      'icon',
      'isPermissioned',
      'relations',
      'routeGroup',
      'rowRules',
      'singularName',
      'sort',
      'validation',
      'validationGroups',
    ]);
  });

  it('is refused without an instance admin', async () => {
    expect((await app.request('/api/admin/schema/export')).status).toBe(401);
    expect((await app.request('/api/admin/schema/plan', { method: 'POST' })).status).toBe(401);
  });

  const plan = (files: unknown) =>
    app.request('/api/admin/schema/plan', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ files }),
    });

  it('plans nothing for its own export, and the edit made to the files', async () => {
    const files = await pull();
    let res = await plan(files);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { steps: unknown[] }).steps).toEqual([]);

    const path = `collections/${COLLECTION}.json`;
    const col = JSON.parse(files[path]);
    col.fields.push({ name: 'summary', type: 'text' });
    res = await plan({ ...files, [path]: serialize(col) });
    expect(((await res.json()) as { steps: unknown[] }).steps).toEqual([
      {
        change: '+',
        target: COLLECTION,
        action: 'add field summary (text)',
        op: { kind: 'addField', collection: COLLECTION, field: { name: 'summary', type: 'text' } },
      },
    ]);
  });

  it('answers 400 for a malformed file set', async () => {
    const res = await plan({ 'roles.json': '{}' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toBe(
      'zveltio-schema.json is missing',
    );
  });
});
