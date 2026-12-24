/**
 * Input the caller got wrong answers 4xx, never a 500: a 500 says "try again"
 * to a client and wakes an operator for nothing.
 */

import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('bad input is refused, not a server fault (in-process)', () => {
  let app: Hono;
  let god = '';
  let db: Awaited<ReturnType<typeof getTestApp>>['db'];
  beforeAll(async () => {
    const t = await getTestApp();
    app = t.app;
    db = t.db;
    god = await createGodSession(app, t.db);
  });

  const cases: Array<[string, string, string | undefined, number]> = [
    ['GET', '/api/saved-queries/not-a-uuid', undefined, 404],
    ['PUT', '/api/saved-queries/not-a-uuid', '{}', 404],
    ['DELETE', '/api/saved-queries/not-a-uuid', undefined, 404],
    ['POST', '/api/saved-queries/not-a-uuid/run', '{}', 404],
    ['GET', '/api/saved-queries?collection=%00', undefined, 400],
    ['GET', '/api/webhooks/dlq?limit=-1', undefined, 200],
    ['POST', '/api/storage/upload', '{}', 400],
    ['POST', '/api/storage/folders', '{bad', 400],
    ['PATCH', '/api/settings/bulk', 'null', 400],
    ['POST', '/api/admin/explain', '{"collection":5}', 400],
    ['GET', '/api/users?search=%00', undefined, 400],
    ['PATCH', '/api/me', '{"name":"a\\u0000b"}', 400],
  ];
  it.each(cases)('%s %s with %p answers %d', async (method, path, body, status) => {
    const res = await app.request(path, {
      method,
      headers: { cookie: god, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body }),
    });
    expect(res.status).toBe(status);
  });

  it('a bulk insert names each record that is not an object', async () => {
    const name = `bad_rows_${Date.now()}`;
    const send = (path: string, body: unknown) =>
      app.request(path, {
        method: 'POST',
        headers: { cookie: god, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const made = await send('/api/collections', {
      name,
      fields: [{ name: 'title', type: 'text' }],
    });
    expect(made.status).toBeLessThan(300);
    try {
      const res = await send(`/api/data/${name}/bulk`, { records: [{ title: 'a' }, null, 'x'] });
      expect(res.status).toBe(422);
      const { errors } = (await res.json()) as { errors: Array<{ pointer: string }> };
      expect(errors.map((e) => e.pointer)).toEqual(['/records/1', '/records/2']);
    } finally {
      await dropTestCollection(db, name);
    }
  });
});
