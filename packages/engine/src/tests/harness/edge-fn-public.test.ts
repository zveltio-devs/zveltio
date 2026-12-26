/**
 * Phase C — public edge function invoke at `/api/fn/:name`.
 *
 * `/api/fn` is the engine's and stays the engine's: the extension defers to it
 * on purpose (it authenticates a session OR a tenant-bound API key, resolves
 * the function per request so a new one answers immediately, and applies the
 * anonymous rate limit). CRUD is the extension's. These assertions are about
 * the invoke half only.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { generateApiKey, hashApiKey } from '../../lib/security/index.js';
import {
  asDefaultTenant,
  createGodSession,
  createKeyCreator,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const FN = `pub-fn-${Date.now()}`;
const CODE = `async function handler(req) {
  return { status: 200, body: { echo: req.body?.ping ?? false } };
}`;
const KEYS = {
  valid: { raw: generateApiKey(), tenant: '00000000-0000-0000-0000-000000000001' },
  foreign: { raw: generateApiKey(), tenant: '00000000-0000-0000-0000-0000000000fd' },
};

d('public edge function invoke (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  let fnId: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);

    // Seeded straight into the table: the subject here is `/api/fn`, not the
    // administration routes (edge-function-admin.test.ts), so the fixture is
    // set up by the shortest honest route.
    const row = await asDefaultTenant(db, (t) =>
      t
        .insertInto('zv_edge_functions')
        .values({
          name: FN,
          display_name: 'Public Harness Fn',
          code: CODE,
          http_method: 'POST',
          // NOT NULL, and derived from the name by the CRUD route this no longer
          // goes through — so it has to be spelled out here.
          path: `/api/fn/${FN}`,
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    fnId = (row as { id: string }).id;
    for (const [name, k] of Object.entries(KEYS)) {
      await sql`
        INSERT INTO zv_api_keys (name, key_hash, key_prefix, scopes, is_active, tenant_id, created_by)
        VALUES (${`${FN}-${name}`}, ${await hashApiKey(k.raw)}, ${k.raw.slice(0, 12)},
                '[{"collection":"$edge","actions":["execute"]}]'::jsonb, true, ${k.tenant}::uuid,
                ${await createKeyCreator(db)})
      `.execute(db);
    }
  });

  afterAll(async () => {
    if (db) await sql`DELETE FROM zv_api_keys WHERE name LIKE ${`${FN}-%`}`.execute(db);
    if (!db || !fnId) return;
    await asDefaultTenant(db, (t) =>
      t.deleteFrom('zv_edge_function_logs').where('function_id', '=', fnId).execute(),
    ).catch(() => {});
    await asDefaultTenant(db, (t) =>
      t.deleteFrom('zv_edge_functions').where('id', '=', fnId).execute(),
    ).catch(() => {});
  });

  it('POST /api/fn/:name invokes with session auth', async () => {
    const res = await app.request(`/api/fn/${FN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ ping: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { echo?: boolean };
    expect(body.echo).toBe(true);
  });

  it('logs a call whose body holds a NUL', async () => {
    const res = await app.request(`/api/fn/${FN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', cookie },
      body: 'before\0after',
    });
    expect(res.status).toBe(200);
    const row = await asDefaultTenant(db, (t) =>
      t
        .selectFrom('zv_edge_function_logs')
        .select('request_body')
        .where('function_id', '=', fnId)
        .where('request_body', 'like', 'before%')
        .executeTakeFirst(),
    );
    expect(row?.request_body).toBe('before\ufffdafter');
  });

  it('rejects unauthenticated invoke', async () => {
    const res = await app.request(`/api/fn/${FN}`, { method: 'POST' });
    expect(res.status).toBe(401);
  });

  // `requestApiKey` reads a key from `X-API-Key` or `Authorization: Bearer`;
  // this route read only the first, so a bearer key got 401 — which the SDK
  // reads as "signed out".
  const invokeWith = (headers: Record<string, string>) =>
    app.request(`/api/fn/${FN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ ping: true }),
    });

  it('invokes with an API key sent as a bearer token', async () => {
    const res = await invokeWith({ Authorization: `Bearer ${KEYS.valid.raw}` });
    expect(res.status).toBe(200);
  });

  it('invokes with an API key sent as X-API-Key', async () => {
    expect((await invokeWith({ 'X-API-Key': KEYS.valid.raw })).status).toBe(200);
  });

  it("refuses another tenant's key, in either header", async () => {
    expect((await invokeWith({ Authorization: `Bearer ${KEYS.foreign.raw}` })).status).toBe(401);
    expect((await invokeWith({ 'X-API-Key': KEYS.foreign.raw })).status).toBe(401);
  });

  it('returns 404 for unknown function name', async () => {
    const res = await app.request('/api/fn/no-such-fn-xyz', {
      method: 'POST',
      headers: { cookie },
    });
    expect(res.status).toBe(404);
  });

  describe('what the function receives and answers', () => {
    const ids: string[] = [];
    let seq = 0;
    afterAll(async () => {
      for (const id of ids) {
        await app.request(`/api/edge-functions/${id}`, { method: 'DELETE', headers: { cookie } });
      }
    });

    const create = (name: string, code: string) =>
      app.request('/api/edge-functions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ name, code, http_method: 'ANY' }),
      });

    /** Runs a handler of this body over HTTP, and reads the log line it left. */
    const run = async (handler: string, init: { type?: string; body?: string } = {}) => {
      const name = `${FN}-io-${++seq}`;
      const made = await create(name, `async function handler(request, env) { ${handler} }`);
      expect(made.status).toBe(201);
      const { id } = ((await made.json()) as { function: { id: string } }).function;
      ids.push(id);
      const res = await app.request(`/api/fn/${name}`, {
        method: 'POST',
        headers: { cookie, ...(init.type ? { 'Content-Type': init.type } : {}) },
        body: init.body,
      });
      const logs = await app.request(`/api/edge-functions/${id}/logs`, { headers: { cookie } });
      return {
        status: res.status,
        type: res.headers.get('content-type'),
        headers: res.headers,
        text: await res.text(),
        logs: ((await logs.json()) as { logs: Array<{ status: number; error: string | null }> })
          .logs,
      };
    };

    const ECHO = 'return { status: 200, body: [request.body, request.rawBody] };';

    it('gets the body its content type reads, and the text as it was sent', async () => {
      const json = '{ "a" : 1 }';
      for (const [type, body, parsed] of [
        ['application/json', json, { a: 1 }],
        ['application/vnd.api+json; charset=utf-8', json, { a: 1 }],
        ['application/x-www-form-urlencoded', 'text=hi+there&n=1', { text: 'hi there', n: '1' }],
        ['text/plain', 'hello', 'hello'],
        ['application/xml', '<a/>', null],
      ] as const) {
        const res = await run(ECHO, { type, body });
        expect([type, JSON.parse(res.text)]).toEqual([type, [parsed, body]]);
      }
      expect((await run(ECHO, { type: 'application/json', body: '{"a":' })).status).toBe(400);
    });

    it("a page has an origin of its own, and touches nothing on the engine's", async () => {
      const res = await run(
        `return { status: 200, body: '<script>1</script>', headers: {
          'content-type': 'text/html', 'content-security-policy': "img-src 'none'",
          'set-cookie': 'better-auth.session_token=x; Path=/', 'clear-site-data': '"cookies"',
          'service-worker-allowed': '/', 'x-own': 'kept' } };`,
      );
      expect(res.status).toBe(200);
      const csp = res.headers.get('content-security-policy')!;
      expect(csp).toStartWith("img-src 'none', sandbox ");
      expect(csp).not.toContain('allow-same-origin');
      expect(csp).not.toContain('top-navigation');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      for (const name of ['set-cookie', 'clear-site-data', 'service-worker-allowed'])
        expect([name, res.headers.get(name)]).toEqual([name, null]);
      expect(res.headers.get('x-own')).toBe('kept');
    });

    it('answers text, a redirect, an empty response or a Response as what they are', async () => {
      const html = await run(
        `return { status: 200, body: '<p>"x"</p>', headers: { 'content-type': 'text/html' } };`,
      );
      expect([html.type, html.text]).toEqual(['text/html', '<p>"x"</p>']);
      // Without a content type the answer is JSON, a string included.
      const plain = await run(`return 'x';`);
      expect([plain.type, plain.text]).toEqual(['application/json', '"x"']);

      expect(await run('return { status: 204 };')).toMatchObject({ status: 204, text: '' });
      expect(
        await run(`return { status: 302, headers: { location: 'https://example.com' } };`),
      ).toMatchObject({ status: 302, text: '' });

      const made = await run(`return new Response('made', { status: 202 });`);
      expect([made.status, made.type, made.text]).toEqual([
        202,
        'text/plain;charset=utf-8',
        'made',
      ]);
      const json = await run('return Response.json({ a: 1 }, { status: 201 });');
      expect([json.status, json.text]).toEqual([201, '{"a":1}']);
    });

    it('logs an answer HTTP cannot carry as the failure it is', async () => {
      for (const answer of [
        '{ status: 9999, body: 1 }',
        `{ status: 200, headers: { 'a b': 'c' } }`,
      ]) {
        const res = await run(`return ${answer};`);
        expect(res.status).toBe(500);
        expect(res.text).toContain('not a valid response');
        expect(res.logs).toEqual([
          expect.objectContaining({
            status: 500,
            error: expect.stringContaining('not a valid response'),
          }),
        ]);
      }
    });

    it('refuses a second function of the same name', async () => {
      expect((await create(FN, '')).status).toBe(409);
    });
  });
});
