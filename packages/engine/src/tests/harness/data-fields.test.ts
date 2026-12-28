/**
 * `?fields=` answers the fields named and only takes columns away: a hidden one
 * is refused as one that does not exist, on the collection and on an expanded
 * relation, on every read path.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateColumnPermCache } from '../../lib/tenancy/column-permissions.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  forgetRuleObjects,
  getTestApp,
  harnessAvailable,
  ruleObjects,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const PARENT = `hfld_p_${Date.now()}`;
const CHILD = `hfld_c_${Date.now()}`;
type Rec = Record<string, unknown>;

d('data API ?fields=', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let member = '';
  let outsider = '';
  let parentId = '';
  let childId = '';

  const get = async (path: string, cookie = member) => {
    const res = await app.request(`/api/data/${path}`, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as Rec, etag: res.headers.get('etag') };
  };
  const rows = (body: Rec) => body.records as Rec[];
  const keys = (r: unknown) => Object.keys(r as Rec).sort();

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    await ruleObjects(db, PARENT, CHILD);
    god = await createGodSession(app, db);
    ({ cookie: member } = await createMemberSession(app, db, {
      grants: [
        { collection: PARENT, actions: ['read'] },
        { collection: CHILD, actions: ['read'] },
      ],
    }));
    ({ cookie: outsider } = await createMemberSession(app, db, {
      grants: [{ collection: CHILD, actions: ['read'] }],
    }));
    const text = (name: string) => ({
      name,
      type: 'text',
      required: false,
      unique: false,
      indexed: false,
    });
    await DDLManager.createCollection(db, {
      name: PARENT,
      fields: [text('title'), text('city'), text('secret')],
    } as never);
    await DDLManager.createCollection(db, {
      name: CHILD,
      fields: [
        text('title'),
        text('notes'),
        text('secret'),
        { ...text('parent'), type: 'm2o', options: { related_collection: PARENT } },
      ],
    } as never);
    const create = async (collection: string, body: Rec) => {
      const res = await app.request(`/api/data/${collection}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    parentId = await create(PARENT, { title: 'p', city: 'Cluj', secret: 'ps' });
    childId = await create(CHILD, { title: 'c', notes: 'long', secret: 'cs', parent: parentId });
    await create(CHILD, { title: 'd', notes: 'long', secret: 'ds', parent: parentId });
    for (const collection_name of [PARENT, CHILD]) {
      await db
        .insertInto('zvd_column_permissions')
        .values({
          collection_name,
          column_name: 'secret',
          role: '*',
          can_read: false,
          can_write: false,
        })
        .execute();
      await invalidateColumnPermCache(collection_name);
    }
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name IN (${PARENT}, ${CHILD})`.execute(
      db,
    );
    await forgetRuleObjects(db, PARENT, CHILD);
    for (const name of [CHILD, PARENT]) await dropTestCollection(db, name);
  });

  it('a collection that is not there is a 404, whether fields are named or not', async () => {
    for (const query of ['', '?fields=id,title', '?fields=title&as_of=2026-01-01T00:00:00Z']) {
      expect((await get(`no_such_${PARENT}${query}`, god)).status).toBe(404);
    }
  });

  it('answers the named fields and id, on the list, one record and as_of', async () => {
    const list = await get(`${CHILD}?fields=title`);
    expect(list.status).toBe(200);
    expect(rows(list.body)).toHaveLength(2);
    for (const r of rows(list.body)) expect(keys(r)).toEqual(['id', 'title']);

    const one = await get(`${CHILD}/${childId}?fields=title`);
    expect(one.body).toEqual({ id: childId, title: 'c' });

    const at = new Date(Date.now() + 1000).toISOString();
    const past = await get(`${CHILD}?fields=title&as_of=${at}`);
    for (const r of rows(past.body)) expect(keys(r)).toEqual(['id', 'title']);
    const pastOne = await get(`${CHILD}/${childId}?fields=title&as_of=${at}`);
    expect(pastOne.body.record).toEqual({ id: childId, title: 'c' });
  });

  it('does not serve one projection for another', async () => {
    const whole = await get(CHILD);
    const narrow = await get(`${CHILD}?fields=title`);
    const again = await get(CHILD);
    expect('notes' in rows(whole.body)[0]!).toBe(true);
    expect('notes' in rows(narrow.body)[0]!).toBe(false);
    expect('notes' in rows(again.body)[0]!).toBe(true);
    expect(narrow.etag).not.toBe(whole.etag);
  });

  it('filters, sorts and walks a cursor on fields it does not answer', async () => {
    const first = await get(`${CHILD}?fields=notes&sort=title&order=asc&limit=1`);
    expect(keys(rows(first.body)[0])).toEqual(['id', 'notes']);
    expect(rows(first.body)[0]!.id).toBe(childId);
    const next = await get(
      `${CHILD}?fields=title&sort=title&order=asc&limit=1&cursor=${first.body.next_cursor}`,
    );
    expect(rows(next.body)[0]!.title).toBe('d');
    const filtered = await get(`${CHILD}?fields=notes&title[eq]=d`);
    expect(rows(filtered.body)).toHaveLength(1);
  });

  it('refuses a hidden field as one that does not exist, on every path', async () => {
    const at = new Date().toISOString();
    for (const path of [CHILD, `${CHILD}/${childId}`]) {
      for (const more of ['', `&as_of=${at}`]) {
        for (const name of ['secret', 'nope', 'search_text']) {
          const r = await get(`${path}?fields=title,${name}${more}`);
          expect(r.status).toBe(400);
          expect(JSON.stringify(r.body)).toContain(`Unknown field: '${name}'`);
        }
      }
    }
    expect((await get(`${CHILD}?fields=,`)).status).toBe(400);
  });

  it('narrows an expanded relation, and refuses its hidden field', async () => {
    for (const path of [CHILD, `${CHILD}/${childId}`]) {
      const r = await get(`${path}?fields=title,parent.city&expand=parent`);
      const row = rows(r.body)?.[0] ?? r.body;
      expect(keys(row)).toEqual(['id', 'parent_expanded', 'title']);
      expect(row.parent_expanded).toEqual({ id: parentId, city: 'Cluj', _label: 'p' });

      const bad = await get(`${path}?fields=parent.secret&expand=parent`);
      expect(bad.status).toBe(400);
      expect(JSON.stringify(bad.body)).toContain("Unknown field: 'parent.secret'");
      expect((await get(`${path}?fields=parent.city`)).status).toBe(400);
    }
    const whole = await get(`${CHILD}/${childId}?fields=title&expand=parent`);
    expect((whole.body.parent_expanded as Rec).city).toBe('Cluj');
  });

  it('adds nothing for a caller without read on the target', async () => {
    const r = await get(`${CHILD}/${childId}?fields=title,parent.secret&expand=parent`, outsider);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: childId, title: 'c' });
  });
});
