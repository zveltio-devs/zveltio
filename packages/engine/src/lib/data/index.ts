// Data subsystem — schema/DDL management and the query/write pipeline. This
// barrel covers the DDL + query + field modules grouped by H-08; the H-05
// pipeline modules (types, shape, query-parse, write-pipeline, auth, handlers/)
// live alongside and are folded in as the boundary check lands. Public API;
// outside (non-test) code imports from `lib/data`, never the deep files.
export * from './query-cache.js';
export * from './query-utils.js';
export * from './query-alter.js';
export * from './ddl-manager.js';
export * from './column-guard.js';
export * from './sealed-columns.js';
export * from './import-logs-contract.js';
export * from './unique-key-reconcile.js';
export * from './ddl-queue.js';
export * from './field-crypto.js';
export * from './field-type-conversions.js';
export * from './field-type-registry.js';
export {
  COMPUTED_RESULTS,
  computedRefusal,
  computedResult,
  followRename,
} from './computed.js';

// Named re-exports rather than `export *`, because the pipeline modules are
// still being folded in one at a time and a blanket re-export of two files that
// both define request/DB helpers is how a name collision arrives silently.
// These three are what routes outside the subsystem need:
//   - `processInput` so import and sync go through the same field pipeline as
//     the API write path (they used to insert straight to the table, so no
//     field type's deserialize ran and `encrypted: true` was ignored);
//   - `validateApiKey` so every route that accepts `X-API-Key` runs the same
//     checks, including the tenant comparison edge functions had left out.
export {
  commentsOnVirtual,
  newRecordId,
  processInput,
  syncOnVirtual,
  unitNotWritable,
} from './write-pipeline.js';
// Sealed tokens (ADR 0021): the sync pull's cursor uses the list cursor's seal.
export { openToken, sealToken } from './query-parse.js';
// Fields and collections only their extension's actions write: every write path asks.
export * from './written-by.js';
//   - `selectReadable` so a background reader (a flow's export) reads a
//     collection through its masking view, as REST does.
export { engineRead, selectReadable } from './write-pipeline.js';
//   - `afterWrite` so sync push produces the same revisions, webhooks and
//     realtime events a bulk write does, instead of landing rows silently.
export { afterWrite, writeTransaction } from './write-pipeline.js';
// Why a write was refused, for the routes that have to explain it. `/api/sync`
// used to hand back the raw Postgres string; both paths now say the same thing.
export { describeWriteRefusal, isRlsRefusal, readOnlyBody } from './write-pipeline.js';
//   - `normalizeFields` so the extension write proxy can tell a collection's
//     declared fields from the system columns an extension passes alongside
//     them (`id`, `created_by`); `processInput` returns only the former.
export { NUMERIC_FIELD_TYPES } from '../numeric-fields.js';
export { normalizeFields, withheldColumns } from './shape.js';
//   - `serializeRecord` so the sync PULL path shapes rows the way every other
//     read does — it was shipping `enc:v1:…` to offline clients that have no
//     key to read it with.
export { serializeRecord } from './shape.js';
export { attachLinks } from './m2m-read.js';
export { isSortable, rowFilter } from './row-filter.js';
export { engineLinks, splitLinks, writeLinks } from './m2m-write.js';
//   - `readScope` so every read path outside the data handlers (sync pull,
//     `?expand=`, the realtime doors) asks the one read gate instead of picking
//     a subset of row policies, alters, entity access and column permissions.
export {
  collectionReadTenants,
  collectionScopeId,
  inOrder,
  principalRecord,
  readScope,
  realtimeScope,
  recordReadable,
  type ReadScope,
  type RealtimeScope,
} from './read-scope.js';
//   - `readableRevisions` so both revision lists (`/api/revisions`,
//     `/api/admin/revisions`) ask the record's read gate the same way.
export {
  readableRevisions,
  revertPatch,
  revisionRowOf,
  shapeRevisionData,
} from './revisions-read.js';
//   - `dataApiWrite` so an extension's writes (`ctx.internals.createRecord` …)
//     take the data API's own handlers instead of Kysely through `ctx.db`.
export {
  dataApiCatalog,
  dataApiRead,
  dataApiWrite,
  dataApiWriteDetached,
  undoneIfRefused,
  type ReadQuery,
  type WriteRequest,
} from './api-write.js';
export { validateApiKey, warnRlsBypassKeys } from './auth.js';
//   - `findApiKey`/`requestApiKey` so `sessionPrefetch` resolves the key once,
//     before the rate limiters, and `authenticate` reuses that row.
export { apiKeyUsable, findApiKey, requestApiKey } from './auth.js';
//   - `checkAccess` so the zones render path asks the same question the data
//     API asks. It used to scope collection reads by `tenant_id` alone, which
//     re-implemented the authorisation model as a single predicate: a view on
//     a page published its collection to everyone who could open the page.
export { checkAccess } from './auth.js';
export { ownedFileFields } from './owned-files.js';
//   - `apiKeyMayWatchSchema` so the collections read and the `$schema` socket
//     channel admit the same keys; `apiKeyHoldsScope` for every other `$` surface.
export {
  apiKeyHoldsScope,
  apiKeyMayWatchSchema,
  actionKeyActions,
  extScope,
  apiKeyRowId,
  EDGE_SCOPE,
  isApiKeyPrincipal,
  memberKeyScopeRefusal,
  RPC_SCOPE,
  SCHEMA_SCOPE,
  STORAGE_SCOPE,
} from './auth.js';
//   - `authenticate` so the WebSocket upgrade resolves a session or an API key
//     with the same checks as the data API — it accepted cookies only.
export { authenticate } from './auth.js';
//   - `stillAuthenticated` so an open socket or stream is re-asked, not trusted;
//     `realtimeIdentity` so both realtime doors keep the same principal from it.
export {
  realtimeIdentity,
  stillAuthenticated,
  type ApiKeyGrants,
  type RealtimePrincipal,
  type RealtimeUser,
} from './auth.js';
export type { CollectionDef, RequestUser } from './types.js';
//   - `rowAuthorId` so routes outside the data handlers record authorship the
//     way they do: an API key's writes are attributed to the person who issued it.
export { rowAuthorId } from './auth.js';
export { definitionRefusal } from './definition-check.js';
export * from './field-changes.js';
export * from './field-permits.js';
export * from './relations.js';
export { linkTargets, missingTargetProblem, ownIds, withoutHeld } from './link-targets.js';
export { releaseOwnedFiles, releaseRowFiles } from './owned-files.js';
export { DEFAULT_DIMENSIONS, vectorDimensions, vectorRefusal } from './vector-near.js';

export { requireCollections } from './known-collections.js';
export {
  joinPresence,
  leavePresence,
  type PresenceClient,
  type PresentUser,
  presenceChannel,
  presenceRecordChanged,
  receivePresence,
  resyncPresence,
  revalidatePresence,
} from './presence.js';
