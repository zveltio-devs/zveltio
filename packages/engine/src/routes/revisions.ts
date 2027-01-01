import { type Context, Hono } from 'hono';
import { guardSession } from '../lib/admin-guard.js';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { checkPermission, inRowUnit, isTenantAdmin, writeUnitOf } from '../lib/tenancy/index.js';
import {
  collectionScopeId,
  commentsOnVirtual,
  DDLManager,
  dataApiWrite,
  engineRead,
  readableRevisions,
  recordReadable,
  revertPatch,
  shapeRevisionData,
} from '../lib/data/index.js';
import { reqDb, tenantId } from '../lib/route-db.js';
import { paging } from '../lib/utils.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function revisionsRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  /**
   * A record's comments are read and written by whoever may read the record:
   * collection `read`, then the row through its policies. The list checked only
   * the collection, so a row policy hid the record and not what was said about
   * it; the write checked nothing.
   */
  const commentGate = async (
    c: Context,
    user: { id: string },
    collection: string,
    recordId: string,
  ): Promise<Response | null> => {
    // The record's read gate, with no exception: a tenant admin without read on
    // the collection does not read or write its comments either. Session only
    // (`guardSession` below), so there is no API-key branch.
    if (!(await checkPermission(user.id, collection, 'read'))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const virtual = commentsOnVirtual(await DDLManager.getCollection(db, collection));
    if (virtual) return c.json({ error: virtual }, 400);
    if (!(await recordReadable(db, reqDb(c, db), collection, recordId, user, 'session'))) {
      return c.json({ error: 'Record not found' }, 404);
    }
    return null;
  };

  /**
   * The unit a comment on a readable record lives in: the record's (ADR 0075
   * decision 1). Read as the engine, not through the caller's columns: a rule
   * hiding `tenant_id` would otherwise file the comment in the writer's unit.
   * Another unit's record takes a comment only from a caller who may write it
   * (reading is not writing), `update` granted: a unit the request writes rows
   * of the collection in (`writeUnitOf`: a `write_scope: "subtree"` person's
   * unit below, ADR 0075 d9; the owner unit of a live `read_write` share, ADR
   * 0080 d7 — a `read` share comments nowhere), or, on a `writeReach: "tree"`
   * collection, the record in the caller's tree set — what its UPDATE policy asks.
   */
  const commentUnit = async (
    c: Context,
    user: { id: string },
    collection: string,
    recordId: string,
  ): Promise<Response | string> => {
    const trx = reqDb(c, db);
    const table = DDLManager.getTableName(collection);
    const found = await engineRead(false, trx, collection, () =>
      sql<{ t: string | null }>`
        SELECT tenant_id::text AS t FROM ${sql.table(table)} WHERE id = ${recordId}::uuid`.execute(
        trx,
      ),
    );
    const unit = found.rows[0]?.t;
    if (!unit) return c.json({ error: 'Record not found' }, 404);
    if (unit === tenantId(c)) return unit;
    const def = await DDLManager.getCollection(db, collection);
    const inTree = async () =>
      def?.write_reach === 'tree' &&
      (
        await sql<{ ok: boolean }>`
          SELECT ${unit}::uuid = ANY ((SELECT zveltio_tree_tenants())::uuid[]) AS ok`.execute(trx)
      ).rows[0]?.ok === true;
    const writes =
      (await checkPermission(user.id, collection, 'update')) &&
      (writeUnitOf(tenantId(c), unit, collection) !== null || (await inTree()));
    if (!writes) {
      return c.json(
        {
          error:
            'This record belongs to another unit; a comment there needs write access to the record, not only read',
        },
        403,
      );
    }
    return unit;
  };

  // Auth middleware
  app.use('*', async (c, next) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    c.set('user', session.user);
    await next();
  });

  // The revision routes read through `readableRevisions`: a revision is a copy
  // of the record and answers to its read gate (lib/data/revisions-read.ts).
  // The tenant-admin check below narrows who may browse history; it widens
  // nothing.

  // GET / — List revisions with user join (admin only)
  app.get('/', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    if (!(await isTenantAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const { collection, record_id, user_id, action, limit = '50', page = '1' } = c.req.query();
    const { limit: lim, page: pageNo } = paging(page, limit, 50, 200);
    const { rows, total } = await readableRevisions(db, reqDb(c, db), user, {
      collection,
      record_id,
      user_id,
      action,
      limit: lim,
      offset: (pageNo - 1) * lim,
      total: true,
    });

    return c.json({ revisions: rows, pagination: { total, page: pageNo, limit: lim } });
  });

  // GET /:id — Get single revision
  app.get('/:id', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    if (!(await isTenantAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const { rows } = await readableRevisions(db, reqDb(c, db), user, {
      id: c.req.param('id'),
      limit: 1,
      offset: 0,
    });
    if (!rows[0]) return c.json({ error: 'Revision not found' }, 404);
    return c.json({ revision: rows[0] });
  });

  // POST /:id/revert — Revert record to this revision's state
  app.post('/:id/revert', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    if (!(await isTenantAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const { rows, scopes } = await readableRevisions(db, reqDb(c, db), user, {
      id: c.req.param('id'),
      limit: 1,
      offset: 0,
    });
    const revision = rows[0];
    if (!revision) return c.json({ error: 'Revision not found' }, 404);
    if (revision.action === 'delete') {
      return c.json({ error: 'Cannot revert a delete — record no longer exists' }, 400);
    }
    const scope = scopes.get(revision.collection)!;

    const { patch, skipped } = await revertPatch(reqDb(c, db), scope, revision);

    // A revert is an update, so it is the data API's PATCH: collection
    // `update`, writable columns, row rules, entity access, hooks, and the
    // revision it records. It used to be a raw `dynamicUpdate`, which wrote
    // columns the caller may not write and rows their rules do not reach.
    const res = await dataApiWrite('update', c, db, {
      collection: revision.collection,
      id: revision.record_id,
      body: async () => patch,
      user,
      authType: 'session',
      trx: c.get('tenantTrx') ?? undefined,
      tenantId: tenantId(c),
    });
    if (res.status !== 200) return res;
    const record = await shapeRevisionData(db, scope, revision.collection, await res.json());
    return c.json({ success: true, record, skipped });
  });

  // GET /record/:collection/:id/comments — Get comments for a record
  app.get('/record/:collection/:recordId/comments', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    const { collection, recordId } = c.req.param();

    const denied = await commentGate(c, user, collection, recordId);
    if (denied) return denied;

    // The record's read set decides whose comments are read (ADR 0075 decision
    // 2): the equality only when it is one unit.
    const unit = await collectionScopeId(reqDb(c, db), collection);
    const comments = await sql`
      SELECT
        rc.*,
        u.name AS user_name,
        u.email AS user_email
      FROM zv_record_comments rc
      LEFT JOIN "user" u ON u.id = rc.user_id
      WHERE rc.collection = ${collection} AND rc.record_id = ${recordId}
        ${unit ? sql`AND rc.tenant_id = ${unit}::uuid` : sql``}
      ORDER BY rc.created_at ASC
    `.execute(reqDb(c, db));

    return c.json({ comments: comments.rows });
  });

  // POST /record/:collection/:id/comments — Add comment
  app.post(
    '/record/:collection/:recordId/comments',
    zValidator('json', z.object({ comment: z.string().min(1).max(2000) })),
    async (c) => {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user') as any;
      const { collection, recordId } = c.req.param();
      const { comment } = c.req.valid('json');

      const denied = await commentGate(c, user, collection, recordId);
      if (denied) return denied;
      const unit = await commentUnit(c, user, collection, recordId);
      if (unit instanceof Response) return unit;

      // In the row's unit, whichever unit says it (ADR 0075 decision 1): the
      // unit window when that is not the request's, as the policy's WITH CHECK
      // is the own node.
      const here = tenantId(c);
      const trx = reqDb(c, db);
      // Try to insert — table may not exist in all deployments, non-fatal
      try {
        const row = await inRowUnit(trx, here, unit, () =>
          sql`
            INSERT INTO zv_record_comments (collection, record_id, comment, user_id, tenant_id)
            VALUES (${collection}, ${recordId}, ${comment}, ${user.id}, ${unit}::uuid)
            RETURNING *
          `.execute(trx),
        );

        return c.json({ comment: row.rows[0] }, 201);
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } catch (err: any) {
        if (err.message?.includes('does not exist')) {
          return c.json({ error: 'Comments feature not yet migrated. Run migrations.' }, 503);
        }
        throw err;
      }
    },
  );

  // DELETE /record/comments/:commentId — Delete comment
  app.delete('/record/comments/:commentId', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    const commentId = c.req.param('commentId');

    // The same gate as reading and writing: a comment on a record the caller
    // cannot read is not theirs to delete, tenant admin or not. Found by its
    // key under the policy, which reads what the record's read set reads.
    const target = await sql<{
      collection: string;
      record_id: string;
      tenant_id: string;
      user_id: string | null;
    }>`
      SELECT collection, record_id, tenant_id::text AS tenant_id, user_id FROM zv_record_comments
       WHERE id = ${commentId}`.execute(reqDb(c, db));
    const row = target.rows[0];
    if (!row) return c.json({ success: true });
    const denied = await commentGate(c, user, row.collection, row.record_id);
    if (denied) return denied;
    // Its author deletes it wherever it lives; a tenant admin, any comment of
    // the own unit. Every other DELETE matched nothing, and answering success
    // for it hid the refusal.
    const here = tenantId(c);
    const own = row.user_id === user.id;
    if (!own && row.tenant_id !== here) {
      return c.json(
        { error: 'This comment belongs to another unit; it can be deleted only there' },
        403,
      );
    }
    if (!own && !(await isTenantAdmin(user.id))) {
      return c.json({ error: 'Only its author or a tenant administrator deletes a comment' }, 403);
    }
    // An own comment on another unit's row lives in that unit: its window.
    const trx = reqDb(c, db);
    await inRowUnit(trx, here, row.tenant_id, () =>
      sql`DELETE FROM zv_record_comments WHERE id = ${commentId} AND tenant_id = ${row.tenant_id}::uuid`.execute(
        trx,
      ),
    );

    return c.json({ success: true });
  });

  return app;
}
