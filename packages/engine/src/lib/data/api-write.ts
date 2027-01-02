import type { Context, Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { ProblemException, problemOnError } from '../problem.js';
import { withSavepoint } from '../savepoint.js';
import type { WriteRequest } from './handlers/single.js';
import type { DataApiReadQuery as ReadQuery } from '@zveltio/sdk/extension';

export type { ReadQuery, WriteRequest };

/**
 * The data API's single-record writes — `POST`, `PATCH`, `DELETE
 * /api/data/:collection[/:id]` — for a caller that is not their route
 * (`ctx.internals`). The handlers themselves, not a second copy of their checks.
 * Loaded on first use, so the barrel keeps them out of its eager graph.
 */
export async function dataApiWrite(
  op: 'create' | 'update' | 'delete',
  c: Context,
  db: Database,
  w: WriteRequest,
): Promise<Response> {
  const h = await import('./handlers/single.js');
  const handler =
    op === 'create' ? h.createRecord : op === 'update' ? h.patchRecord : h.deleteRecord;
  return handler(c, db, w);
}

/**
 * One write for an extension, which may catch the refusal and go on: what a
 * refused write did is undone here, as the tenant middleware undoes a request.
 * PostgreSQL's own refusal (a date that is none, a unique key) aborts the
 * transaction, and a link refused after its row was written is thrown. Any
 * other refusal keeps what it holds: a precondition's row lock, to the end.
 */
export async function undoneIfRefused(
  trx: Database,
  write: () => Promise<Response>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let refused: { status: number; body: Record<string, unknown> } | undefined;
  return withSavepoint(
    trx,
    'ext_data_write',
    async () => {
      const res = await write();
      const answer = { status: res.status, body: (await res.json()) as Record<string, unknown> };
      if (answer.status < 500 && answer.body.sqlstate === undefined) return answer;
      refused = answer;
      throw new Error('refused');
    },
    (err) => {
      if (refused) return refused;
      if (err instanceof ProblemException) {
        const { status, code, problemDetail: detail, errors } = err;
        return { status, body: { code, detail, errors } };
      }
      throw err;
    },
  );
}

type ReadCaller = Pick<WriteRequest, 'user' | 'authType' | 'trx' | 'tenantId'> & {
  /**
   * Read the table, never the shared query cache, and leave nothing in it. For a
   * caller whose transaction also writes: its writes invalidate the cache only
   * once it commits, so until then a cached page misses them, and a page cached
   * from inside would show others rows that may still be rolled back.
   */
  fresh?: boolean;
};
type ReadEnv = { Bindings: { db: Database; who: ReadCaller } };
let readApp: Promise<Hono<ReadEnv>> | undefined;

/** The variables the data handlers read off their context, from `who` alone. */
function bindCaller(c: Context, who: ReadCaller): void {
  c.set('user', who.user);
  c.set('authType', who.authType);
  c.set('tenantTrx', who.trx ?? null);
  // The handlers read the tenant's id alone (`getTenantId`).
  c.set('tenant', (who.tenantId ? { id: who.tenantId } : null) as never);
}

type WriteEnv = { Bindings: { db: Database; op: 'create' | 'update' | 'delete'; w: WriteRequest } };
let writeApp: Promise<Hono<WriteEnv>> | undefined;

/**
 * `dataApiWrite` for work that has no request — an extension job. The handlers
 * get a context of their own, holding only what `w` says, as `dataApiRead` does.
 */
export async function dataApiWriteDetached(
  op: 'create' | 'update' | 'delete',
  db: Database,
  w: WriteRequest,
): Promise<Response> {
  writeApp ??= (async () => {
    const { Hono } = await import('hono');
    const app = new Hono<WriteEnv>();
    app.post('/', (c) => {
      bindCaller(c as unknown as Context, c.env.w);
      return dataApiWrite(c.env.op, c as unknown as Context, c.env.db, c.env.w);
    });
    // A refusal thrown after the row was written is the caller's to undo it by,
    // not an answer here (`undoneIfRefused`).
    app.onError((err, c) => {
      if (err instanceof ProblemException) throw err;
      return problemOnError(err, c);
    });
    return app;
  })().catch((err) => {
    writeApp = undefined;
    throw err;
  });
  const app = await writeApp;
  return app.fetch(new Request('http://data.internal/', { method: 'POST' }), { db, op, w });
}

/**
 * The data API's reads — `GET /api/data/:collection[/:id]` — for a caller that
 * is not their route. The route's handlers and query validation, mounted on an
 * app of their own so the read gets a context of its own: its ETag, cache key
 * and headers are the read's, never written onto the extension's response.
 * That context holds only what `who` says — identity, transaction, tenant —
 * and nothing copied from the extension's own context, whose variables it can set.
 */
export async function dataApiRead(
  db: Database,
  who: ReadCaller,
  collection: string,
  id: string | null,
  query: ReadQuery = {},
): Promise<Response> {
  const elsewhere = (segment: string | null) =>
    segment === '' || segment === '.' || segment === '..';
  if (elsewhere(collection) || elsewhere(id)) {
    // A dot segment would be resolved away by the URL, an empty name is the
    // catalog's path (`dataApiCatalog`) and an empty id no route's at all.
    return Response.json({ error: 'Record not found' }, { status: 404 });
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    qs.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const path = encodeURIComponent(collection) + (id === null ? '' : `/${encodeURIComponent(id)}`);
  return readFetch(db, who, `${path}?${qs}`);
}

/** One GET on the read app, built on first use. */
async function readFetch(db: Database, who: ReadCaller, path: string): Promise<Response> {
  readApp ??= (async () => {
    const [{ Hono }, { zValidator }, { QuerySchema }, list, single, catalog] = await Promise.all([
      import('hono'),
      import('@hono/zod-validator'),
      import('./query-parse.js'),
      import('./handlers/list.js'),
      import('./handlers/single.js'),
      import('./handlers/collections.js'),
    ]);
    const app = new Hono<ReadEnv>();
    app.use('*', async (c, next) => {
      bindCaller(c as unknown as Context, c.env.who);
      c.set('freshRead' as never, (c.env.who.fresh ?? false) as never);
      await next();
    });
    app.get('/', (c) => catalog.listReadableCollections(c as unknown as Context, c.env.db));
    app.get('/:collection', zValidator('query', QuerySchema), (c) =>
      list.listRecords(c as unknown as Context, c.env.db, c.req.valid('query')),
    );
    app.get('/:collection/:id', (c) => single.getRecord(c as unknown as Context, c.env.db));
    return app;
  })().catch((err) => {
    readApp = undefined;
    throw err;
  });
  const app = await readApp;
  return app.fetch(new Request(`http://data.internal/${path}`), { db, who });
}

/**
 * `GET /api/data` — the collections `who` may read, each with the fields they
 * may see — for a caller that is not its route (`host.collections.catalog`).
 * The route's handler on `dataApiRead`'s app, so the gate is the one
 * `GET /api/data` runs, not a copy of it.
 */
export async function dataApiCatalog(db: Database, who: ReadCaller): Promise<Response> {
  return readFetch(db, who, '');
}
