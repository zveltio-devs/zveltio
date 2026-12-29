/**
 * GET /:collection/:id/files/:field — the stored file a record owns, for whoever
 * may read the record (ADR 0106).
 *
 * The address stays the same while the file behind it changes, and stops
 * answering when the record is no longer readable: a published document needs
 * no file with an address of its own that outlives it.
 *
 * Only a field an administrator opened (the `open_file` permit), and for an API key only
 * with `$storage` `read`, which every other way to a file's bytes asks of it.
 *
 * Such a field is declared `ownsFile` (ADR 0061): its writer had to be able to
 * delete the file, so naming a stranger's file id in a record opens nothing. And
 * only a file shared with the tenant, or the caller's own (`readableFile`): a
 * private file stays its uploader's, whatever record holds it.
 */

import type { Context } from 'hono';
import type { Database } from '../../../db/index.js';
import { getStorage } from '../../storage/index.js';
import { fileActorOf, readableFile, servedAs } from '../../stored-files.js';
import { DEFAULT_TENANT_ID } from '../../route-db.js';
import { dataApiRead } from '../api-write.js';
import { apiKeyHoldsScope, isApiKeyPrincipal, STORAGE_SCOPE } from '../auth.js';
import { DDLManager } from '../ddl-manager.js';
import { hasFieldPermit } from '../field-permits.js';
import { fileIdsOf, ownedFileFields } from '../owned-files.js';
import { getDb, getTenantId } from '../write-pipeline.js';

/** Long enough for a slow download to start and a viewer to ask for its parts. */
const LINK_SECONDS = 900;

export async function recordFile(c: Context, db: Database): Promise<Response> {
  const collection = c.req.param('collection')!;
  const field = c.req.param('field')!;
  const user = c.get('user');
  const tenantId = getTenantId(c);
  const notFound = () => c.json({ error: 'File not found' }, 404);
  // Neither the answer nor its redirect may be kept: the next one may differ.
  c.header('Cache-Control', 'private, no-store');

  if (isApiKeyPrincipal(user) && !apiKeyHoldsScope(user.scopes, STORAGE_SCOPE, 'read')) {
    return c.json({ error: `API key lacks the ${STORAGE_SCOPE} scope for read` }, 403);
  }

  // The record's own read, with every row, column and extension rule on it. From
  // the table: a cached copy could name the file the record held before.
  const read = await dataApiRead(
    db,
    {
      user,
      authType: c.get('authType'),
      trx: c.get('tenantTrx') ?? undefined,
      tenantId,
      fresh: true,
    },
    collection,
    c.req.param('id')!,
  );
  if (!read.ok) return read;
  if (!ownedFileFields(await DDLManager.getCollection(db, collection)).includes(field)) {
    return notFound();
  }
  // Read every time: closing the field answers the next request.
  if (!(await hasFieldPermit(getDb(c, db), collection, field, 'open_file'))) return notFound();
  const held = fileIdsOf(((await read.json()) as Record<string, unknown>)[field]) ?? [];
  const wanted = c.req.query('file')?.toLowerCase();
  const id = wanted === undefined ? held[0] : held.find((h) => h === wanted);
  if (!id) return notFound();

  const file = await readableFile(
    getDb(c, db),
    await fileActorOf(user, tenantId ?? DEFAULT_TENANT_ID),
    id,
  );
  if (!file) return notFound();
  const storage = getStorage();
  if (!storage.isConfigured()) return c.json({ error: 'Storage not configured' }, 503);
  return c.redirect(
    await storage.signedUrl(
      file.storage_path,
      LINK_SECONDS,
      servedAs(file.original_name, file.mimetype),
    ),
    302,
  );
}
