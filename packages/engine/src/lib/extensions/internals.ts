/**
 * The extension execution context + `ctx.internals` helper bag.
 *
 * Extracted from `extension-loader.ts` (H-04 split). `ExtensionContext` is the
 * engine-internal context handed to every extension's `register()`, extending
 * the SDK's public shape with concrete engine types. `ExtensionInternals` is the
 * lazy helper bag on `ctx.internals`, and `buildExtensionInternals()` constructs
 * it from statically-imported engine helpers (all already linked into the
 * binary, so this is just struct construction). The loader re-exports all three
 * so existing import sites keep working.
 */

import type { Context } from 'hono';
import { problem } from '../problem.js';
import type { DataApiAnswer, ExtensionConfig, RlsFilter, ServiceRegistry } from './host-types.js';
import type { Database } from '../../db/index.js';
import { getDb } from '../../db/index.js';
import type { RouteHost, UpdateExpect } from '@zveltio/sdk/extension';
import { dynamicInsert } from '../../db/dynamic.js';
import type { EventBus } from '../runtime/index.js';
import type { FieldTypeRegistry } from '../data/index.js';
import { DDLManager } from '../data/index.js';
import type { QueryAlterScope } from '../data/index.js';
import type { EntityAccessScope } from '../tenancy/index.js';
import {
  applyRlsFilters,
  getColumnAccess,
  getRlsFilters,
  getSingleTenantId,
  getUserNames,
  isTenantAdmin,
  ANONYMOUS_SUBJECT,
  getCurrentTenantTrx,
  asIdentityOn,
  beforeRequestTransactionEnds,
  publicRlsIdentity,
  requireInstanceAdmin,
  resolveUserRole,
} from '../tenancy/index.js';
import {
  checkValidationExpression,
  evaluateExpressionRule,
  evaluateTransitionRule,
  invalidateRulesCache,
} from '../validation-engine.js';
// The engine's own edge-function entry point — the same one `/api/fn/:name`
// calls, so an extension that runs a function gets the runner the product
// documents: a subprocess, with a memory ceiling, a minimal environment, and
// the SSRF guard.
//
// This used to be `runFunction` from `edge-functions/sandbox.js`, exported
// under this name. Two different functions called runEdgeFunction, with
// incompatible signatures: one takes an `EdgeRequest` and answers
// `{ ok, response }`, the other takes a `Request` and answers
// `{ status, body }`. The one consumer was repaired against the wrong one, and
// the probe and the test that checked the repair both reached for the wrong one
// as well — so the extension shipped throwing `request.headers.forEach is not a
// function` on every invocation. A shared name is not a contract.
import { runEdgeFunction } from '../edge-function-runner.js';
import { applyColumnAccess } from '../tenancy/index.js';
import {
  checkAccess,
  dataApiCatalog,
  dataApiRead,
  dataApiWrite,
  normalizeFields,
  readScope,
  undoneIfRefused,
} from '../data/index.js';
import type { ReadQuery } from '../data/index.js';
import {
  fenceAdminGrant,
  gatePrincipal,
  type PublicRouteRequest,
  publicRouteRequest,
  servedContext,
} from '../../middleware/extension-auth-gate.js';
import { anonymousReadRateLimit } from '../../middleware/rate-limit.js';
import { isSingleTenantInstance } from '../identity.js';
import { createRequestScopedDb } from '../tenancy/index.js';
import type { ReadScope } from '../data/index.js';
import { buildCondition } from '../../db/dynamic.js';
import { extensionRegistry } from './extension-registry.js';
import { generatePDFAsync } from '../pdf-queue.js';
import { enqueueDDLJob } from '../data/index.js';
import { assertPublicUrl, safeFetch, validatePublicUrl } from '../edge-functions/safe-fetch.js';
import { assertNonMetadataUrl } from '../security/index.js';
import { encryptFieldUnbound, maybeDecrypt, maybeEncrypt, newRecordId } from '../data/index.js';
import type { Keyring } from '../security/index.js';
import {
  csvCell,
  assertKeyring,
  decryptWithKeyring,
  encryptWithKeyring,
  isKeyringValue,
  recordsToCsv,
} from '../security/index.js';
import { sendNotification } from '../notifications.js';
import { exportUserData } from '../users.js';
import { enqueueFromPublicRoute } from './jobs.js';
import { bindsCaller } from './capabilities.js';
import { runFieldPipeline } from './extension-context.js';
import { auditForExtension, type ExtensionAuditEvent } from './tenant-facts.js';
import type { UserDataExport } from '../users.js';

/**
 * Internal extension context — extends the public ExtensionContext from the SDK
 * with concrete engine types (Database, FieldTypeRegistry, EventBus, DDLManager).
 * Extensions receive this at runtime but only see the public interface.
 */
export interface ExtensionContext {
  /** Retired (ADR 0062 d4): a handle that throws on first use. An extension
   * reaches data through `host.collections`. */
  db: Database;
  /** Host-resolved configuration (`ctx.config`) — what an extension may read
   * instead of `process.env`. Built per extension: `vars` is its own slice of
   * the environment. */
  config?: ExtensionConfig;
  /** Retired (ADR 0062 d4): throws on first use, with or without `db:admin`. */
  adminDb?: Database;
  /** Retired (ADR 0062 d4): throws on first use. */
  reqDb?: (c: Context) => Database;
  /** A route's `host` for request `c` (ADR 0025) — see `routeHost`. */
  host?: (c: unknown) => RouteHost;
  // Better-Auth instance. Its type is a deep generic over the configured
  // plugins/adapters; naming it here would couple the loader to the exact
  // better-auth build. Kept `any` as a documented survivor (H-04).
  // biome-ignore lint/suspicious/noExplicitAny: better-auth instance is a deep generic; documented survivor (H-04)
  auth: any;
  fieldTypeRegistry: FieldTypeRegistry;
  events: EventBus;
  checkPermission: (userId: string, resource: string, action: string) => Promise<boolean>;
  /**
   * Everything needed to refuse helpfully: whether the resource is
   * confidential, and who in this tenant can grant it. See lib/tenancy/denial.
   */
  describeDenial?: (
    resource: string,
    action: string,
  ) => Promise<{
    resource: string;
    action: string;
    confidential: boolean;
    canGrant: Array<{ name: string }>;
  }>;
  getUserRoles: (userId: string) => Promise<string[]>;
  DDLManager: typeof DDLManager;
  /** Inter-extension service registry — see service-registry.ts */
  services: ServiceRegistry;
  /** Query-alter registry — see query-alter.ts. Extensions add global WHERE
   * filters here (tenant isolation, soft-delete masks, redaction). */
  queryAlter: QueryAlterScope;
  /** Entity-access registry — see entity-access.ts. Per-record allow/deny
   * callbacks; first deny wins across all extensions. */
  entityAccess: EntityAccessScope;
  /** Register a subsystem health check surfaced at `/api/health/deep` and
   * `/api/health/<name>` (H-1.4). Namespaced `ext:<extName>:<name>`; cleared on
   * reload. Mark `critical` only if this failing should fail readiness. */
  onHealthCheck: (
    name: string,
    run: () =>
      | Promise<{ ok: boolean; error?: string; detail?: Record<string, unknown> }>
      | { ok: boolean; error?: string; detail?: Record<string, unknown> },
    opts?: { critical?: boolean },
  ) => void;
  /** Escape hatch for routes on the engine's global app (outside /ext/<name>).
   * See SDK `registerPublicRoute` JSDoc for usage and trade-offs. */
  registerPublicRoute: (spec: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD' | 'ALL';
    path: string;
    handler: (c: Context) => Response | Promise<Response>;
  }) => void;
  internals: ExtensionInternals;
}

/**
 * Engine-internal helpers exposed to official extensions via ctx.internals.*.
 * Lazy-loaded at first access to avoid forcing every extension into pulling
 * heavy modules (PDF rendering, edge sandbox, etc.) when they don't need them.
 */
export interface ExtensionInternals {
  // Fields typed as `typeof <helper>` mirror the engine helper's real signature
  // (single source of truth) — no `any`, no cast in buildExtensionInternals().
  /**
   * The row goes through the field pipeline first — type validation,
   * deserialization, field encryption, validation rules (a `transition` rule
   * judged against no previous value) — as a data API insert does. A row the
   * pipeline refuses throws and nothing is written.
   */
  dynamicInsert: typeof dynamicInsert;
  /**
   * The three an extension needs to render a collection the way the engine's own
   * data routes do: the access check, the column mask, and the filter compiler.
   *
   * Exposed when the zones/views feature moved out of the engine. It renders
   * arbitrary collections for a portal audience, so it has to apply exactly the
   * rules `/api/data` applies — reimplementing them in the extension would be a
   * second, quietly diverging copy of the authorisation path, which is the shape
   * that produced four separate defects in this codebase already.
   */
  checkAccess: typeof checkAccess;
  applyColumnAccess: typeof applyColumnAccess;
  buildCondition: typeof buildCondition;
  invalidateRulesCache: (collection: string) => void;
  /**
   * Evaluate and vet user-authored validation expressions.
   *
   * Handed to extensions because the validation extension had grown its own
   * evaluator built on `new Function('value', 'return ' + expression)`. That
   * reads as sandboxed and is not — a Function body closes over the global
   * scope, so a stored rule could reach `process` and `Bun`. The engine has
   * had a safe evaluator for the same rule type the whole time; what was
   * missing was a way for an extension to reach it.
   */
  evaluateExpressionRule: typeof evaluateExpressionRule;
  /** The same, for a `transition` rule: `previous` is the stored value, `null` on create. */
  evaluateTransitionRule: typeof evaluateTransitionRule;
  checkValidationExpression: typeof checkValidationExpression;
  /**
   * The instance's own read policies, so an extension can honour them.
   *
   * The tenant boundary is all a bare handle gave. The two rules an
   * operator writes INSIDE a tenant — the RLS rules at `/api/rls` that hide
   * rows from a user, and the column permissions that hide a field from a role
   * — lived here and only the engine could read them. So an extension serving
   * the same data as a core route enforced strictly less, and nothing said so.
   *
   * `data/export` is the worked example: `/api/export` gained both guards on
   * 2026-07-31, the extension kept `selectAll()` inside a tenant transaction,
   * and the Studio calls the extension. Not overlooked — unavailable.
   *
   * Ungated in `INTERNALS_CAPABILITY` on purpose: every other guarded member
   * grants authority, these only remove rows and columns from a result. An
   * extension that cannot call them does not become safer.
   */
  /**
   * Apply field encryption to a value the operator marked `encrypted: true`.
   *
   * Deliberately NOT `encryptSecret`, which is gated behind `secrets` — and that
   * gate also hands over `decryptSecret`. An extension that writes rows into a
   * collection needs to honour the marking on a column; giving it the power to
   * read every stored secret in order to do so is the wrong trade, and it is the
   * reason `data/import` stored plaintext instead: the capable helper cost too
   * much, so nothing was called at all.
   *
   * Encrypt-only, so it grants nothing: what it can do is remove the extension's
   * ability to persist a marked column in the clear. Fail-closed and the
   * `ZVELTIO_ALLOW_PLAINTEXT_ENCRYPTED_FIELDS` escape hatch come with it,
   * because this is the engine's own helper rather than a second implementation
   * that would drift from it.
   */
  maybeEncrypt: (value: unknown, isEncrypted: boolean) => Promise<unknown>;
  /**
   * The other half of `maybeEncrypt`, without which an extension can write a
   * secret it cannot read back — so it stores plaintext instead.
   *
   * Passes through anything not carrying the `enc:v1:` prefix, which is what
   * makes adopting encryption on an existing column safe: rows written before
   * still verify, and rows written after are encrypted at rest.
   */
  maybeDecrypt: (value: unknown, isEncrypted: boolean) => Promise<unknown>;
  getRlsFilters: (
    collection: string,
    user: { id: string; email?: string; role?: string; rlsBypass?: boolean },
    authType: 'session' | 'api_key',
  ) => Promise<RlsFilter[]>;
  applyRlsFilters: <Q>(query: Q, filters: RlsFilter[]) => Q;
  /** No db parameter: the host resolves the handle — see the SDK declaration. */
  getColumnAccess: (
    collection: string,
    role: string,
  ) => Promise<{ hidden: Set<string>; readOnly: Set<string> }>;
  resolveUserRole: typeof resolveUserRole;
  /**
   * The engine's read gate — row policies, extension query alters, entity access
   * and column permissions — as one object, the same one every engine read path
   * uses. The four members above are three of those; an extension composing them
   * skipped the alters and the entity checks, which it had no way to reach.
   * Ungated, like them: it only removes rows and columns.
   */
  readScope: (
    collection: string,
    user: { id: string; email?: string; role?: string; rlsBypass?: boolean },
    authType: 'session' | 'api_key',
  ) => Promise<ReadScope>;
  /**
   * The data API's own single-record writes — `POST`, `PATCH` and `DELETE
   * /api/data/:collection[/:id]` — answering with that route's status and body.
   * Access check, column permissions, row policies, extension alters, entity
   * access, hooks and `afterWrite` (revision, webhooks, flows, realtime) are the
   * handler's, not a copy.
   *
   * They act as whoever the `/ext/*` gate admitted for `c` — session or API key,
   * with that key's scopes and authorship. There is no identity parameter: the
   * identity is the gate's, recorded before the extension ran. A context that is
   * not the running request's (a job, a listener, a forged object, one kept from
   * an earlier request) is refused; there is no default caller. Gated
   * `data:write`, unlike `readScope`, because a write is authority.
   */
  createRecord: (
    c: unknown,
    collection: string,
    data: Record<string, unknown>,
  ) => Promise<DataApiAnswer>;
  updateRecord: (
    c: unknown,
    collection: string,
    id: string,
    data: Record<string, unknown>,
    options?: { expect?: UpdateExpect },
  ) => Promise<DataApiAnswer>;
  deleteRecord: (c: unknown, collection: string, id: string) => Promise<DataApiAnswer>;
  /**
   * `GET /api/data/:collection/:id` and `GET /api/data/:collection`, as the same
   * caller as the writes above and with the route's own checks: permission, RLS,
   * column rules, query alters. Ungated, like `readScope`: it reads only what the
   * caller could read through the API itself.
   *
   * In one of the calling extension's `publicRoutes`, where the gate admitted no
   * caller, the caller is the anonymous visitor: the tenant's `public` role, as
   * `GET /api/data` serves it (ADR 0017), whatever session the request carries
   * (ADR 0020). It holds nothing until an operator grants it; the writes above
   * still refuse a public route.
   */
  readRecord: (c: unknown, collection: string, id: string) => Promise<DataApiAnswer>;
  listRecords: (c: unknown, collection: string, query?: ReadQuery) => Promise<DataApiAnswer>;
  /**
   * The tenant to add as an explicit `tenant_id =` beside the policy, or `null`
   * when one must not be added.
   *
   * The RLS policy reads `tenant_id = ANY (…)` over an array the planner does
   * not see until execution, so it cannot drive an ordered index scan. A read
   * that filters and orders therefore walks the `created_at` index and discards
   * whatever the policy excludes. Measured on 300 000 rows with the policy
   * applied: 46 ms, and every row in the table discarded to return 25 — at ten
   * tenants and at a hundred alike.
   *
   * Adding the equality removes that. It is PERFORMANCE ONLY: the policy still
   * decides what may be seen, and an equality can only narrow the set the policy
   * already allows, never widen it.
   *
   * Returns `null` whenever the request's reach is wider than one tenant — a
   * subtree or org assignment — because narrowing there would hide rows the
   * caller is entitled to. So the safe shape is simply:
   *
   *     const t = ctx.internals.getSingleTenantId();
   *     if (t) q = q.where('tenant_id', '=', t);
   *
   * Except on a collection whose `readReach` is `tree` (ADR 0074): its policy
   * reads every unit of the request's tree, so the equality would hide the
   * other units' rows. An extension's own collections are always `member`
   * (the engine refuses a reach on them); before adding the equality to a
   * query over another collection, read its `zvd_collections.read_reach`.
   * Nor on a collection the request's unit holds a live share of (ADR 0080):
   * its policy reads the owner units too. The engine's own read paths ask
   * `collectionScopeId`, which answers both; `host.collections` is that path.
   *
   * There is no correct way to apply this automatically to an extension's own
   * queries: a Kysely instance is not a rewriter, and it cannot know
   * which column of an arbitrary query carries the tenant.
   */
  getSingleTenantId: typeof getSingleTenantId;
  /**
   * Display names for a set of user ids, as `{ [id]: name }`. Ids with no row,
   * or with a null name, are absent — render the id instead.
   *
   * Extensions cannot read the Better-Auth `user` table (they have no
   * SQL, ADR 0062 d4), and rendering "who asked for this" is a real need:
   * `workflow/approvals` had been joining that table directly through a gap in
   * the guard. This hands over names and nothing else, so no extension needs a
   * grant on a table holding emails and roles in order to print a name.
   */
  getUserNames: typeof getUserNames;
  /** Append to `zv_audit_log`; the row records the calling extension in `metadata.extension`. */
  audit: (event: ExtensionAuditEvent) => Promise<void>;
  /**
   * Queue one of this extension's jobs from a request to one of its
   * `publicRoutes`, in that request's transaction — see `jobs.ts` and ADR 0018.
   * The job names the route in `fromPublicRoutes`. Gated `data:system`; audited.
   */
  enqueue: (c: unknown, job: string, input: unknown) => Promise<string>;
  isTenantAdmin: typeof isTenantAdmin;
  /**
   * Instance-level admin, as distinct from admin-within-a-tenant.
   *
   * `checkPermission(uid, 'admin', '*')` is TRUE for a delegated tenant owner
   * inside their own domain, because the `tenant_owner` policy is `('*','*','*')`
   * there. That is the right answer for tenant-scoped screens and the wrong one
   * for anything touching the instance: raw SQL, schema, role grants.
   *
   * Exposed because an extension that cannot reach this helper writes the
   * `checkPermission` version instead — the removed developer/database did, on
   * a raw-SQL route, which is how a tenant admin got an instance-wide query console.
   */
  requireInstanceAdmin: typeof requireInstanceAdmin;
  runEdgeFunction: typeof runEdgeFunction;
  extensionRegistry: typeof extensionRegistry;
  generatePDFAsync: (html: string, options?: Record<string, unknown>) => Promise<unknown>;
  enqueueDDLJob: typeof enqueueDDLJob;
  /**
   * Synchronous literal-host SSRF check. Throws on a blocked URL, returns
   * nothing. Declared `Promise<URL>` here for a long time, which was simply
   * wrong — the function is sync and returns void. It matters: an author who
   * believed the signature and wrote `await ctx.validatePublicUrl(u)` in an
   * async guard would still be validating, but one who branched on the
   * resolved value got `undefined`. Callers in a sync context (e.g. a zod
   * superRefine) depend on it staying synchronous.
   */
  validatePublicUrl: (url: string) => void;
  /**
   * DNS-aware SSRF check — everything validatePublicUrl does, plus rejecting
   * hostnames that RESOLVE into private space. Prefer this whenever the call
   * site can await; it is the only variant that stops an attacker-controlled
   * name pointing at cloud metadata. MUST be awaited.
   */
  /**
   * Resolves to the address the caller should connect to, or null when there is
   * nothing to pin (an IP literal, or a name that did not resolve). An
   * extension that ignores the value gets exactly the old behaviour; one that
   * uses it closes the rebinding race, as `safeFetch` does.
   */
  assertPublicUrl: (url: string) => Promise<string | null>;
  /**
   * `fetch`, with the SSRF guard applied where it actually has to be.
   *
   * Validating a URL before calling `fetch` is not enough on its own: fetch
   * follows redirects, so a public host answering 302 to 169.254.169.254 walks
   * straight past a check performed on the original URL. This intercepts each
   * redirect and re-validates the target, under a hop limit.
   *
   * Exposed because api-connector had grown its own `safeFetch` around a
   * literal-hostname blocklist — the same guard this engine had already
   * replaced with a DNS-aware one. An extension that cannot reach the good
   * implementation writes the bad one.
   */
  safeFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * SSRF guard for an admin-configured endpoint that is ALLOWED to be
   * self-hosted (local Ollama, internal Meilisearch, on-prem object storage).
   * Permits private ranges but rejects cloud-metadata hosts. Use this — NOT
   * validatePublicUrl/assertPublicUrl — for provider "base URL" settings, or
   * you will break every localhost deployment. Synchronous; throws when blocked.
   */
  assertNonMetadataUrl: (url: string, label?: string) => void;
  // NOT `typeof sendNotification`: the SDK's public ExtensionContext declares a
  // looser `input` (message optional) than the engine helper (message required),
  // so this slot must stay at least as loose as the SDK's. `unknown` params keep
  // it loose without `any`; the real (stricter) fn is cast in buildExtensionInternals.
  sendNotification: (db: unknown, input: unknown) => Promise<unknown>;
  /**
   * Encrypt with a host-held key. `keyring` selects WHICH key: 'field' (the
   * default, FIELD_ENCRYPTION_KEY) or 'mail' (MAIL_ENCRYPTION_KEY), so an
   * extension never has to hold key material to get blast-radius separation.
   */
  encryptSecret: (plaintext: string, opts?: { keyring?: Keyring }) => Promise<string>;
  /** Decrypt a value produced by `encryptSecret`, or by the per-extension
   * crypto that predated it — the envelope selects the key. */
  decryptSecret: (value: string, opts?: { keyring?: Keyring }) => Promise<string>;
  /**
   * Quoted, formula-safe CSV cell. Ungated: a pure string function with no
   * authority. Exposed because every extension that exports CSV was writing its
   * own escaping, and quoting alone does not stop a spreadsheet executing a
   * cell that starts with `=`.
   */
  csvCell: (value: unknown) => string;
  /** Rows → CSV document, using `csvCell` for every cell. */
  recordsToCsv: (records: Record<string, unknown>[]) => string;
  /** What the engine's tables hold about a user, every tenant's rows — a
   *  data-subject access request. Gated `auth:users`. */
  exportUserData: (userId: string) => Promise<UserDataExport | null>;
  /** Whether at most one tenant exists (so every user belongs to it). Ungated. */
  isSingleTenantInstance: () => Promise<boolean>;
}

/** A caller-bound member reached without `gateInternals`: there is no caller. */
const unbound = (member: string) => () => {
  throw new Error(
    `ctx.internals.${member} acts as the calling extension, and this bag was not ` +
      'handed to one: reach it through gateInternals.',
  );
};

/**
 * One data API write, as the caller the `/ext/*` gate admitted for `c`.
 * `writtenBy`: the extension whose action writes, `created`: what that run of it
 * created (`actionWrites`), never set on the members an extension calls.
 */
function writeAsCaller(
  op: 'create' | 'update' | 'delete',
  writtenBy?: string,
  created?: ReadonlySet<string>,
) {
  return async (
    token: unknown,
    collection: string,
    id: string,
    data: Record<string, unknown>,
    expect?: UpdateExpect,
  ): Promise<DataApiAnswer> => {
    const c = servedContext(token);
    const p = gatePrincipal(c);
    if (!p) {
      throw new Error(
        `ctx.internals.${op}Record: pass the request context \`c\` (or the declared handler's \`Request\`) of the /ext/* request ` +
          'being handled. Writes act as the caller that request authenticated; outside ' +
          'one there is no caller, so there is no write.',
      );
    }
    const { trx } = p;
    const write = () =>
      dataApiWrite(op, c as Context, createRequestScopedDb(getDb()), {
        collection,
        id,
        body: async () => data,
        user: p.user,
        authType: p.authType,
        trx,
        tenantId: p.tenantId,
        expect,
        writtenBy,
        created,
      });
    // An m2m link is refused after its row was written, and an extension that
    // catches the refusal would keep both. No other write needs the savepoint.
    const def = trx && op !== 'delete' && (await DDLManager.getCollection(trx, collection));
    if (def && normalizeFields(def).some((f) => f.type === 'm2m'))
      return undoneIfRefused(trx, write);
    return answerOf(await write());
  };
}
/**
 * The writes of `host.collections` for an action of `extName`, marked as its:
 * the one mark a field or collection flagged `writtenBy: "actions"` admits.
 * Engine-only — `mountActions` closes over it; extension code never holds it.
 * Made anew for each run: the run may link what it created itself, though its
 * caller may not read it, such as the order its lines belong to (ADR 0102 d5).
 */
export const actionWrites = (extName: string) => {
  const created = new Set<string>();
  const create = writeAsCaller('create', extName, created);
  const remove = writeAsCaller('delete', extName);
  return {
    create: async (...args: Parameters<typeof create>) => {
      const made = await create(...args);
      if (made.status === 201) created.add(`${args[1]}:${made.body.id}`);
      return made;
    },
    update: writeAsCaller('update', extName, created),
    delete: (...args: Parameters<typeof remove>) => {
      // An `m2a` link has no foreign key to miss it.
      created.delete(`${args[1]}:${args[2]}`);
      return remove(...args);
    },
  };
};

const answerOf = async (res: Response): Promise<DataApiAnswer> => ({
  status: res.status,
  body: (await res.json()) as Record<string, unknown>,
});

/**
 * `GET /api/data`'s answer — the collections and fields the caller may read —
 * as the caller the `/ext/*` gate admitted for `c`, never the public role.
 * Engine-only, like `actionWrites`: an action's `host.collections.catalog`.
 */
export async function catalogAsCaller(token: unknown): Promise<DataApiAnswer> {
  const p = gatePrincipal(servedContext(token));
  if (!p) throw new Error('host.collections.catalog: the request being handled has no caller');
  return answerOf(await dataApiCatalog(createRequestScopedDb(getDb()), p));
}

/**
 * One data API read, as the caller the `/ext/*` gate admitted for `c` — or, in
 * a request the gate admitted as one of `extName`'s `publicRoutes`, as the
 * tenant's `public` role (ADR 0020). `extName` is the calling extension's, bound
 * by `buildExtensionInternals`; without it there is no public read.
 */
async function readAsCaller(
  token: unknown,
  collection: string,
  id: string | null,
  query?: ReadQuery,
  extName?: string,
): Promise<DataApiAnswer> {
  const c = servedContext(token);
  const member = id === null ? 'listRecords' : 'readRecord';
  const p = gatePrincipal(c);
  if (p)
    return answerOf(
      await dataApiRead(
        createRequestScopedDb(getDb()),
        { ...p, fresh: true },
        collection,
        id,
        query,
      ),
    );
  const pub = extName === undefined ? undefined : publicRouteRequest(c);
  if (!pub || pub.extName !== extName) {
    throw new Error(
      `ctx.internals.${member}: pass the request context \`c\` (or the declared handler's \`Request\`) of the /ext/* request being ` +
        'handled. Reads act as the caller that request authenticated, or as the public ' +
        "role in one of this extension's publicRoutes; outside one there is no caller, so " +
        'there is no read.',
    );
  }
  return answerOf(await readAsPublic(c as Context, pub, member, collection, id, query));
}

/** Each public route request's one charge of the anonymous read rate limit. */
const charged = new WeakMap<PublicRouteRequest, Promise<Response | undefined>>();

/**
 * A public route's read: `GET /api/data` as an anonymous visitor (ADR 0017) —
 * the `public` role's grants, collection policies, row rules and column
 * permissions — whoever the visitor is. The gate admitted the request without
 * asking, so a session it carries is not who reads. The request is charged
 * once to the anonymous read rate limit, however many reads it makes; refused,
 * every read throws the limiter's 429.
 */
async function readAsPublic(
  c: Context,
  req: PublicRouteRequest,
  member: string,
  collection: string,
  id: string | null,
  query?: ReadQuery,
): Promise<Response> {
  const { trx, tenantId } = req;
  // Held open until the read is done: a read the handler left running past its
  // answer would otherwise send its statements after the COMMIT.
  let done = () => {};
  const held = new Promise<void>((resolve) => {
    done = resolve;
  });
  if (
    !trx ||
    !tenantId ||
    getCurrentTenantTrx() !== trx ||
    !beforeRequestTransactionEnds(() => held)
  ) {
    throw new Error(
      `ctx.internals.${member}: its public route request is over, so there is no read`,
    );
  }
  try {
    let charge = charged.get(req);
    if (!charge) {
      charge = anonymousReadRateLimit(c, async () => undefined).then((r) => r || undefined);
      charged.set(req, charge);
    }
    const limited = await charge;
    if (limited) {
      // A ProblemException, not an HTTPException: only a problem keeps its
      // status across the worker boundary (`host:err`), where every route runs.
      const refused = problem('rate_limited', 429, 'Too many requests');
      const wait = Number(limited.headers.get('retry-after'));
      if (wait > 0) refused.retryAfter = wait;
      throw refused;
    }
    const read = () =>
      dataApiRead(
        createRequestScopedDb(getDb()),
        {
          user: { id: ANONYMOUS_SUBJECT, name: 'anonymous', role: ANONYMOUS_SUBJECT },
          authType: 'anonymous',
          trx,
          tenantId,
        },
        collection,
        id,
        query,
      );
    // `public` published on the request's transaction for the read, whoever it
    // was opened for — a signed-in visitor's publishes them. Always, not only
    // then: a sibling read's window would make the actor look anonymous.
    return await asIdentityOn(trx, await publicRlsIdentity(), read);
  } finally {
    done();
  }
}

const createAsCaller = writeAsCaller('create');
const updateAsCaller = writeAsCaller('update');
const deleteAsCaller = writeAsCaller('delete');

export function buildExtensionInternals(): ExtensionInternals {
  return bindsCaller(buildUnboundInternals(), (caller) => ({
    // The raw helper wrote what it was given: no type check, no encryption, no
    // validation rule, while a data API insert on the same table got all of
    // them. Its one caller (import) redid deserialize + encrypt by hand and
    // nothing else, so a CSV row the data API refuses went in.
    // `id` is RESERVED for `dynamicInsert`'s data: the one the pipeline sealed
    // an encrypted value to goes in as a system column (ADR 0059).
    dynamicInsert: async (db, table, data, system) => {
      const id = typeof system?.id === 'string' ? system.id : newRecordId();
      const shaped = await runFieldPipeline(
        db,
        table,
        caller.replace(/^ext:/, ''),
        data,
        false,
        id,
      );
      // The pipeline hands `id` back only when it sealed a value to it.
      return dynamicInsert(db, table, shaped, shaped.id === id ? { ...system, id } : system);
    },
    audit: (event: ExtensionAuditEvent) => auditForExtension(caller, event),
    enqueue: (c, job, input) =>
      enqueueFromPublicRoute(caller.replace(/^ext:/, ''), servedContext(c), job, input),
    readRecord: (c, collection, id) =>
      readAsCaller(c, collection, id, undefined, caller.replace(/^ext:/, '')),
    listRecords: (c, collection, query) =>
      readAsCaller(c, collection, null, query, caller.replace(/^ext:/, '')),
  }));
}

function buildUnboundInternals(): ExtensionInternals {
  return {
    checkAccess,
    applyColumnAccess,
    buildCondition,
    dynamicInsert,
    invalidateRulesCache,
    evaluateExpressionRule,
    evaluateTransitionRule,
    checkValidationExpression,
    runEdgeFunction,
    extensionRegistry,
    generatePDFAsync: generatePDFAsync as ExtensionInternals['generatePDFAsync'],
    // The documented two-argument surface: unbound `enc:v1:` (v2-candidates).
    maybeEncrypt: (value, isEncrypted) => maybeEncrypt(value, isEncrypted),
    maybeDecrypt: (value, isEncrypted) => maybeDecrypt(value, isEncrypted),
    // Adapted rather than passed straight through, so the bag matches the SDK
    // declaration exactly. The casts are between two spellings of the same
    // shape — `RlsFilter` mirrors the engine's `FilterCondition` — and exist so
    // neither side has to widen a parameter to `any` to stay assignable.
    getRlsFilters: (
      collection: string,
      user: { id: string; email?: string; role?: string; rlsBypass?: boolean },
      authType: 'session' | 'api_key',
    ) => getRlsFilters(collection, user, authType, 'read') as Promise<RlsFilter[]>,
    applyRlsFilters: <Q>(query: Q, filters: RlsFilter[]): Q =>
      applyRlsFilters(query, filters as Parameters<typeof applyRlsFilters>[1]),
    // The handle is the host's to choose: column permissions are instance
    // configuration, not tenant rows.
    // `userId` is additive and optional: an extension built against the older
    // three-argument signature keeps working, and gets no exemption, which is
    // the refusing direction. Pass the acting user's id to have the host
    // resolve `data:view_all_columns` for them — that is how a god sees every
    // column through an extension, the same way it does through the data API.
    // An API key must come whole (`c.get('user')`, with its `authorUserId`):
    // its bare id names no issuer, and a key with none sees no column.
    getColumnAccess: (
      collection: string,
      role: string,
      userId?: string | { id: string; authorUserId?: string | null },
    ) => getColumnAccess(getDb(), collection, role, userId),
    resolveUserRole,
    // The host picks the handle, as for `getColumnAccess`.
    readScope: (collection, user, authType) => readScope(getDb(), collection, user, authType),
    // Fixed arity: anything an extension passes past these is never read.
    createRecord: (c, collection, data) => createAsCaller(c, collection, '', data),
    updateRecord: (c, collection, id, data, options) =>
      updateAsCaller(c, collection, id, data, options?.expect),
    deleteRecord: (c, collection, id) => deleteAsCaller(c, collection, id, {}),
    readRecord: (c, collection, id) => readAsCaller(c, collection, id),
    listRecords: (c, collection, query) => readAsCaller(c, collection, null, query),
    getUserNames,
    audit: unbound('audit'),
    enqueue: unbound('enqueue'),
    getSingleTenantId,
    // Both resolve through the `admin` object, so a grant is fenced as
    // `ctx.checkPermission(uid, 'admin', …)` is: a mutation needs the window.
    isTenantAdmin: async (userId, god) => fenceAdminGrant(await isTenantAdmin(userId, god)),
    requireInstanceAdmin: async (userId, god) =>
      fenceAdminGrant(await requireInstanceAdmin(userId, god)),
    enqueueDDLJob,
    validatePublicUrl,
    assertPublicUrl,
    safeFetch,
    assertNonMetadataUrl,
    sendNotification: sendNotification as ExtensionInternals['sendNotification'],
    encryptSecret: async (plaintext: string, opts?: { keyring?: Keyring }) => {
      const keyring = assertKeyring(opts?.keyring ?? 'field');
      // Already-encrypted input is returned untouched so a caller that
      // re-saves a record does not double-wrap what it read.
      if (isKeyringValue(plaintext)) return plaintext;
      if (keyring === 'field') return encryptFieldUnbound(plaintext);
      return encryptWithKeyring(plaintext, keyring);
    },
    decryptSecret: async (value: string, opts?: { keyring?: Keyring }) => {
      const keyring = assertKeyring(opts?.keyring ?? 'field');
      if (!isKeyringValue(value)) return value;
      return decryptWithKeyring(value, keyring);
    },
    csvCell,
    recordsToCsv,
    exportUserData: (userId: string) => exportUserData(getDb(), userId),
    isSingleTenantInstance: () => isSingleTenantInstance(),
  };
}
