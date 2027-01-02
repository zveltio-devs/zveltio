/**
 * A virtual collection's records by the ids its source gives them, and the
 * source's credential sealed at rest. A numeric or text id answered 404 before
 * the source was asked, `id_field` was read by nothing, and `auth_value` was
 * used as it was stored.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, encryptField } from '../../lib/data/index.js';
import { toJsonb } from '../../lib/jsonb.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import { rotateKeys } from '../../lib/rotate-keys.js';
import { fieldKeyId } from '../../lib/security/index.js';
import { isVirtualId, virtualAuthAad } from '../../lib/virtual-collection-adapter.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `hvids_${Date.now()}`;
// An address, not a name: where a name resolves, `safeFetch` dials what it resolved to.
const BASE = 'https://93.184.216.34/shop';

d('virtual collection ids and credential (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const originalFetch = globalThis.fetch;
  let calls: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];

  /** What the source answers; `held` null: it holds no such record (a GET is 404). */
  const answer = (body: unknown, status = 200, held?: null) => {
    calls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push({
        method: init?.method ?? 'GET',
        path: url.replace(BASE, ''),
        auth: new Headers(init?.headers).get('authorization'),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (held === null && calls.at(-1)!.method === 'GET')
        return new Response('{}', { status: 404 });
      return new Response(status === 204 ? null : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  };
  const call = (method: string, path: string, body?: unknown) =>
    app.request(`/api/data/${COLLECTION}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await db
      .insertInto('zvd_collections')
      .values({
        name: COLLECTION,
        display_name: COLLECTION,
        singular_name: COLLECTION,
        source_type: 'virtual',
        virtual_config: toJsonb({
          source_url: BASE,
          auth_type: 'bearer',
          auth_value: await encryptField('source-token', virtualAuthAad(COLLECTION)),
          field_mapping: { title: 'name' },
          list_path: '$.items',
          list_endpoint: '/products',
          get_endpoint: '/products/:id',
          id_field: 'sku',
        }),
        fields: toJsonb([
          { name: 'title', type: 'text', required: false, unique: false, indexed: false },
        ]),
      })
      .execute();
    DDLManager.invalidateCache(COLLECTION);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterAll(async () => {
    await db?.deleteFrom('zvd_collections').where('name', '=', COLLECTION).execute();
    DDLManager.invalidateCache(COLLECTION);
  });

  it("a list serves the source's id as `id`, asked for with the opened credential", async () => {
    answer({ items: [{ sku: 1042, name: 'Lamp', id: 'internal' }], total: 1 });
    const res = await call('GET', '?filter={"id":"1042"}&sort=id&order=asc');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { records: unknown[] }).records).toEqual([
      { sku: 1042, id: '1042', title: 'Lamp' },
    ]);
    expect(calls[0]!.auth).toBe('Bearer source-token');
    const asked = new URLSearchParams(calls[0]!.path.split('?')[1]);
    expect(asked.get('sku')).toBe('1042');
    expect(asked.get('sort')).toBe('sku');
  });

  it('a record is read, changed and deleted by that id', async () => {
    answer({ sku: 'A/7 b', name: 'Lamp' });
    const got = await call('GET', `/${encodeURIComponent('A/7 b')}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ sku: 'A/7 b', id: 'A/7 b', title: 'Lamp' });
    expect(calls[0]!.path).toBe('/products/A%2F7%20b');

    answer({ sku: '1042', name: 'Lamp 2' });
    expect((await call('PATCH', '/1042', { title: 'Lamp 2' })).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({
      method: 'PATCH',
      path: '/products/1042',
      body: { name: 'Lamp 2' },
    });
    expect((await call('PUT', '/1042', { title: 'Lamp 2' })).status).toBe(200);

    answer(null, 204);
    expect((await call('DELETE', '/1042')).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/products/1042' });
  });

  it('a create names the record under the id the source calls it by', async () => {
    answer({ sku: 'N1', name: 'New' }, 201, null);
    const res = await call('POST', '', { id: 'N1', title: 'New' });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { id: string }).id).toBe('N1');
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/products/N1'],
      ['POST', '/products'],
    ]);
    expect(calls[1]!.body).toEqual({ sku: 'N1', name: 'New' });
  });

  it('a create may not name a record the source holds', async () => {
    for (const id of ['1042', 1042]) {
      answer({ sku: 1042, name: 'Lamp' });
      const res = await call('POST', '', { id, title: 'Mine now' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'unique_violation' });
      expect(calls.map((c) => c.method)).toEqual(['GET']);
    }
    // It is not known whether the source holds it.
    answer({ error: 'down' }, 500);
    expect((await call('POST', '', { id: '1042', title: 'x' })).status).toBe(502);
    expect(calls.map((c) => c.method)).toEqual(['GET']);

    for (const id of ['', '..']) {
      answer({});
      expect((await call('POST', '', { id, title: 'x' })).status).toBe(422);
      expect(calls).toEqual([]);
    }
  });

  it('a create that names no id asks the source nothing first', async () => {
    answer({ sku: 'N2', name: 'New' }, 201);
    expect((await call('POST', '', { title: 'New' })).status).toBe(201);
    expect(calls.map((c) => c.method)).toEqual(['POST']);
  });

  it('an id that would climb the source path is no id', () => {
    // `..` survives encodeURIComponent, and a URL parser resolves it.
    for (const id of ['', '.', '..']) expect(isVirtualId(id)).toBe(false);
    for (const id of ['1042', 'A/7 b', '...', '../x']) expect(isVirtualId(id)).toBe(true);
  });

  it('a bulk write and time travel are refused, not run on a missing table', async () => {
    answer({});
    for (const [method, body] of [
      ['POST', { records: [{ title: 'x' }] }],
      ['PATCH', { records: [{ id: '1', title: 'x' }] }],
      ['DELETE', { ids: ['1'] }],
    ] as const) {
      const res = await call(method, '/bulk', body);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('virtual collection');
    }
    for (const path of ['/1042', '']) {
      const past = await call('GET', `${path}?as_of=2026-01-01T00:00:00Z`);
      expect(past.status).toBe(400);
      expect(await past.text()).toContain('as_of');
    }
    expect(calls).toEqual([]);
  });

  it('rotate-keys rewrites the credential under the current key', async () => {
    const [list, k0] = [process.env.FIELD_ENCRYPTION_KEYS, process.env.FIELD_ENCRYPTION_KEY!];
    const k1 = 'cd'.repeat(32);
    process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k0}`;
    try {
      await rotateKeys(db);
      const stored = await sql<{ v: string }>`
        SELECT virtual_config->>'auth_value' AS v FROM zvd_collections
         WHERE name = ${COLLECTION}`.execute(db);
      expect(stored.rows[0]!.v).toStartWith(`enc:v2:${fieldKeyId(k1)}:`);
      DDLManager.invalidateCache(COLLECTION);
      answer({ items: [] });
      await call('GET', '');
      expect(calls[0]!.auth).toBe('Bearer source-token');
    } finally {
      // Back under the key the other files of this run hold.
      process.env.FIELD_ENCRYPTION_KEYS = `${k0},${k1}`;
      await rotateKeys(db);
      if (list === undefined) delete process.env.FIELD_ENCRYPTION_KEYS;
      else process.env.FIELD_ENCRYPTION_KEYS = list;
    }
  });

  it('a write is held to types, required fields and validation rules', async () => {
    const field = (name: string, type: string, required = false) => ({
      name,
      type,
      required,
      unique: false,
      indexed: false,
    });
    const setFields = async (fields: unknown[]) => {
      await db
        .updateTable('zvd_collections')
        .set({ fields: toJsonb(fields) })
        .where('name', '=', COLLECTION)
        .execute();
      DDLManager.invalidateCache(COLLECTION);
    };
    await setFields([field('title', 'text', true), field('stock', 'number')]);
    const rule = (name: string, type: string, config: unknown) =>
      sql`INSERT INTO zv_validation_rules
            (collection, field_name, rule_type, rule_config, error_message, is_active)
          VALUES (${COLLECTION}, ${name}, ${type}, ${JSON.stringify(config)}::jsonb, 'refused by rule', TRUE)`.execute(
        db,
      );
    await rule('title', 'maxLength', { value: 5 });
    await rule('stock', 'transition', { expression: 'value >= previous' });
    invalidateRulesCache(COLLECTION);
    try {
      const refused = async (method: string, path: string, body: unknown, on: string) => {
        answer({ sku: '1042', name: 'Lamp', stock: 10 });
        const res = await call(method, path, body);
        const text = await res.text();
        expect({ status: res.status, text }).toMatchObject({ status: 422 });
        expect(JSON.parse(text).errors[0].pointer).toBe(on);
        // Only ever read, for the rule that compares with the stored value.
        expect(calls.every((sent) => sent.method === 'GET')).toBe(true);
      };
      await refused('POST', '', { stock: 1 }, '/title');
      await refused('POST', '', { title: 'Lamp', stock: 'many' }, '/stock');
      await refused('POST', '', { title: 'Chandelier' }, '/title');
      await refused('PATCH', '/1042', { title: 'Chandelier' }, '/title');
      await refused('PATCH', '/1042', { stock: 9 }, '/stock');

      answer({ sku: '1042', name: 'Lamp', stock: 11 });
      expect((await call('PATCH', '/1042', { stock: 11 })).status).toBe(200);
      expect(calls.at(-1)!.body).toEqual({ stock: 11 });
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE collection = ${COLLECTION}`.execute(db);
      invalidateRulesCache(COLLECTION);
      await setFields([field('title', 'text')]);
    }
  });

  it('sync and comments say what they cannot do, where they answered 500', async () => {
    const post = async (path: string, body: unknown) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
      return { status: res.status, text: await res.text() };
    };
    answer({});
    const operations = (['create', 'update', 'delete'] as const).map((operation) => ({
      collection: COLLECTION,
      recordId: crypto.randomUUID(),
      operation,
      payload: { title: 'x' },
    }));
    const pushed = await post('/api/sync/push', { operations });
    expect(pushed.status).toBe(200);
    const { results } = JSON.parse(pushed.text) as { results: { status: string; error: string }[] };
    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.status).toBe('error');
      expect(r.error).toContain('not available on a virtual collection');
    }

    for (const [path, body] of [
      ['/api/sync/pull', { collections: [COLLECTION] }],
      ['/api/sync/held', { collection: COLLECTION }],
      [`/api/revisions/record/${COLLECTION}/1042/comments`, { comment: 'x' }],
    ] as const) {
      const res = await post(path, body);
      expect(res.status).toBe(400);
      expect(res.text).toContain('not available on a virtual collection');
    }
    const comments = await app.request(`/api/revisions/record/${COLLECTION}/1042/comments`, {
      headers: { cookie },
    });
    expect(comments.status).toBe(400);
    expect(calls).toEqual([]);
  });
});
