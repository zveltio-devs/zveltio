/**
 * ADR 0090: an m2a field holds links to records of several collections. No
 * foreign key covers it, so the engine checks each link when it is written, and
 * each linked record is read through its own collection's gate.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const stamp = Date.now();
const NOTES = `hm2a_notes_${stamp}`;
const INVOICES = `hm2a_invoices_${stamp}`;
const CLIENTS = `hm2a_clients_${stamp}`;
const OTHER = `hm2a_other_${stamp}`;
const NOBODY = '00000000-0000-4000-8000-00000000abcd';

d('m2a fields (ADR 0090)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let invoice = '';
  let client = '';
  let both = '';

  const call = async (method: string, path: string, body?: unknown, cookie = god) => {
    const res = await app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };
  const notes = (method: string, rest = '', body?: unknown, cookie?: string) =>
    call(method, `/api/data/${NOTES}${rest}`, body, cookie);
  const filtered = async (about: unknown, cookie?: string) => {
    const res = await notes(
      'GET',
      `?sort=title&order=asc&filter=${encodeURIComponent(JSON.stringify({ about }))}`,
      undefined,
      cookie,
    );
    return res.status === 200 ? res.body.records.map((r: any) => r.title) : res.body.detail;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const title = { name: 'title', type: 'text' };
    for (const name of [INVOICES, CLIENTS, OTHER]) {
      await DDLManager.createCollection(db, { name, fields: [title] });
    }
    await DDLManager.createCollection(db, {
      name: NOTES,
      fields: [
        title,
        {
          name: 'about',
          type: 'm2a',
          options: { related_collections: [INVOICES, CLIENTS] },
        },
      ],
    });
    invoice = (await call('POST', `/api/data/${INVOICES}`, { title: 'INV-1' })).body.id;
    client = (await call('POST', `/api/data/${CLIENTS}`, { title: 'Acme' })).body.id;
    const made = await notes('POST', '', {
      title: 'both',
      about: [
        { collection: INVOICES, id: invoice.toUpperCase() },
        { collection: CLIENTS, id: client },
        { collection: INVOICES, id: invoice },
      ],
    });
    expect(made.status).toBe(201);
    both = made.body.id;
    // Repeats fold into one, in the order sent.
    expect(made.body.about).toEqual([
      { collection: INVOICES, id: invoice },
      { collection: CLIENTS, id: client },
    ]);
    await notes('POST', '', { title: 'client', about: [{ collection: CLIENTS, id: client }] });
    await notes('POST', '', { title: 'none' });
  });

  afterAll(async () => {
    for (const c of [NOTES, INVOICES, CLIENTS, OTHER]) await dropTestCollection(db, c);
  });

  it('refuses, in place, what is no link, a collection not allowed and a record that does not exist', async () => {
    const wrong = async (about: unknown) => {
      const res = await notes('POST', '', { title: 'x', about });
      expect(res.status).toBe(422);
      return res.body.errors[0].pointer;
    };
    expect(await wrong('INV-1')).toBe('/about');
    expect(await wrong([{ id: invoice }])).toBe('/about/0');
    expect(await wrong([{ collection: INVOICES, id: 'INV-1' }])).toBe('/about/0/id');
    expect(await wrong([{ collection: OTHER, id: invoice }])).toBe('/about/0/collection');
    // The id of a client is not the id of an invoice.
    const valid = { collection: INVOICES, id: invoice };
    expect(await wrong([valid, { collection: INVOICES, id: client }])).toBe('/about/1');
    const bulk = await notes('POST', '/bulk', {
      records: [{ title: 'ok' }, { title: 'x', about: [{ collection: CLIENTS, id: NOBODY }] }],
    });
    expect(JSON.stringify(bulk.body)).toContain('about/0');
  });

  it('is filtered by the record it links to, by collection, and by having none', async () => {
    const link = { collection: INVOICES, id: invoice };
    expect(await filtered({ contains: link })).toEqual(['both']);
    expect(await filtered({ contains: { collection: CLIENTS } })).toEqual(['both', 'client']);
    expect(await filtered({ null: true })).toEqual(['none']);
    expect(await filtered({ not_null: true })).toEqual(['both', 'client']);
    expect(await filtered({ eq: 'x' })).toContain('does not apply');
    expect(await filtered({ contains: 5 })).toContain('takes {');
    const text = await notes('GET', `?about[contains]=${CLIENTS}:${client}`);
    expect(text.body.records).toHaveLength(2);
    const grouped = await notes(
      'GET',
      `?filter=${encodeURIComponent(JSON.stringify({ _or: [{ title: 'none' }, { about: { contains: link } }] }))}`,
    );
    expect(grouped.body.records).toHaveLength(2);
    const count = await notes('GET', `/aggregate?fn=count&about[contains]=${CLIENTS}`);
    expect(JSON.stringify(count.body)).toContain('2');
  });

  it('has an index for that filter', async () => {
    const found = await sql<{ indexdef: string }>`
      SELECT indexdef FROM pg_indexes WHERE tablename = ${`zvd_${NOTES}`}`.execute(db);
    expect(found.rows.some((r) => /USING gin \(about\)/.test(r.indexdef))).toBe(true);
  });

  it('expands each link through its own collection, and leaves out what cannot be read', async () => {
    const one = await notes('GET', `/${both}?expand=about`);
    expect(one.body.about_expanded).toMatchObject([
      { collection: INVOICES, id: invoice, record: { title: 'INV-1', _label: 'INV-1' } },
      { collection: CLIENTS, id: client, record: { title: 'Acme' } },
    ]);
    const list = await notes('GET', '?expand=about&fields=title,about&sort=title&order=asc');
    expect(list.body.records.map((r: any) => r.about_expanded.length)).toEqual([2, 1, 0]);
    expect((await notes('GET', '?expand=about&fields=about.title')).status).toBe(400);

    const { cookie } = await createMemberSession(app, db, {
      grants: [
        { collection: NOTES, actions: ['read', 'create', 'update'] },
        { collection: INVOICES, actions: ['read'] },
      ],
    });
    const seen = await notes('GET', `/${both}?expand=about`, undefined, cookie);
    expect(seen.body.about).toHaveLength(2);
    expect(seen.body.about_expanded.map((l: any) => l.collection)).toEqual([INVOICES]);
    // Linking takes the right to read the record (ADR 0102): refused as a missing one.
    const link = (collection: string, id: string) =>
      notes('POST', '', { title: 'member', about: [{ collection, id }] }, cookie);
    const made = await link(INVOICES, invoice);
    expect(made.status).toBe(201);
    await notes('DELETE', `/${made.body.id}`);
    for (const id of [client, NOBODY]) {
      const refused = await link(CLIENTS, id);
      expect(refused.status).toBe(422);
      expect(refused.body.errors).toEqual([
        {
          pointer: '/about/0',
          detail: `no record with this id exists in "${CLIENTS}"`,
          code: 'foreign_key_violation',
        },
      ]);
    }
  });

  it('keeps a link whose record was deleted, and takes it back unchanged but not anew', async () => {
    const gone = (await call('POST', `/api/data/${INVOICES}`, { title: 'gone' })).body.id;
    const link = { collection: INVOICES, id: gone };
    const note = (await notes('POST', '', { title: 'late', about: [link] })).body.id;
    await call('DELETE', `/api/data/${INVOICES}/${gone}`);
    const read = await notes('GET', `/${note}?expand=about`);
    expect(read.body).toMatchObject({ about: [link], about_expanded: [] });
    expect((await notes('PATCH', `/${note}`, { title: 'later', about: [link] })).status).toBe(200);
    expect((await notes('PATCH', `/${both}`, { about: [link] })).status).toBe(422);
    // Emptied, it holds none, as one never set.
    const emptied = await notes('PATCH', `/${note}`, { about: [] });
    expect(emptied.body.about).toBeNull();
    expect(await filtered({ null: true })).toEqual(['later', 'none']);
    await notes('DELETE', `/${note}`);
  });

  it('changes what it links to, and refuses what does not fit it', async () => {
    const patch = (body: unknown, name = 'about') =>
      call('PATCH', `/api/collections/${NOTES}/fields/${name}`, body);
    expect((await patch({ related_collections: [] })).status).toBe(400);
    expect((await patch({ unique: true })).status).toBe(400);
    expect((await patch({ related_collections: [OTHER] }, 'title')).status).toBe(400);
    expect((await patch({ related_collections: null })).status).toBe(200);
    const other = (await call('POST', `/api/data/${OTHER}`, { title: 'any' })).body.id;
    const made = await notes('POST', '', {
      title: 'any',
      about: [{ collection: OTHER, id: other }],
    });
    expect(made.status).toBe(201);
    // The sign-in tables are not collections.
    const user = await notes('POST', '', { about: [{ collection: 'user', id: NOBODY }] });
    expect(user.status).toBe(422);

    const required = await call('POST', `/api/collections/${NOTES}/fields`, {
      name: 'subject',
      type: 'm2a',
      unique: true,
    });
    expect(required.status).toBe(400);
  });
});
