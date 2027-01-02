/** One id for a request (lib/request-id.ts): in its answer, its error, its log line and the functions it ran. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { drainRunnerPool } from '../../lib/edge-functions/subprocess-runner.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('one id for a request', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  const fn = `reqid-${Date.now().toString(36)}`;
  const TRACE = crypto.randomUUID().replaceAll('-', '');

  const ask = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: { cookie, 'content-type': 'application/json', ...(init.headers as object) },
    });
  /** The log is written in batches, after the answer. */
  const logged = async (id: string) => {
    for (let i = 0; i < 40; i++) {
      const res = await ask(`/api/admin/logs?request_id=${id}`);
      const { logs } = (await res.json()) as { logs: { path: string; request_id: string }[] };
      if (logs.length > 0) return logs;
      await Bun.sleep(100);
    }
    return [];
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const made = await ask('/api/edge-functions', {
      method: 'POST',
      body: JSON.stringify({
        name: fn,
        code: 'async function handler(r) { return { status: 200, body: { id: r.headers["x-request-id"] } }; }',
      }),
    });
    expect(made.status).toBe(201);
  });
  afterAll(async () => {
    if (db) await sql`DELETE FROM zv_edge_functions WHERE name = ${fn}`.execute(db);
    await drainRunnerPool();
  });

  it('is minted, and is the id of the error and of its log line', async () => {
    const res = await ask('/api/data/no_such_collection_here');
    const id = res.headers.get('x-request-id')!;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(((await res.json()) as { traceId: string }).traceId).toBe(id);
    expect(await logged(id)).toMatchObject([
      { path: '/api/data/no_such_collection_here', request_id: id },
    ]);
  });

  it("is the caller's trace, reaches the function, and finds its run", async () => {
    const res = await ask(`/api/fn/${fn}`, {
      method: 'POST',
      body: '{}',
      headers: { traceparent: `00-${TRACE}-00f067aa0ba902b7-01`, 'x-request-id': 'forged' },
    });
    expect(res.headers.get('x-request-id')).toBe(TRACE);
    expect(await res.json()).toEqual({ id: TRACE });
    expect(await logged(TRACE)).toMatchObject([{ path: `/api/fn/${fn}` }]);
    const runs = await ask(`/api/admin/logs/function-runs?request_id=${TRACE}`);
    expect(await runs.json()).toMatchObject({ function_runs: [{ function: fn, status: 200 }] });
    expect((await ask('/api/admin/logs/function-runs')).status).toBe(400);
  });

  it('ignores a trace that is not one', async () => {
    const res = await ask('/api/me', {
      headers: { traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01` },
    });
    expect(res.headers.get('x-request-id')).not.toBe('0'.repeat(32));
  });
});
