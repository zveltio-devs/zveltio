/**
 * `POST /api/data/:collection?id=`: a client that lost the answer sends the same
 * create again, and there is one record. What the id says about somebody else's
 * record is nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `own_id_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
type Rec = Record<string, unknown>;

d('a create names its own id', () => {
  let app: Hono;
  let db: Database;
  let reader = '';
  let writer = '';

  const create = async (id: string, cookie: string, title = 'a') => {
    const res = await app.request(`/api/data/${C}?id=${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title, sealed: `s-${title}` }),
    });
    return { status: res.status, body: (await res.json()) as Rec };
  };
  const rows = async () =>
    (await asEveryTenant(db, sql<Rec>`SELECT id, title FROM ${sql.id(`zvd_${C}`)} ORDER BY title`))
      .rows;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'title', type: 'text' },
        { name: 'sealed', type: 'text', encrypted: true },
      ],
    } as never);
    const grant = (actions: string[]) => ({ grants: [{ collection: C, actions }] });
    reader = (await createMemberSession(app, db, grant(['create', 'read']))).cookie;
    writer = (await createMemberSession(app, db, grant(['create']))).cookie;
  });
  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  it('makes one record however often it is sent', async () => {
    const id = crypto.randomUUID();
    const first = await create(id, reader);
    expect(first).toMatchObject({ status: 201, body: { id, title: 'a', sealed: 's-a' } });
    expect(await create(id, reader)).toMatchObject({
      status: 409,
      body: { code: 'record_exists' },
    });
    expect(await rows()).toEqual([{ id, title: 'a' }]);
  });

  it("says nothing of another person's record", async () => {
    const [{ id }] = (await rows()) as [{ id: string }];
    const refused = await create(id, writer, 'b');
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain(id);
    expect(await rows()).toHaveLength(1);
  });

  it('refuses what is no record id', async () => {
    expect(await create('1;drop', reader)).toMatchObject({
      status: 422,
      body: { errors: [{ pointer: '/id', code: 'invalid_id' }] },
    });
  });
});
