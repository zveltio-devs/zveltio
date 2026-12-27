import type { Capability, MembersLockedFor } from './capabilities.js';
import type { Context, Hono } from 'hono';
import type { Kysely, RawBuilder } from 'kysely';

export { permissionGate } from './permission-gate.js';
export { ActionRefusal, ACTION_REFUSAL, type RefusalStatus } from './action-refusal.js';
export { todayIn } from './dates.js';
export { RESERVED_PATH_SEGMENTS, isReservedPath } from './reserved-paths.js';
export { readMultipart, MULTIPART_REQUIRED } from './multipart.js';
export { toJsonb } from './jsonb.js';

/**
 * The prefix of a field an operator adds to a collection an extension owns
 * (ADR 0012 amendment 2). Such a name is the operator's: an extension may not
 * declare one, and its load never drops or alters one.
 */
export const OPERATOR_FIELD_PREFIX = 'my_';
export {
  isStorableNumeric,
  NumericConversionError,
  roundMoney,
  sumNumeric,
  toNumber,
  toNumberOrNull,
  toNumberSafe,
} from './numeric.js';

// ─────────────────────────────────────────────────────────────────────────────
// Zveltio Extension API — public types for extension authors
//
// This is the single source of truth for extension types.
// Both the engine (which loads extensions) and extension authors (who implement
// them) use these interfaces.  Engine-internal types (EventBus, DDLManager)
// stay as `any` so extensions compile without depending on engine internals.
//
// The `DB` generic parameter on `ExtensionContext<DB>` and `ZveltioExtension<DB>`
// (S4-02) lets an extension thread its codegen'd schema type (via
// `zveltio extension types` — S4-01) through to `ctx.db`. Default is `any`
// for back-compat with extensions that don't (yet) generate types.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One row-level-security condition, as `getRlsFilters` produces it and
 * `applyRlsFilters` consumes it. Opaque in practice — an extension passes the
 * array straight through rather than reading it.
 */
export interface RlsFilter {
  readonly field: string;
  readonly condition: { readonly op: string; readonly value?: unknown };
}

/** What the data API answered a `ctx.internals` write: its HTTP status and JSON body. */
export interface DataApiAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** One `ctx.internals.writeValidationRule` write; `collection` narrows a toggle or delete. */
export type ValidationRuleWrite =
  | {
      op: 'create';
      rule: {
        collection: string;
        field_name: string;
        rule_type: string;
        rule_config?: unknown;
        error_message: string;
        nl_description?: string | null;
      };
      /**
       * Whom the rule binds. Left out: an instance admin writes an instance rule
       * (every tenant), a tenant admin a rule of the request's tenant. `'tenant'`
       * lets an instance admin write one for the request's tenant; a tenant admin
       * asking `'instance'` throws.
       */
      scope?: 'instance' | 'tenant';
    }
  | { op: 'setActive'; id: string; is_active: boolean; collection?: string }
  | { op: 'delete'; id: string; collection?: string };

/** One `ctx.internals.writeValidationRuleGroup` write. */
export type ValidationRuleGroupWrite =
  | {
      op: 'create';
      group: {
        name: string;
        collection: string;
        field_name: string;
        description?: string | null;
        logic?: 'AND' | 'OR';
        rule_ids: string[];
        is_active?: boolean;
      };
    }
  | { op: 'delete'; id: string };

/** The query of `ctx.internals.listRecords`: `GET /api/data/:collection`'s own parameters. */
export interface DataApiReadQuery {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  /** The route's `?filter=` JSON, as an object or already serialized. */
  filter?: Record<string, unknown> | string;
  search?: string;
  cursor?: string;
  count?: 'exact' | 'none';
  /** Comma-separated relation fields, or collections that point here; `rel.next` goes one level further. */
  expand?: string;
  /** Comma-separated fields to answer; `rel.field` narrows an expanded relation. */
  fields?: string;
}

/** What `ctx.internals.readScope` resolves: one caller's read gate on one collection. */
export interface ReadScope {
  /** The physical table the alters and entity checks are registered against. */
  readonly table: string;
  /** Row policies, for a reader that renders them itself. */
  readonly rls: RlsFilter[];
  readonly columns: { hidden: Set<string>; readOnly: Set<string> };
  /** An extension alter changes what this caller reads (see `admits`). */
  readonly altersRestrict: boolean;
  /** Alters + row policies onto a SELECT builder. Not for UPDATE/DELETE. */
  query<Q>(qb: Q): Q;
  /** The fetched rows entity access lets the caller `view`. */
  keep<R>(rows: R[]): Promise<R[]>;
  /** One row that did not come through `query` (a write's RETURNING): all three row gates in memory. */
  admits(row: Record<string, unknown>): boolean | Promise<boolean>;
  /** Column permissions onto one row. */
  shape<R extends Record<string, unknown>>(row: R): R;
  /** Whether the caller may read — and so filter, sort or join on — this column. */
  readable(column: string): boolean;
}

/**
 * The filter operators the engine's query compiler understands — the vocabulary
 * `buildCondition` accepts.
 *
 * Declared here rather than in the engine because this is the file an extension
 * author compiles against, and the engine imports it back (as it already does
 * for `RlsFilter`). One list: a repeated one is how this codebase's dominant
 * defect shape starts.
 */
export type FilterOp =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'like'
  | 'ilike'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'in'
  | 'not_in'
  | 'null'
  | 'not_null'
  /** `location` only: `{ lat, lng, radius }`, radius in metres (ADR 0019). */
  | 'near'
  /** `location` only: `{ minLat, minLng, maxLat, maxLng }` (ADR 0019). */
  | 'within';

/**
 * The actor a data-path call is made on behalf of.
 *
 * Declared here for the same reason as `RlsFilter` and `FilterOp`: it is part
 * of what `ctx.internals.checkAccess` asks an extension for, and the engine
 * re-exports it rather than keeping a second copy.
 */
/**
 * The request a `ctx.internals` member acts for: the handler's context `c`, or,
 * in a declared route's handler (ADR 0039), which is handed no `c`, the
 * `Request` it was handed. Either names the request only while it runs. A
 * `Request` is accepted from engine 3.0.0-beta.116.
 */
export type HandledRequest = Context | Request;

export interface RequestUser {
  id: string;
  name: string;
  role: string;
  /** Present only for API-key auth — collection/action scopes. */
  scopes?: unknown;
  /** Present for session auth. */
  email?: string;
  /** API-key auth only: this key is exempt from row-level security. */
  rlsBypass?: boolean;
  /** API-key auth only: the `user` row authorship is recorded against. */
  authorUserId?: string | null;
}

export interface FieldTypeRegistryAPI {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  register(definition: any): void;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  get(type: string): any;
  has(type: string): boolean;
  list(): string[];
  /**
   * Full list of registered field type definitions. Distinct from
   * `list()` which returns just the type names — `getAll()` returns
   * the registered metadata records (label, validators, default
   * value, etc.). Used by AI/schema-generation tooling.
   */

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  getAll(): Array<{ type: string; [key: string]: any }>;
  /** Coerce a value FROM the database representation INTO its TS shape. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  deserialize(type: string, value: any): any;
  /** Coerce a value FROM its TS shape INTO the database representation. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  serialize(type: string, value: any): any;
}

/**
 * The configuration an extension may read — `ctx.config`.
 *
 * Use this instead of `process.env`. An in-process extension reading the
 * environment gets the whole ENGINE environment (database credentials, the auth
 * secret, the field-encryption key), which is both more than any extension
 * needs and a way around the capability gate on `ctx.internals`.
 *
 * Values are live: read them when you need them rather than caching at module
 * scope. It carries no instance credentials: stored files go through
 * `host.files` and `/api/storage` (extension-api v2 entry 5 removed
 * `objectStorage`).
 */
export interface ExtensionConfig {
  /**
   * This extension's own slice of the environment.
   *
   * Everything the deployment set as `ZVELTIO_EXT_<NAME>__<KEY>` appears here as
   * `<KEY>`, and nothing else does. `search` reading `vars.MEILISEARCH_URL` gets
   * `ZVELTIO_EXT_SEARCH__MEILISEARCH_URL`; it cannot see `DATABASE_URL`,
   * `BETTER_AUTH_SECRET`, or another extension's keys. The last `__` ends the
   * name, so each variable names one extension. The single-underscore
   * `ZVELTIO_EXT_<NAME>_<KEY>` is not read (ADR 0063).
   *
   * Use this instead of `process.env`, which from inside an in-process extension
   * is the ENGINE's environment in full.
   *
   * Values are strings — coerce at the point of use, and treat a missing key as
   * "not configured" rather than defaulting to something that half-works.
   */
  readonly vars: Readonly<Record<string, string>>;
  readonly env: 'production' | 'development' | 'test';
  readonly isProduction: boolean;
  /** The engine's public base URL, when the deployment sets one. */
  readonly publicUrl?: string;
  /**
   * Whether the instance has a field-encryption key configured. A boolean by
   * design — to encrypt something use `ctx.internals.encryptSecret`, which is
   * gated by the `secrets` capability. Extensions do not hold key material.
   */
  readonly encryptionConfigured: boolean;
  readonly crossDomainAuth: boolean;
  /** Permits plaintext LDAP binds. Development only. */
  readonly allowInsecureLdap: boolean;
  /**
   * Skips LDAPS certificate verification, for every tenant
   * (`ZVELTIO_ALLOW_UNVERIFIED_LDAPS`, removed in 3.1.0). Absent on an older
   * engine: read it as `?? false`, so verification stays on.
   */
  readonly allowUnverifiedLdaps?: boolean;
  /**
   * Skips the SAML assertion audience check, for every tenant
   * (`ZVELTIO_ALLOW_SAML_ANY_AUDIENCE`, removed in 3.1.0). Absent on an older
   * engine: read it as `?? false`, so the check stays on.
   */
  readonly allowSamlAnyAudience?: boolean;
}

/**
 * Context injected into every extension's `register()` call.
 *
 * The `DB` generic threads the extension's codegen'd database schema
 * (`@zveltio/sdk/codegen` → `<ext>/.zveltio/db.d.ts`) through to `ctx.db`.
 * Default `any` keeps legacy extensions compiling untouched. Migrated
 * extensions get full Kysely autocomplete + typo detection.
 */

/**
 * `C` — the capabilities this extension declared, when it says so through
 * `defineExtension`. It narrows `internals` to the members those capabilities
 * unlock and `adminDb` to `db:admin`, so an undeclared capability is a compile
 * error rather than a `CapabilityDeniedError` on the first request that needs
 * it. Defaults to every capability: code that does not opt in keeps today's type.
 */
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export interface ExtensionContext<DB = any, C extends string = Capability> {
  // ─── Stable public API ───────────────────────────────────────────────────────

  /**
   * Kysely database instance. Typed via the `DB` generic.
   *
   * Retired (ADR 0062 d4): an extension has no SQL. Every use refuses.
   *
   * @deprecated Retired (ADR 0062 d4): throws on first use; use host.collections.
   */
  db: Kysely<DB>;
  /**
   * Configuration this extension may read. Use it instead of `process.env` —
   * see `ExtensionConfig`.
   *
   * Typed optional so partial/bootstrap contexts type-check; always present on
   * the context the engine hands a loaded extension.
   */
  config?: ExtensionConfig;
  /**
   * Former CROSS-TENANT database handle (`db:admin`). Retired: every use refuses.
   *
   * @deprecated Retired (ADR 0062 d4): throws on first use; use host.collections.
   */
  adminDb?: 'db:admin' extends C ? Kysely<DB> : never;
  /**
   * Former per-request database. Retired: it returns a handle that refuses on
   * first use. Typed optional only so partial/bootstrap contexts type-check.
   *
   * @deprecated Retired (ADR 0062 d4): throws on first use; use host.collections.
   */

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  reqDb?: (c: any) => Kysely<DB>;
  /** Better-Auth instance — use `ctx.auth.api.getSession({ headers })` in route handlers. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  auth: any;
  /** Field type registry — register custom field types here. */
  fieldTypeRegistry: FieldTypeRegistryAPI;
  /** Typed event bus — subscribe to record lifecycle events (insert/update/delete). */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  events: any;
  /** Check if a user has permission for a resource/action. */
  checkPermission: (userId: string, resource: string, action: string) => Promise<boolean>;
  /** Get all roles assigned to a user. */
  getUserRoles: (userId: string) => Promise<string[]>;
  /**
   * DDLManager — schema-migration utilities for collections and fields
   * (S4-08). See `@zveltio/sdk/ddl` for the interface. The engine owns the
   * implementation; extensions use the instance handed in here. Typed as
   * `any` at this layer (vs the SDK's DDLManager interface) so existing
   * `ctx.DDLManager` call sites in the 50+ extensions don't break when
   * upgrading; opt in to the typed surface with:
   *
   *   import type { DDLManager } from '@zveltio/sdk/ddl';
   *   const ddl: DDLManager = ctx.DDLManager;
   */

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  DDLManager: any;

  /**
   * Inter-extension service registry. Extensions publish services here for other
   * extensions to consume. Stable public API — use this for cross-extension
   * communication instead of direct imports.
   */
  services: ServiceRegistry;

  /**
   * Query-alter registry. Register a function per table that the data layer
   * will call before executing SELECT queries on that table — typical uses
   * are tenant isolation, soft-delete filtering, and column redaction.
   *
   * @example
   *   ctx.queryAlter.register({
   *     table: 'zvd_contacts',
   *     alter(qb, user) {
   *       if (user.isGod) return qb;
   *       return qb.where('tenant_id', '=', user.tenantId);
   *     },
   *   });
   *
   * Alters are scoped to the registering extension — removed automatically on
   * unload / hot-reload. Today's scope: SELECT queries only.
   */
  queryAlter: QueryAlterScope;

  /**
   * Per-record authorization callbacks. Return `'deny'` to block access to
   * a specific row; first deny across all extensions wins. See
   * `EntityAccessScope` for an example.
   */
  entityAccess: EntityAccessScope;

  /**
   * Register a subsystem health check surfaced at `GET /api/health/deep` and
   * `GET /api/health/<name>`. Use it to report the liveness of anything your
   * extension owns (an external API, a worker, a provider):
   *
   *   ctx.onHealthCheck('smtp', async () => {
   *     const ok = await pingSmtp();
   *     return { ok, detail: { host: SMTP_HOST } };
   *   });
   *
   * Checks are namespaced `ext:<yourExtension>:<name>` and cleared on reload.
   * Mark `{ critical: true }` only if your extension being down should fail the
   * engine's readiness probe (rarely — most extensions are optional).
   */
  onHealthCheck?: (
    name: string,
    run: () =>
      | Promise<{ ok: boolean; error?: string; detail?: Record<string, unknown> }>
      | { ok: boolean; error?: string; detail?: Record<string, unknown> },
    opts?: { critical?: boolean },
  ) => void;

  /**
   * Register a route on the engine's GLOBAL app, outside the extension's
   * `/ext/<name>/` namespace. Use sparingly — most routes should live on
   * the sub-app provided to `register()`. Valid cases:
   *
   *   - Public CDN-style endpoints with stable user-facing URLs
   *     (e.g. `/share/:token` for shared file links).
   *   - User-deployed handlers whose path shape is dictated by the user
   *     (e.g. `/api/fn/:name` for edge functions).
   *
   * Extensions on `mountStrategy: 'subapp'` use this to keep specific
   * routes at fixed root-relative paths even though the rest of the
   * extension lives under `/ext/<name>/`. Public routes are re-registered
   * on each engine rebuild — disabling the extension makes them disappear
   * just like sub-app routes.
   *
   * @example
   *   ctx.registerPublicRoute({
   *     method: 'GET',
   *     path: '/share/:token',
   *     handler: async (c) => { ... },
   *   });
   */
  registerPublicRoute(spec: PublicRouteSpec): void;

  /**
   * The route's `host` (ADR 0025): `ctx.host(c).collections`, for the request
   * `c` the handler serves — see `RouteHost`. Present on engines from
   * 3.0.0-beta.103, inline and worker-isolated; a worker-isolated route always
   * acts as its caller (no `asSystem` there).
   */
  host?: (c: unknown) => RouteHost;

  // ─── Engine-internal helpers (for official extensions) ───────────────────────
  // These expose deep engine functionality to first-party extensions.
  // Third-party extensions should rely on the stable API above instead.

  /**
   * Engine-internal helpers. Stable across patch versions but may break across
   * minor versions. First-party extensions only.
   */
  internals: Omit<ExtensionInternals<DB>, MembersLockedFor<C>>;
}

/**
 * Engine-internal helpers passed via `ctx.internals.*`.
 * Each field is the live engine singleton or function — extensions should never
 * import these directly from `../../../packages/engine/src/...` paths.
 */
export interface ExtensionInternals<DB = unknown> {
  /**
   * Insert one row into a collection table (`zvd_<name>`). The row goes
   * through the engine's field pipeline first, as a data API insert does: type
   * validation, deserialization, field encryption and the collection's
   * validation rules. Pass RAW values — do not deserialize or encrypt them
   * yourself. A row the pipeline refuses throws and nothing is written.
   */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  dynamicInsert: (db: any, collection: string, values: Record<string, unknown>) => Promise<unknown>;
  /**
   * The three an extension needs to render a collection the way the engine's
   * own data routes do: the access check, the column mask, and the filter
   * compiler. `content/pages` renders arbitrary collections for a portal
   * audience and has to apply exactly the rules `/api/data` applies —
   * reimplementing them would be a second, quietly diverging copy of the
   * authorisation path.
   */
  checkAccess: (
    db: Kysely<DB>,
    user: Pick<RequestUser, 'id' | 'scopes'> & { role?: string },
    collection: string,
    action: string,
  ) => Promise<boolean>;
  applyColumnAccess: (
    record: Record<string, unknown>,
    access: { hidden: Set<string>; readOnly: Set<string> },
  ) => Record<string, unknown>;
  /**
   * Compile one filter into a SQL condition, over the operators in `FilterOp`.
   */
  buildCondition: (
    key: string,
    condition: { op: FilterOp; value?: unknown },
  ) => RawBuilder<boolean>;
  /** Invalidate the cached validation rules for a collection. */
  invalidateRulesCache: (collection: string) => void;
  /**
   * Evaluate a user-authored validation expression, safely.
   *
   * `refused` is distinct from `failed` on purpose: an expression the engine
   * declines to run has not passed and has not failed, and a rule editor that
   * reports either would be lying to whoever is writing the rule.
   *
   * Use this instead of `new Function` or `eval`. A Function body closes over
   * the global scope, so an expression stored by any tenant admin could reach
   * `process` and `Bun` from inside the engine process.
   */
  evaluateExpressionRule: (
    expression: string,
    value: unknown,
  ) => { status: 'passed' } | { status: 'failed' } | { status: 'refused'; reason: string };
  /**
   * The same, for a `transition` rule: `value` is being written, `previous` is
   * the stored value (`null` on create). Engine 3.0.0-beta.85 and later.
   */
  evaluateTransitionRule: (
    expression: string,
    value: unknown,
    previous: unknown,
  ) => { status: 'passed' } | { status: 'failed' } | { status: 'refused'; reason: string };
  /** Vet an expression before storing it. A `transition` rule also sees `previous`. */
  checkValidationExpression: (
    expression: string,
    ruleType?: string,
  ) => { ok: true } | { ok: false; reason: string };
  /**
   * Create, toggle or delete a validation rule. An extension has no SQL, so
   * this is its only writer of `zv_validation_rules`; it writes as the engine for the caller the
   * `/ext/*` gate admitted for `c`. An instance rule (`tenant_id` null) binds
   * every tenant's writes and only an instance admin writes one; a tenant admin
   * writes rules of the request's tenant only (the engine sets `tenant_id`),
   * which add to the instance rules and never relax one, and toggles or deletes
   * only those. Anyone else (an API key, a member) throws. Answers the stored
   * row (the removed one for `delete`), or `null` when no rule the caller may
   * write has that id. A `custom`, `nlp` or `transition` rule whose expression
   * does not compile throws, as does a second instance rule with the same
   * field, rule type and config (SQLSTATE 23505 on `errno`). Audited: an
   * instance rule as an instance event, a tenant rule in its tenant. Engine
   * 3.0.0-beta.88 and later.
   */
  writeValidationRule: (
    c: HandledRequest,
    write: ValidationRuleWrite,
  ) => Promise<Record<string, unknown> | null>;
  /**
   * Create or delete a rule group (`AND` / `OR` over a field's rules). Groups
   * are instance-wide like the rules they combine, so the same caller rule
   * applies: an instance admin only, written as the engine, audited. A second
   * group with the same name on a collection throws (SQLSTATE 23505 on
   * `errno`). Answers the stored row (the removed one for `delete`), or `null`
   * when no group has that id. Engine 3.0.0-beta.88 and later.
   */
  writeValidationRuleGroup: (
    c: HandledRequest,
    write: ValidationRuleGroupWrite,
  ) => Promise<Record<string, unknown> | null>;
  /**
   * Run a callback inside a tenant transaction, outside any request.
   *
   * `ctx.reqDb(c)` covers request handlers. Background work — scheduled tasks,
   * queue workers, fire-and-forget jobs — has no `c` and so had nothing: it ran
   * on the engine's global pool with no tenant context at all. `data/export`
   * and `data/import` documented that in a comment and called the fix a
   * follow-up.
   *
   * The tenant must come from wherever the work was ENQUEUED; a job has no
   * caller to inherit one from. The tenant context is set for the callback, but
   * the `db` it receives is a retired handle that throws on first use (ADR 0062
   * d4); use host.collections.
   *
   * Only the tenant the work already runs as — the request's, or the job's —
   * is entered without a capability. Another tenant, or any tenant where none
   * runs (load time, a timer), needs `tenant:enter` (or `db:admin`, which
   * implies it); without it the promise rejects.
   * A fire-and-forget job started from a handler keeps the handler's tenant.
   *
   *     await ctx.internals.withTenantIsolation(tenantId, async () => {
   *       // db is retired: read through host.collections.
   *     });
   *
   * @deprecated Retired (ADR 0062 d4): the callback's `db` throws on first use; use host.collections.
   */
  withTenantIsolation: <T>(tenantId: string, fn: (db: Kysely<DB>) => Promise<T>) => Promise<T>;

  /**
   * The instance's own read policies, so an extension can honour them.
   *
   * The Postgres tenant policies give the TENANT boundary — rows from another
   * company are unreachable. They give nothing for
   * the two access rules an operator writes inside a tenant: the RLS rules at
   * `/api/rls`, which hide rows from a user, and the column permissions that
   * hide a field from a role. Those live in the engine and, until now, only the
   * engine could read them.
   *
   * So an extension serving the same data as a core route enforced strictly
   * less, and nothing said so. `data/export` is the worked example: the engine's
   * `/api/export` gained both guards, its own copy kept `selectAll()` inside a
   * tenant transaction, and the Studio calls the extension. The fix was
   * impossible to write on that side — not overlooked, unavailable.
   *
   * Ungated, deliberately. Every other guarded member of this bag grants
   * authority; these only ever remove rows and columns from a result. An
   * extension that cannot call them does not become safer, it becomes the
   * loophole.
   *
   *     const cols = await ctx.internals.getColumnAccess(coll, role);
   *     const q = ctx.internals.applyRlsFilters(base, filters);
   */
  /**
   * Apply field encryption to a value the operator marked `encrypted: true`.
   * No-op when `isEncrypted` is false, when the value is not a string, or when
   * it is already encrypted.
   *
   * Not `encryptSecret`: that is gated behind the `secrets` capability, which
   * also hands over `decryptSecret`. Writing a row correctly should not cost the
   * power to read every stored secret — and that trade is why `data/import`
   * stored marked columns in PLAINTEXT rather than declaring the capability.
   *
   * Throws when `FIELD_ENCRYPTION_KEY` is unset and the field is marked, which
   * is the engine's posture on the same path: a column an operator marked
   * sensitive is not silently downgraded.
   */
  maybeEncrypt: (value: unknown, isEncrypted: boolean) => Promise<unknown>;
  /**
   * The other half. Without it an extension can write a secret it cannot read
   * back, so it stores plaintext instead — which is how a signing secret ends
   * up readable by anyone with database access.
   *
   * Passes through values that do not carry the `enc:v1:` prefix, so adopting
   * encryption on an existing column is safe: rows written before keep working,
   * rows written after are encrypted at rest.
   */
  maybeDecrypt: (value: unknown, isEncrypted: boolean) => Promise<unknown>;
  /**
   * `role` is optional because the engine does not depend on it: the roles a
   * policy matches come from `getUserRoles(user.id)`, and Better-Auth does not
   * populate `role` on a session at all. The engine's own callers cast it in
   * rather than having one. Demanding it here only made every extension invent
   * a value the engine ignores.
   */
  getRlsFilters: (
    collection: string,
    // `authorUserId`: an API key's issuer, as the host's request user carries
    // it. Pass the user through whole — a key's row rules are its own AND its
    // issuer's, and a user rebuilt without it is denied the issuer half.
    user: {
      id: string;
      email?: string;
      role?: string;
      rlsBypass?: boolean;
      authorUserId?: string | null;
    },
    authType: 'session' | 'api_key',
  ) => Promise<RlsFilter[]>;
  /** Apply what `getRlsFilters` returned to a query builder. */
  applyRlsFilters: <Q>(query: Q, filters: RlsFilter[]) => Q;
  /**
   * Columns this role may not read, and may not write.
   *
   * No db parameter: the host resolves the handle. Column permissions are
   * instance configuration rather than tenant rows, so letting each extension
   * pick a handle would only be a way to get it wrong.
   */
  getColumnAccess: (
    collection: string,
    role: string,
    /**
     * The acting user's id. Optional, and additive — omitting it means no
     * exemption, which is the refusing direction, so an extension written
     * against the two-argument form keeps working and keeps masking.
     *
     * Pass it to have the host resolve `data:view_all_columns` for that
     * identity. That permission is how "god sees everything" is expressed for
     * columns: `checkPermission` returns true for a god user before consulting
     * any policy, and everything else is deny-by-default. Without the id there
     * is no identity to resolve it for, so even a god is masked.
     *
     * For an API key pass the principal itself (`c.get('user')`): its bare
     * `apikey:<id>` names no issuer, and a key's columns are bounded by its
     * issuer's, so a bare key id sees none.
     */
    userId?: string | { id: string; authorUserId?: string | null },
  ) => Promise<{ hidden: Set<string>; readOnly: Set<string> }>;
  /**
   * The single role behind a user — what `getColumnAccess` keys on. Drawn from
   * Casbin, the one source of roles: `god` (the instance attribute) > `member`
   * (the `g <user> member *` row every account gets) > `public`. A user's full
   * role set is `getUserRoles`.
   */
  resolveUserRole: (user: { id?: string; role?: string }) => Promise<string>;
  /**
   * The engine's whole read gate for one caller on one collection: row policies,
   * extension query alters, entity-access checks (`view`) and column
   * permissions, resolved together — what every engine read path uses. Prefer it
   * to composing `getRlsFilters` + `getColumnAccess`, which leaves out the alters
   * and entity checks another extension registered.
   *
   *     const scope = await ctx.internals.readScope(coll, user, 'session');
   *     const rows = await scope.keep(await scope.query(db.selectFrom(t).selectAll()).execute());
   *     return rows.map(scope.shape);
   */
  readScope: (
    collection: string,
    user: { id: string; email?: string; role?: string; rlsBypass?: boolean },
    authType: 'session' | 'api_key',
  ) => Promise<ReadScope>;
  /**
   * Write one record exactly as `POST /api/data/:collection` does — access check,
   * column permissions, hooks, then revision, webhooks, flows and realtime — and
   * answer with that route's status and JSON body (201 and the row on success).
   *
   * Acts as the caller the engine authenticated for `c`, the handler's own
   * request context: session or API key, with the key's scopes and authorship.
   * There is no way to name another identity. Throws outside that request (a
   * job, a listener, a context kept from an earlier request). Needs `data:write`.
   */
  createRecord: (
    c: HandledRequest,
    collection: string,
    data: Record<string, unknown>,
  ) => Promise<DataApiAnswer>;
  /**
   * `PATCH /api/data/:collection/:id`, as `createRecord`: 404 for a row the
   * caller cannot see, 403 for one they may not change. With `expect`, as
   * `host.collections` `update`: the write happens only if each listed field
   * currently holds one of the given values, checked on the locked row;
   * otherwise 409, code `precondition_failed`.
   */
  updateRecord: (
    c: HandledRequest,
    collection: string,
    id: string,
    data: Record<string, unknown>,
    options?: { expect?: UpdateExpect },
  ) => Promise<DataApiAnswer>;
  /** `DELETE /api/data/:collection/:id`, as `updateRecord`. */
  deleteRecord: (c: HandledRequest, collection: string, id: string) => Promise<DataApiAnswer>;
  /**
   * Read one record exactly as `GET /api/data/:collection/:id` does — permission,
   * RLS, column rules — as the same caller as `createRecord`. 200 and the record,
   * 404 for one the caller cannot see. Throws outside the request.
   *
   * In one of the extension's `publicRoutes` the caller is the anonymous
   * visitor: the tenant's `public` role, as `GET /api/data` serves it, whatever
   * session the request carries; it holds no grant until an operator gives one.
   * The request is charged once to the anonymous read rate limit; over it, the
   * read throws the 429 (ADR 0020, 3.0.0-beta.99; it threw there before).
   */
  readRecord: (c: HandledRequest, collection: string, id: string) => Promise<DataApiAnswer>;
  /** `GET /api/data/:collection` with the route's own query parameters, as `readRecord`. */
  listRecords: (
    c: HandledRequest,
    collection: string,
    query?: DataApiReadQuery,
  ) => Promise<DataApiAnswer>;
  /**
   * Who the engine authenticated for the request being handled — session or API
   * key, and the tenant it runs in — as a copy, or `null` outside that request
   * and on a public route. The members above act as this caller whatever the
   * copy is changed to. Engine 3.0.0-beta.116 and later.
   */
  caller?: (c: HandledRequest) => {
    user: RequestUser;
    authType: 'session' | 'api_key';
    tenantId: string | null;
  } | null;
  /** Is this user an administrator of the current tenant? */
  /**
   * The tenant to add as an explicit `tenant_id =` beside the RLS policy, or
   * `null` when one must not be added.
   *
   * The policy reads `tenant_id = ANY (…)` over an array the planner does not
   * see until execution, so it cannot drive an ordered index scan: a read that
   * filters and orders walks `created_at` and discards whatever the policy
   * excludes. Measured on 300 000 rows: 46 ms, every row discarded to return 25.
   *
   * Performance only — the policy still decides what may be seen, and an
   * equality can only narrow what it already allows. `null` whenever the reach
   * is wider than one tenant, so the safe shape is:
   *
   *     const t = ctx.internals.getSingleTenantId();
   *     if (t) q = q.where('tenant_id', '=', t);
   */
  getSingleTenantId: () => string | null;
  /**
   * Display names for a set of user ids, as `{ [id]: name }`. Ids with no row,
   * or with a null name, are absent — render the id instead.
   *
   * Extensions cannot read the Better-Auth `user` table, and rendering "who
   * asked for this" is a real need: `workflow/approvals` had been joining that
   * table directly through a gap in the table guard. This hands over names and
   * nothing else, so printing a name never requires a grant on a table that
   * also holds emails and roles.
   */
  getUserNames: (userIds: string[]) => Promise<Record<string, string>>;
  isTenantAdmin: (userId: string) => Promise<boolean>;
  /**
   * Append to the audit log, as a row of the running tenant (instance-level where none runs). The engine stamps `metadata.extension` with the caller.
   * The trail keeps ids only (ADR 0060): `metadata` values are ids, numbers, booleans, enum-like tokens, `null` or lists of those;
   * anything else rejects with `audit_metadata_refused` (422) and writes no row.
   */
  audit: (event: {
    type: string;
    userId?: string;
    resourceId?: string;
    resourceType?: string;
    metadata?: Record<string, unknown>;
    ip?: string;
  }) => Promise<void>;
  /**
   * Run `fn` acting as the system inside the running tenant, for the named
   * collections (`['products']`, not `zvd_products`): collection permissions
   * stand down for the call; tenant isolation does not. Needs the `data:system` capability. Every call is audited
   * when it settles, with the extension, the user, the collections, `reason`
   * and the outcome (`ok`/`error`). `actor` names who called from `fn`'s result
   * (a public route's token) — recorded as `metadata.claimed_actor`, the
   * extension's word, not the row's user; engines before 3.0.0-beta.102 ignore it.
   */
  asSystem: <T>(
    collections: readonly string[],
    fn: () => Promise<T>,
    opts?: { reason?: string; actor?: (result: T) => string | undefined },
  ) => Promise<T>;
  /**
   * Queue one of this extension's jobs from a handler of one of its
   * `publicRoutes` — an inbound signed webhook verifies the signature, stores
   * the raw event, enqueues, and the job does the writes through
   * `host.collections` (ADR 0018). `c` is the handler's request context. The job
   * lists the route in its manifest `fromPublicRoutes`; `input` must match its
   * schema. The enqueue joins the request transaction: it rolls back with the
   * request. The job has no author. Needs `data:system`; audited. Throws
   * anywhere else. Absent before 3.0.0-beta.97.
   */
  enqueue?: (c: HandledRequest, job: string, input: unknown) => Promise<string>;
  /**
   * Instance-level admin, as distinct from admin-within-a-tenant.
   *
   * `checkPermission(userId, 'admin', '*')` is TRUE for a delegated tenant
   * owner inside their own domain — the `tenant_owner` policy is `('*','*','*')`
   * there. That is the right answer for tenant-scoped screens and the wrong one
   * for anything that reaches the instance: raw SQL, schema changes, role
   * grants. Use this for those.
   */
  requireInstanceAdmin: (userId: string) => Promise<boolean>;

  /** Run an Edge Function in the sandbox (used by developer/edge-functions). */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  runEdgeFunction: (...args: any[]) => Promise<unknown>;
  /** Cross-extension hook registry (e.g. trash purge, scheduled cleanups). */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  extensionRegistry: any;
  /** Queue an HTML→PDF render via the worker pool. */
  generatePDFAsync: (html: string, options?: Record<string, unknown>) => Promise<unknown>;
  /** Enqueue an asynchronous DDL job: a collection or field added or removed, an index built. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  enqueueDDLJob: (...args: any[]) => Promise<unknown>;
  /**
   * Validate that a URL targets a public, non-internal address (SSRF safety).
   * Synchronous — throws on a blocked URL and returns nothing. Safe to call from
   * a sync context such as a zod `superRefine`. This checks only the literal
   * host text; prefer {@link assertPublicUrl} wherever you can await.
   */
  validatePublicUrl: (url: string) => void;
  /**
   * DNS-aware SSRF check: everything `validatePublicUrl` does, plus rejecting
   * hostnames that RESOLVE into private space (an attacker-owned name with an A
   * record pointing at cloud metadata). MUST be awaited.
   */
  /**
   * Resolves to the address to connect to, or null when there is nothing to pin
   * (an IP literal, or a name that did not resolve). Ignoring the value keeps
   * the previous behaviour; using it closes the DNS rebinding race, which is
   * what the host's own `safeFetch` does.
   */
  assertPublicUrl: (url: string) => Promise<string | null>;
  /**
   * `fetch` with the SSRF guard applied where it has to be.
   *
   * Validating a URL before calling `fetch` is not enough on its own: fetch
   * follows redirects, so a public host answering 302 to 169.254.169.254
   * walks past a check performed on the original URL. This re-validates
   * every redirect target, under a hop limit. Prefer it over `fetch` for
   * any URL a user or a stored record can influence.
   */
  safeFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * SSRF guard for an admin-configured endpoint that is ALLOWED to be
   * self-hosted (local Ollama on `http://localhost:11434`, an internal
   * Meilisearch, on-prem object storage). Permits private ranges but rejects
   * cloud-metadata hosts such as 169.254.169.254. Use this — NOT
   * `validatePublicUrl` / `assertPublicUrl` — for provider "base URL" settings,
   * otherwise every self-hosted deployment breaks. Synchronous; throws when
   * the URL is blocked.
   */
  assertNonMetadataUrl: (url: string, label?: string) => void;
  /** Send an in-app notification to a user (writes to zv_notifications system table). */
  sendNotification: (
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    db: any,
    input: { user_id: string; type?: string; title: string; message?: string; data?: unknown },
  ) => Promise<void>;
  /**
   * Encrypt a secret (LDAP bind passwords, third-party API keys, …) with
   * the engine's AES-256-GCM field encryption key (FIELD_ENCRYPTION_KEY).
   * Output is prefixed with `enc:v1:`, so calling this on an already-
   * encrypted value is a no-op. Throws if FIELD_ENCRYPTION_KEY is unset;
   * extensions should refuse the write rather than persist plaintext.
   */
  encryptSecret: (plaintext: string) => Promise<string>;
  /**
   * Quoted, formula-safe CSV cell. Ungated: a pure string function with no
   * authority. Every extension that exports CSV was writing its own escaping,
   * and quoting alone does not stop a spreadsheet executing a cell that starts
   * with `=`.
   */
  csvCell: (value: unknown) => string;
  /** Rows → CSV document, using `csvCell` for every cell. */
  recordsToCsv: (records: Record<string, unknown>[]) => string;
  /**
   * Reverse of `encryptSecret`. Returns the plaintext if the value has
   * the `enc:v1:` prefix; otherwise returns the value as-is so reads of
   * legacy unencrypted rows still work during a rolling encryption rollout.
   */
  decryptSecret: (value: string) => Promise<string>;
  /**
   * What the engine's own tables hold about a user — profile, their audit
   * rows in every tenant and at instance level, notifications, the API keys
   * they created (names, never secrets) and their approval requests — for a
   * data-subject access request. `null` when there is no such user. Needs the
   * `auth:users` capability.
   */
  exportUserData: (userId: string) => Promise<{
    profile: { id: string; name: string | null; email: string; created_at: string } | null;
    audit_log: Array<{
      action: string;
      collection: string | null;
      record_id: string | null;
      created_at: string;
    }>;
    notifications: Array<{
      title: string;
      message: string | null;
      type: string | null;
      is_read: boolean;
      created_at: string;
    }>;
    api_keys: Array<{
      name: string;
      key_prefix: string | null;
      scopes: unknown;
      created_at: string;
    }>;
    approval_requests: Array<{
      id: string;
      collection: string;
      record_id: string | null;
      status: string;
      requested_at: string;
    }>;
  } | null>;
  /** Whether at most one tenant exists — then every user belongs to it. Ungated. */
  isSingleTenantInstance: () => Promise<boolean>;
}

/**
 * Entity-access scope handed to each extension via `ctx.entityAccess`.
 *
 * Use this for row-level authorization that cannot be expressed via roles
 * alone: "only the owner can view this", "drafts editable only by author",
 * "manager can approve only their direct reports", etc.
 *
 * Semantics: first `deny` wins. If no checks are registered for a table,
 * access is allowed (no extension cares about it).
 *
 * @example
 *   ctx.entityAccess.register({
 *     table: 'zvd_payroll',
 *     async check(record, user, op) {
 *       if (user.roles.includes('hr')) return 'allow';
 *       if (op === 'view' && record.user_id === user.id) return 'allow';
 *       return 'deny';
 *     },
 *   });
 *
 * Scoped to the registering extension — automatically cleaned up on unload.
 */
export interface EntityAccessScope {
  register(def: {
    table: string;
    check: (
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      record: any,
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      user: any,
      op: 'view' | 'update' | 'delete',
    ) => ('allow' | 'deny') | Promise<'allow' | 'deny'>;
  }): void;
  list(): Array<{ table: string }>;
  unregisterAll(): void;
}

/**
 * Query-alter scope handed to each extension via `ctx.queryAlter`.
 *
 * Each call to `register({ table, alter })` is automatically tagged with the
 * registering extension's name so it can be cleaned up on unload — extensions
 * don't manage that lifecycle themselves.
 */
export interface QueryAlterScope {
  register(def: {
    /** Table name to attach the alter to (typically `zvd_<collection>`). */
    table: string;
    /**
     * Mutates the Kysely query builder before execution. Must return a chained
     * builder. `qb` and `user` are typed `any` in the SDK so extensions don't
     * need to depend on engine internals; cast as needed.
     */

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    alter: (qb: any, user: any) => any;
  }): void;
  list(): Array<{ table: string }>;
  unregisterAll(): void;
}

/**
 * Inter-extension service registry.
 *
 * Extensions publish services here for other extensions to consume — a Drupal-style
 * services container. Services are keyed by string names (e.g. `'crm.contacts.lookup'`,
 * `'pdf.generate'`). Consumers should treat `get()` returning `null` as a
 * recoverable signal (the providing extension is not active) and either skip the
 * feature or surface a clear error to the user.
 *
 * Extensions MUST NOT directly import from other extensions — communication goes
 * exclusively through this registry.
 *
 * The instance passed to each extension via `ctx.services` is **scoped to that
 * extension** — anything `register()`-ed through it is automatically attributed
 * to the extension and gets cleaned up on unload (disable / hot-reload).
 * `register()` is idempotent within a scope (replaces on duplicate), so an
 * extension's `register()` can safely run multiple times during hot-reload.
 */
/**
 * A manifest `dependencies` / `optionalDependencies` entry. A required one must be
 * installed for this extension to load; an optional one need not be — its
 * services then read as `null`. Either way, the extensions named in these two
 * lists are the only ones whose services `ctx.services` hands this one.
 */
export interface ManifestDependency {
  name: string;
  minVersion?: string;
}

export interface ServiceRegistry {
  /**
   * Publish a service under a name, which must be `<this extension's name>.<x>`.
   * Idempotent: re-registering the same name from the same extension replaces.
   * Throws if a different extension already owns that name.
   */
  register<T = unknown>(name: string, value: T): void;
  /** Remove a service this extension previously registered. No-op if not owned. */
  unregister(name: string): void;
  /**
   * Get a service. Returns `null` if not registered (an optional dependency
   * that is not installed). Throws if its owner is not this extension or one in
   * its manifest `dependencies` / `optionalDependencies`.
   */
  get<T = unknown>(name: string): T | null;
  /** Check if a service is registered. Throws as `get` does for an undeclared owner. */
  has(name: string): boolean;
  /**
   * Wait for a service to be registered. Resolves immediately if already there.
   * Rejects after `timeoutMs` (default 30s) if never registered.
   */
  waitFor<T = unknown>(name: string, timeoutMs?: number): Promise<T>;
  /** List all registered service names — useful for debugging. */
  list(): string[];
}

/**
 * Pre-write hook payloads.
 *
 * Subscribe via `ctx.events.onBefore('record.beforeInsert', handler)`. The
 * handler is async and receives a mutable payload. Call:
 *   - `payload.mutate({ ... })` to merge fields into the in-flight write —
 *     subsequent handlers and the data layer see the patched values.
 *   - `payload.abort('reason')` to reject the write — the HTTP response
 *     becomes 422 with code `EXT_HOOK_ABORTED` and the reason in the body.
 *
 * Hooks run sequentially in registration order. Throwing a non-abort error
 * surfaces as 500.
 */
export interface BeforeInsertPayload {
  collection: string;
  data: Record<string, unknown>;
  userId: string;
  abort(reason: string): never;
  mutate(patch: Record<string, unknown>): void;
}

export interface BeforeUpdatePayload {
  collection: string;
  id: string;
  before: Record<string, unknown>;
  patch: Record<string, unknown>;
  userId: string;
  abort(reason: string): never;
  mutate(patch: Record<string, unknown>): void;
}

export interface BeforeDeletePayload {
  collection: string;
  id: string;
  record: Record<string, unknown>;
  userId: string;
  abort(reason: string): never;
}

/**
 * Native scheduled task. Extensions declare these via `ZveltioExtension.schedules()`.
 *
 * Specify exactly ONE timing field:
 *   - `intervalMs`: re-run every N milliseconds.
 *   - `at`: run once a day at `{ hour, minute }` (server's local timezone).
 *   - `cron`: reserved for future cron-expression support; currently logged
 *     as unsupported and the schedule is skipped.
 *
 * Every invocation persists to the `zv_extension_schedule_runs` table with
 * status `running` → (`ok` | `failed` | `dlq`). `failed` rows trigger another
 * attempt up to `retry.maxAttempts`; the final failed attempt is recorded as
 * `dlq` (dead letter — admin can replay manually).
 *
 * Cross-instance: NOT yet coordinated. Multiple engine replicas will each run
 * the same schedule until distributed locking lands.
 */

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export interface ExtensionSchedule<DB = any> {
  /** Stable name, unique within this extension. Used as the persistence key. */
  name: string;
  intervalMs?: number;
  at?: { hour: number; minute: number };
  cron?: string;
  /** Async work to perform. `runId` is the row id in zv_extension_schedule_runs. */
  handler: (ctx: ExtensionContext<DB>, runId: string) => Promise<void>;
  retry?: { maxAttempts?: number; backoffMs?: number };
  /** Reserved — single-engine assumption today. Documented behaviour. */
  singleton?: boolean;
  /**
   * Run once per active tenant where this extension is active, each run inside
   * that tenant's transaction, so a tenant-scoped read sees that tenant's rows. Without it
   * the handler runs once with no tenant in scope, and a table under tenant RLS
   * answers nothing (the root tenant's rows only where the operator set
   * ZVELTIO_FAIL_CLOSED_TENANT=0). A tenant that fails does not stop the
   * others; the run then fails naming it, and a retry runs every tenant again,
   * so the handler must be safe to repeat.
   */
  perTenant?: boolean;
}

/**
 * Spec for a route registered on the engine's global app via
 * `ctx.registerPublicRoute()`. See the `registerPublicRoute` field on
 * `ExtensionContext` for usage guidance.
 */
export interface PublicRouteSpec {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD' | 'ALL';
  /** Absolute path on the global app, e.g. `'/share/:token'`. */
  path: string;
  /** Hono handler — receives the Context, returns a Response (or via c.json). */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  handler: (c: any) => any;
}

/**
 * Mount strategy for the extension's Hono routes (S3-01).
 *
 * - `'global'` (default, legacy): the `register(app, ctx)` callback receives
 *   the engine's global Hono app. Extension owns full URL paths and typically
 *   mounts under `/api/<feature>`. Routes cannot be cleanly de-registered at
 *   runtime — disabling the extension requires an app rebuild.
 *
 * - `'subapp'`: the `register(subApp, ctx)` callback receives a per-extension
 *   Hono instance. The engine mounts it at `/ext/<extension-name>` so the
 *   extension's routes appear under that prefix. Disable/enable is cheap
 *   (next rebuild drops the sub-app); no cross-extension URL collisions.
 *   New extensions should use this. Migrating an existing extension is
 *   lock-step with updating its Studio bundle URL calls.
 */
export type MountStrategy = 'global' | 'subapp';

/** The interface every Zveltio extension must implement. */
/**
 * The interface every Zveltio extension implements.
 *
 * @example Untyped (legacy / new extensions before codegen)
 *   const ext: ZveltioExtension = { ... }
 *
 * @example Typed via codegen (S4-01 + S4-02)
 *   import type { ExtensionSchema as DB } from './.zveltio/db.js';
 *   const ext: ZveltioExtension<DB> = {
 *     async register(app, ctx) {
 *       // ctx.db is retired (ADR 0062 d4): read data through host.collections.
 *     }
 *   };
 */

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export interface ZveltioExtension<DB = any, C extends string = Capability> {
  /** Unique name — must match manifest.json `name` exactly (e.g. `'hr/employees'`). */
  name: string;
  /** Category shown in the marketplace (e.g. `'hr'`, `'finance'`, `'content'`). */
  category: string;
  /**
   * How the engine mounts the extension's routes. Defaults to `'global'` for
   * backward compatibility with existing extensions. New extensions should
   * declare `'subapp'`. See `MountStrategy` for details.
   */
  mountStrategy?: MountStrategy;
  /**
   * Called once when the extension is activated.
   * Register Hono routes, subscribe to events, etc.
   */
  register: (app: Hono, ctx: ExtensionContext<DB, C>) => Promise<void>;
  /** Register custom Studio field types contributed by this extension. */
  registerFieldTypes?: (registry: FieldTypeRegistryAPI) => void;
  /** Return absolute paths to SQL migration files, run in order on first activation. */
  getMigrations?: () => string[];
  /**
   * Return the list of scheduled tasks. Called once after `register()`. The
   * engine's cron runner picks them up and starts polling.
   */
  schedules?: () => ExtensionSchedule<DB>[];
  /**
   * Called when the extension is disabled or the server shuts down.
   * Close database connections, clear timers, etc.
   * Note: Hono routes cannot be de-registered at runtime — they persist until restart.
   */
  cleanup?: () => Promise<void>;
  /**
   * The implementations of the manifest's `actions`, by name — one each, and no
   * more: the engine refuses to load an extension whose two lists differ. The
   * engine serves each at `POST /ext/<name>/actions/<action>`: it checks the
   * declared permission, validates the body against the declared `input`, and
   * runs the function with that body inside the request's transaction. A throw
   * fails the request and rolls back everything the action wrote.
   */
  actions?: Record<string, ExtensionAction>;
  /**
   * The implementations of the manifest's `jobs`, by name — one each, and no
   * more, as for `actions`. An action enqueues one (`ActionHost.enqueue`) inside
   * its request transaction, so a job whose action failed never runs. The engine
   * runs it after that commits, out of any request, in the enqueuing tenant; a
   * throw fails the run, which is retried as the manifest's `retry` says.
   */
  jobs?: Record<string, ExtensionJob>;
  /**
   * The handlers of the manifest's `routes` (ADR 0039), by the name each route
   * gives as `handler` — every one named, and no more: the engine refuses to
   * load an extension whose two lists differ. The engine mounts each declared
   * route under `/ext/<name>` and owns its HTTP layer: authentication (`access`),
   * tenant, body limit, rate limit, path parameters. A path not declared does
   * not exist. Engines from 3.0.0-beta.110; inline (`mountStrategy: 'subapp'`)
   * and worker-isolated alike.
   */
  routes?: Record<string, RouteHandler>;
}

/**
 * A declared route's handler (ADR 0039): the web-standard `Request` in, a
 * `Response` out — no framework object crosses the contract. `request.url` is
 * the URL the caller sent. A throw answers 500 and rolls back what the request
 * wrote, as an uncaught error in any route.
 */
export type RouteHandler = (
  request: Request,
  ctx: RouteHandlerContext,
) => Response | Promise<Response>;

/** What a declared route's handler gets besides the request. */
export interface RouteHandlerContext {
  /** The `:param` segments of the declared path, by name. */
  params: Record<string, string>;
  /** What every extension route has (ADR 0039 decision 4): nothing more. */
  host: DeclaredRouteHost;
}

/**
 * `RouteHost` — the collections as the caller (ADR 0025), stored files as the
 * caller (ADR 0034) — plus `enqueue` (ADR 0018), bound to the request.
 */
export interface DeclaredRouteHost extends RouteHost {
  /**
   * `ctx.internals.enqueue` for this request: queue one of the extension's
   * jobs from a `public` route the job names in `fromPublicRoutes`. Needs
   * `data:system`. On a worker-isolated route from the engine after
   * 3.0.0-beta.134.
   */
  enqueue?: (job: string, input: unknown) => Promise<string>;
  /**
   * No-caller ingress (ADR 0062, amendment 2026-11-28): on a declared `public`
   * route, read the collections this extension declares as the extension
   * itself, an actor with no identity — a webhook reading its signing secret
   * (a `secret` field comes back in plaintext, ADR 0024). Read only: the route
   * writes nothing and enqueues a job that does. Another extension's collection,
   * a write, a `caller` route, or an extension without `data:system` is
   * refused. Every read is audited (`extension.route.read`, ids only). A row
   * rule on a caller value matches no row for it (ADR 0040). Engines after
   * 3.0.0-beta.134, inline and worker-isolated.
   */
  own?: OwnCollections;
  /**
   * Signing in (ADR 0039 decision 7) and directory provisioning (decision 9).
   * Signing in is callable only from a declared `public` route of an extension
   * holding `auth:session`; the directory from a declared route of an extension
   * holding `identity:provision` — a `public` one, or a `caller` one whose
   * caller's author administers the tenant (ADR 0045). Anywhere else each call
   * throws. Engines from 3.0.0-beta.113; the directory from 3.0.0-beta.114;
   * on a worker-isolated route, with the same checks, from the engine after
   * 3.0.0-beta.132.
   */
  identity?: RouteIdentity;
}

/**
 * The one way an extension signs a person in: it says who signed in at its
 * provider, and the engine does the rest. The engine finds or creates the
 * account by `email` under its linking rule, refuses a disabled account, opens
 * the session (ending the person's other sessions once the request commits),
 * writes the audit entry with the provider as actor, and hands back the
 * headers that carry the session. `provider` is one of the ids this extension
 * declares in the manifest's `signInProviders`.
 */
export interface RouteIdentity {
  /**
   * Resolves to the account and the headers to answer with: `Set-Cookie`, and
   * `set-auth-token` for a caller that sent no session cookie. A refusal throws
   * an error whose `code` is `account_disabled` (403), `account_exists` (403: an
   * account for that address exists and this tenant has no claim to it),
   * `not_a_member` (403: this tenant does not admit the person — a withdrawn
   * member, or outside the default tenant an account that is not its member) or
   * `invalid_input` (400), with `status` set; the engine has audited it.
   * Without an approved `auth:session` it throws `capability_required` (403).
   */
  signIn(input: SignInInput): Promise<SignInResult>;
  /**
   * Record a sign-in the provider refused (a wrong password, an assertion that
   * did not validate): the engine writes the failed sign-in's audit entry.
   * `identifier` is what the person gave (a user name), never a secret. The
   * trail keeps only a keyed hash of it (`identifier_hash`), the same for every
   * attempt with that identifier in the tenant, never the value (engines after
   * 3.0.0-beta.134; `reason` is kept as given, so name no person in it).
   */
  signInRefused(input: { provider: string; identifier: string; reason: string }): Promise<void>;
  /*
   * Directory provisioning (ADR 0039 decision 9): a foreign system that manages
   * people — an identity provider speaking SCIM — keeps the accounts it
   * provisioned. The provider is your extension; `subject` is its own id for
   * an account (opaque, at most 1024 characters). Callable from a declared
   * route of an extension holding `identity:provision` (without it, each call
   * throws `capability_required`, 403): a `public` route, which authenticates
   * its caller itself, or a `caller` route (ADR 0045), where the caller's author
   * — the signed-in person, or the person who issued the API key — must
   * administer the running tenant (`admin`), else each call throws
   * `admin_required` (403). An identity provider then authenticates with an
   * engine API key (`zvk_…`) holding `$ext:<your name>`, listed in the
   * manifest's `apiKeyRoutes`. The engine's rules:
   *
   * - you reach only the accounts YOU provisioned, in the tenant the request
   *   runs in — another provider's, another tenant's or an account you did not
   *   create is `no_such_user` (404);
   * - each call is a whole act in the request's transaction, and the engine
   *   writes its audit entry with your extension as the actor;
   * - an existing account is never claimed by naming its e-mail
   *   (`account_exists`, 409).
   *
   * A refusal throws an error whose `code` is one of `no_such_user` (404),
   * `account_exists` / `email_taken` (409), `invalid_input` (400),
   * `user_not_owned` (403: the account is no longer this tenant's alone — a
   * member elsewhere, an instance admin — so its profile is not yours to
   * change), `role_not_allowed` (403: it administers the tenant),
   * `not_in_force` (403: its membership here ended or has not started — it can
   * be read and removed, not changed) or `user_protected` (403), with `status`
   * set. Engines from 3.0.0-beta.114.
   */
  /**
   * Create a NEW account for `email`, make it a `member` of the running tenant
   * and link it to `subject`. `active: false` provisions it as `setActive(false)`
   * would leave it.
   */
  provision?(input: DirectoryProvisionInput): Promise<DirectoryAccount>;
  /** Rename or re-address; only the fields that differ are written. */
  update?(subject: string, patch: { email?: string; name?: string }): Promise<DirectoryAccount>;
  /**
   * `false`: on a single-tenant instance, block sign-in by every method and end
   * the sessions; on a multi-tenant one, end the membership here, and block
   * sign-in only when no tenant is left in force. `true` undoes what your
   * `false` did — never an administrator's block or end date.
   */
  setActive?(subject: string, active: boolean): Promise<DirectoryAccount>;
  /**
   * Remove the account from the running tenant, ending its sessions when no
   * tenant is left in force; the account itself goes when nothing else holds it.
   */
  remove?(subject: string): Promise<void>;
  /** Your accounts in the running tenant, by creation; `limit` 100 by default, at most 1000. */
  list?(query?: { email?: string; limit?: number; offset?: number }): Promise<DirectoryAccount[]>;
  /** One of your accounts, or `null`. */
  get?(subject: string): Promise<DirectoryAccount | null>;
}

export interface DirectoryProvisionInput {
  subject: string;
  email: string;
  name?: string;
  /** Defaults to `true`. */
  active?: boolean;
}

/** An account as `host.identity`'s directory operations return it. */
export interface DirectoryAccount {
  subject: string;
  /** The engine's user id. */
  id: string;
  email: string;
  name: string;
  /** Your last `setActive` AND a membership in force in the running tenant. */
  active: boolean;
  /** ISO-8601, microseconds. */
  createdAt: string;
  updatedAt: string;
}

export interface SignInInput {
  /** A `signInProviders` id of this extension. */
  provider: string;
  /**
   * The person's stable id at the provider (an LDAP DN, a SAML NameID). The
   * audit entry keeps only a keyed hash of it (`subject_hash`), never the value
   * (engines after 3.0.0-beta.134).
   */
  subject: string;
  email: string;
  name?: string;
}

export interface SignInResult {
  user: { id: string; email: string; name: string };
  headers: Headers;
}

/**
 * One action: business logic over the input the engine validated. Returns the
 * response's `result`; throws `ActionRefusal` to answer the caller with a 4xx.
 */
export type ExtensionAction = (input: unknown, host: ActionHost) => Promise<unknown>;

/**
 * How an action reaches data: the data API, as the caller, inside the request's
 * transaction — permissions, RLS, column rules, hooks and audit are the route's.
 * Only the collections the manifest declares for the action: `reads` for
 * `read`/`list`, `writes` for `insert`/`update`/`delete` (which also need
 * `data:write`). `"*"` in either list reaches any collection the caller may
 * read or write, still only as the caller (ADR 0047; consented at install as
 * `collections:any:read` / `collections:any:write`). A refused write throws
 * with the data API's status, and the request fails with it.
 */
export interface ActionHost {
  collections: HostCollections;
  /**
   * The IANA zone "today" means for the request's tenant: the tenant's own
   * setting, else the instance's, else `UTC`. Pair with `todayIn`.
   */
  timezone: string;
  /**
   * Queue one of the jobs this action's manifest entry lists in `enqueues`, with
   * an `input` its schema accepts — anything else throws. Written in the request
   * transaction: the job exists only if the request commits. Needs `data:system`.
   * Resolves to the job's id.
   *
   * `{ files: true }` hands this one job the stored files the user handed the
   * request in `$files` (ADR 0032): it throws when the request carried none, for
   * a second job of the same call, once the action used `host.files`, and in an
   * action run by another action. Only
   * `true`: no form of `enqueue` takes ids. The id it resolves to is also the id
   * of the file the job may `put`. Engines from 3.0.0-beta.109.
   */
  enqueue(job: string, input: unknown, options?: { files?: true }): Promise<string>;
  /**
   * Run an action of an extension this one depends on (ADR 0014). The calling
   * action's manifest entry lists it in `calls` as `<extension>.<action>`; the
   * engine checks the caller holds that action's permission, validates `input`
   * against its schema, and runs it in the same request transaction, its writes
   * carrying the called extension's name. Resolves to what the action returns; a
   * refusal it throws reaches the caller unchanged. An action run this way cannot
   * run another. Absent on engines before 3.0.0-beta.94.
   */
  actions?: {
    run(extension: string, action: string, input: unknown): Promise<unknown>;
  };
  /**
   * The stored files the caller handed this request in `$files` (ADR 0052), as
   * the caller, and nothing else; needs the `files` capability. The grant has
   * one consumer: an action that used `host.files` cannot also `enqueue(…,
   * { files: true })`, and one that did cannot use `host.files`. Every call
   * throws 403 `file_not_granted` when the request carried no `$files`, and in
   * an action run by another action. Absent on engines before 3.0.0-beta.123.
   */
  files?: ActionHostFiles;
  /**
   * The engine's PDF renderer (ADR 0062 step 5); needs the `documents`
   * capability. Resolves to the PDF's bytes and stores nothing: an action that
   * hands them to its caller puts them with `host.files.put` and returns
   * `{ file }` (ADR 0052). The renderer lays out the HTML's text; it fetches
   * nothing. Throws 403 `capability_required` without `documents`, 413 past
   * 5 MB of HTML, 400 on an option it does not know, 502 when the render fails.
   * Absent on engines before 3.0.0-beta.147.
   */
  pdf?: ActionHostPdf;
}

/** The PDF renderer an action reaches through `host.pdf`. */
export interface ActionHostPdf {
  render(html: string, options?: PdfRenderOptions): Promise<Uint8Array>;
}

/** Page settings of `host.pdf.render`; every field optional (A4, portrait, 60 pt). */
export interface PdfRenderOptions {
  pageSize?: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal';
  orientation?: 'portrait' | 'landscape';
  /** Points, 0 to 200. */
  margin?: number;
}

/**
 * An action's stored files: those its request handed it in `$files`, through
 * `/api/storage`'s checks for the same caller, in the request transaction.
 */
export interface ActionHostFiles {
  /**
   * A file of `ActionFiles.read`, with its bytes. Any other id throws 403
   * `file_not_granted`; a handed file the caller can no longer read, 404.
   */
  read(id: string): Promise<HostFile & { bytes: Uint8Array }>;
  /**
   * Store the one file of `ActionFiles.write`: under its name, private, the
   * caller's own upload, counted against their quota. `contentType` is used
   * only when neither the bytes nor the name say what the file is. Its bytes
   * follow the request transaction: a refused action leaves no file. Throws
   * 403 without a write grant, 413 past `maxBytes` or over quota, 409 for a
   * second put.
   *
   * `tenantId` (ADR 0075 decision 9), as `POST /api/storage/upload`'s
   * `tenant_id`: absent or the caller's own unit stores it there, as always;
   * another unit of the caller's write set (`write_scope: "subtree"`) stores it
   * in that unit, counted against its quota, so that unit's rows may own it; any
   * other unit, whoever asks, throws 403 `unit_not_writable` and stores nothing.
   * Engines from 3.0.0-beta.145.
   */
  put(bytes: Uint8Array, options?: { contentType?: string; tenantId?: string }): Promise<HostFile>;
}

/** The data API, through `ActionHost` or `JobHost`, for the collections the manifest declares. */
export interface HostCollections {
  /**
   * The record, or `null` when the caller cannot see one with this id. On a
   * collection this extension owns, its `secret` fields come decrypted (as in
   * `list`); no other read path serves them.
   */
  read(collection: string, id: string): Promise<Record<string, unknown> | null>;
  /** `GET /api/data/:collection`'s body: `{ records, … }`. */
  list(collection: string, query?: DataApiReadQuery): Promise<Record<string, unknown>>;
  insert(collection: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * With `expect`, the update happens only if the row's current value of each
   * listed field is one of the given values — checked on the row locked for the
   * write, so a concurrent update waits and is then tested against the new row.
   * Otherwise it throws with status 409, code `precondition_failed`. Each field
   * must be one the caller can read.
   */
  update(
    collection: string,
    id: string,
    data: Record<string, unknown>,
    options?: { expect?: UpdateExpect },
  ): Promise<Record<string, unknown>>;
  delete(collection: string, id: string): Promise<void>;
  /**
   * `GET /api/data`'s body as the caller: every collection they may read, each
   * with only the fields they may see (a field they read but cannot write is
   * `readonly`), from the same gates the data API runs. Only in an action whose
   * manifest lists `"*"` in `reads`, with the `collections:any:read` consent
   * (ADR 0047); anywhere else — another action, a job, a route — it throws.
   * Absent on engines before 3.0.0-beta.135.
   */
  catalog?(): Promise<{ collections: CatalogCollection[] }>;
}

/** One collection of `HostCollections.catalog`, as `GET /api/data` describes it. */
export interface CatalogCollection {
  name: string;
  display_name: string | null;
  singular_name: string | null;
  icon: string | null;
  fields: CatalogField[];
}

/** One field of a `CatalogCollection`: one the caller may read. */
export interface CatalogField {
  name: string;
  type: string;
  label: string | null;
  description: string | null;
  required: boolean;
  options: unknown;
  readonly?: true;
}

/**
 * A precondition on an update: field name to the values it may currently hold.
 * Values compare as text (`String(value)`), `null` as SQL NULL.
 */
export type UpdateExpect = Record<string, readonly (string | number | boolean | null)[]>;

/** One job: work over the input the engine validated when it was enqueued. */
export type ExtensionJob = (input: unknown, host: JobHost) => Promise<void>;

/**
 * How a job reaches data. A job has no caller: it acts as the extension, with
 * exactly the job's declared `reads` (read) and `writes` (create, update,
 * delete) — the data API's checks, as for an API key holding those scopes — in
 * the tenant it was enqueued in, in a transaction of its own. Rows it writes are
 * authored by the user whose action enqueued it.
 *
 * A worker-isolated extension's jobs run in the engine's job runner (ADR 0022,
 * ADR 0062 d6): a fresh process per run that the kernel lets open no socket,
 * read no file and start no process. `engine/jobs.ts` default-exports them by
 * name and `zveltio extension pack` bundles it as `engine/jobs.js`. The host is
 * the same, each call a message to the engine; nothing else (network, the file
 * system, environment) is reachable. The manifest's `memoryMb` (default 128) and `timeoutSeconds`
 * (default 60; at most 60, or 900 with egress) bound each run there. A job that
 * declares `egress` runs there too, first-party or not.
 */
export interface JobHost {
  collections: HostCollections;
  /** As `ActionHost.timezone`, for the tenant that enqueued the job. */
  timezone: string;
  /**
   * `fetch`, performed by the engine (ADR 0022): only to the authorities the
   * manifest's `egress` lists AND an administrator approved as
   * `egress:<authority>`, on every redirect hop, never to a private address;
   * at most 50 requests a run, 1 MiB up and 5 MiB down each. Each collection
   * call of such a job is its own transaction, so it must retry safely:
   * `expect` on updates, idempotency keys toward the remote. Present in the
   * job runner only (engines from 3.0.0-beta.103).
   */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * The job's egress slots (ADR 0026): `slot(name)` answers the authorities an
   * operator bound to a slot the manifest's `egressSlots` declares, or `[]`
   * while it is unbound — the capability is then off. `fetch` reaches bound
   * authorities as it reaches consented ones; a private address only when the
   * operator marked the binding private, cloud metadata never. Read it each
   * run: an operator may rebind it at any time. Engines from 3.0.0-beta.104.
   *
   * `connect(slot, { host, port, tls })` opens a byte stream to a `host:port`
   * bound to a slot declared `{ name, kind: "tcp" }` (ADR 0026 amendment:
   * IMAP, SMTP). The engine holds the socket and verifies TLS against `host`:
   * `implicit` from the start, `starttls` once the job calls `startTls()`
   * (refused while the server's plaintext is unread), `none` never. `read`
   * answers up to `max` bytes (64 KiB at most), or null once the server
   * closed. A run opens at most 4 streams and moves at most 64 MiB; a stream
   * idle for 60 s is closed. Engines from 3.0.0-beta.109.
   */
  egress?: {
    slot: (name: string) => Promise<string[]>;
    connect?: (slot: string, options: JobTcpOptions) => Promise<JobTcpStream>;
  };
  /**
   * The stored files its user handed it (ADR 0032), and nothing else; needs the
   * `files` capability. A job handed none — enqueued without `files: true`, by
   * a public route, or by an action another action ran — has none.
   * Engines from 3.0.0-beta.109.
   */
  files?: HostFiles;
  /** As `ActionHost.pdf` (ADR 0092). */
  pdf: ActionHostPdf;
  /** For a job that declares `mail` (ADR 0092). */
  mail: JobMail;
}

/** The engine's own mail server, as a job reaches it through `host.mail`. */
export interface JobMail {
  /**
   * Send one plain-text message, from the sender the administrator set; nothing
   * is returned, the server has taken it. Needs `mail: true` on the job and the
   * `mail:send` capability. At most 50 a run. It cannot be undone and the job
   * may be retried, so claim the record with `expect` before sending and write
   * the outcome after. Throws 409 `mail_not_configured` while no server is set,
   * 502 `mail_failed` with the server's answer, 400 and 413 on a bad message.
   */
  send(message: JobMailMessage): Promise<void>;
}

/** What `JobMail.send` sends. */
export interface JobMailMessage {
  /** 1 to 10 bare addresses. */
  to: string[];
  subject: string;
  text: string;
  /** Where an answer goes, since the sender is the engine's. */
  replyTo?: string;
  /** At most 5, and 10 MiB together. */
  attachments?: { filename: string; contentType?: string; content: Uint8Array | string }[];
}

/**
 * `$files`, beside an action's input in `POST /ext/<ext>/actions/<action>`: the
 * stored files the caller hands the job the action enqueues with
 * `{ files: true }` (ADR 0032), or the action's own `host.files` (ADR 0052). The engine takes it out before the input schema
 * and checks it as the caller first: each `read` id one they may read
 * (`/api/storage/:id`, else 404), at most 32; `write.name` an upload type
 * `/api/storage/upload` accepts; `write.maxBytes` at most 32 MiB. A member key
 * also needs `$storage` `read` for `read`, `create` for `write`. Only an HTTP
 * call carries it: `host.actions.run` refuses it with 400.
 */
export interface ActionFiles {
  read?: string[];
  write?: { name: string; maxBytes: number };
}

/**
 * A job's stored files: those its user handed it, checked again as that user on
 * every call (a revoked key, a file trashed or made private since, reads as
 * `null`). A call moves at most 32 MiB and a run 64 MiB, `put` and `get`
 * together; a refusal throws with its status.
 */
export interface HostFiles {
  /**
   * A file of `ActionFiles.read`, with its bytes, or `null` when it is gone or
   * its user may no longer read it. Any other id throws 403 `file_not_granted`.
   */
  get(id: string): Promise<(HostFile & { bytes: Uint8Array }) | null>;
  /**
   * Store the one file of `ActionFiles.write`: under its name, private, recorded
   * as its user's own upload and counted against their quota; Studio serves it
   * at `/api/storage/<id>`. Its id is the job's id, and a retried job's put
   * answers the file an earlier attempt stored. Throws 403 without a write
   * grant, 413 past `maxBytes` or over quota, 409 for a second put.
   */
  put(bytes: Uint8Array): Promise<HostFile>;
  /**
   * Delete the tenant's stored files directly in one folder that are older than
   * `olderThanDays`, whoever uploaded them: what a retention rule does (ADR
   * 0089). Needs `files:expire`, which is not `files`; the job needs no user
   * and no `$files`, so a scheduled one has it. At most 500 a call, oldest
   * first: `more` says to call again. The bytes go once the transaction
   * commits. A record that shows a deleted file keeps its reference. Throws 404
   * `folder_not_found` when the tenant has no such folder.
   */
  expire(rule: ExpireRule): Promise<{ ids: string[]; more: boolean }>;
}

/** What `HostFiles.expire` deletes. */
export interface ExpireRule {
  /** The folder's path from the top, names joined by `/`. Its subfolders are not reached. */
  folder: string;
  /** Whole days since the file was stored, 1 to 36500. */
  olderThanDays: number;
  /** Only files whose name ends in it, without the dot, in any case (`pdf`). */
  extension?: string;
}

/** A stored file, as `HostFiles` describes it. */
export interface HostFile {
  id: string;
  /** The name it was stored under (`original_name`). */
  name: string;
  /** The content type the engine detected from its bytes. */
  contentType: string;
  size: number;
}

/** Where `host.egress.connect` opens a stream (ADR 0026 amendment). */
export interface JobTcpOptions {
  host: string;
  port: number;
  tls: 'implicit' | 'starttls' | 'none';
}

/** A relayed TCP stream; the engine holds the socket. */
export interface JobTcpStream {
  read(max?: number): Promise<Uint8Array | null>;
  write(data: Uint8Array | string): Promise<void>;
  startTls(): Promise<void>;
  close(): Promise<void>;
}

/** `host.own` on a declared `public` route: its own collections, read as the extension. */
export type OwnCollections = Pick<HostCollections, 'read' | 'list'>;

/**
 * How a route reaches data (ADR 0025): `ctx.host(c)`, `c` the route's request
 * context. The collections the manifest declares (`collections`) and those its
 * actions and jobs read or write — `read`/`list` on the readable ones,
 * `insert`/`update`/`delete` on the writable ones. As the request's caller,
 * through the data API: the signed-in user or API key, or on one of the
 * extension's `publicRoutes` the tenant's `public` role, which reads only
 * (ADR 0020). Writes as the caller need `data:write`, and carry no action mark.
 *
 * Inline only: inside `ctx.internals.asSystem(collections, fn)` (needs
 * `data:system`, audited), the collections it names act as the extension
 * instead, as a job does — a key holding just those collections, in the
 * request's transaction and tenant; the others stay the caller's. A
 * worker-isolated route has no `ctx.internals`, so it always acts as its caller.
 *
 * On a collection this extension owns, `read`/`list` add its `secret` fields
 * decrypted, whoever the principal is. Engines from 3.0.0-beta.103.
 */
export interface RouteHost {
  collections: HostCollections;
  /**
   * Stored files as the route's caller (ADR 0034); needs the `files`
   * capability. Engines from 3.0.0-beta.110; on a worker-isolated extension's
   * declared routes, the same, from the engine after 3.0.0-beta.147.
   */
  files?: CallerFiles;
}

/**
 * Stored files as the request's caller: what `/api/storage` would let the same
 * user or API key do (a key needs `$storage` `create` / `delete`), through the
 * same checks, in the request's transaction. A throw from the route rolls back
 * a `put` with its bytes; a `delete`'s bytes go only once the request commits.
 * On one of the extension's `publicRoutes` there is no caller, and every call
 * throws 403. A refusal throws with `/api/storage`'s status.
 */
export interface CallerFiles {
  /**
   * Store `bytes` as a new private file of the caller named `name` (any type;
   * served inline only when it is an inline type, ADR 0033), in `folderId` when
   * given (a folder of the request's tenant, else 404). Counted against the
   * caller's quota (413 over it, or past the `max_upload_size_mb` setting).
   * `tenantId`: the unit it is stored in, as `ActionHostFiles.put` takes it.
   */
  put(
    name: string,
    bytes: Uint8Array,
    options?: { folderId?: string; tenantId?: string },
  ): Promise<HostFile>;
  /**
   * Delete a file the caller uploaded, or any file of the tenant for a tenant
   * admin: 404 for a file they cannot read, 403 for one they can read but not
   * delete.
   */
  delete(id: string): Promise<void>;
}

// ─── Studio extension API (available via window.__zveltio in IIFE bundles) ───

export interface StudioExtensionAPI {
  registerRoute(route: StudioRoute): void;
  registerFieldType(ft: StudioFieldType): void;
  registerAssetPreview(handler: AssetPreviewHandler): void;
  /**
   * Register a component into a named slot in core Studio (S3-03).
   * Slot names are stable strings declared by core (e.g. `dashboard.widgets`,
   * `collections.list.toolbar`). See the developer guide for the full list.
   */
  registerSlot(name: string, contribution: SlotContribution): void;
  /**
   * Drupal-style `hook_form_alter` for Studio forms (S3-02). The hook
   * receives a `form` object with `addField`, `hideField`, `reorder`,
   * `addValidator`. Form IDs are stable strings (e.g. `core:user-edit`,
   * `collection:zvd_contacts:edit`).
   */
  registerFormAlter(formId: string, hook: FormAlterHook): void;
  engineUrl: string;
}

/** S3-03: a single slot contribution. */
export interface SlotContribution {
  /** Svelte component to render. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any;
  /**
   * Lower runs first. Default 100. Two contributions with the same
   * priority render in registration order.
   */
  priority?: number;
  /**
   * Optional predicate. If returns false, the contribution is skipped.
   * `ctx` carries whatever the slot host passes (typically `{ user }`).
   */
  visible?: (ctx: Record<string, unknown>) => boolean;
  /** Optional props passed to the component. */
  props?: Record<string, unknown>;
}

/** S3-02: signature of a form-alter hook. */
export type FormAlterHook = (form: FormAlterAPI, ctx: Record<string, unknown>) => void;

/** S3-02: the surface form-alter hooks operate on. */
export interface FormAlterAPI {
  addField(spec: { after?: string; before?: string; field: FormField }): void;
  hideField(name: string): void;
  reorder(order: string[]): void;
  addValidator(fieldName: string, validator: (value: unknown) => string | null): void;
  readonly fields: ReadonlyArray<FormField>;
}

/** S3-02: minimal form schema shape consumed by alters + renderers. */
export interface FormSchema {
  /** Stable form id; matched by `registerFormAlter`. */
  id: string;
  /** Fields in render order. */
  fields: FormField[];
  /** Free-form metadata renderers may inspect. */
  meta?: Record<string, unknown>;
}

/** S3-02: a single form field as seen by alters. */
export interface FormField {
  name: string;
  type: string;
  label?: string;
  required?: boolean;
  hidden?: boolean;
  options?: Array<string | { value: string; label: string }>;
  validators?: Array<(value: unknown) => string | null>;
  /** Anything else the renderer needs. Renderers + alters share this loosely. */
  [k: string]: unknown;
}

export interface StudioRoute {
  path: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any; // Svelte component
  /** Sidebar label. Optional — when omitted, the route exists for routing
   *  but doesn't surface in the nav (use together with `hidden` for purely
   *  programmatic child routes). */
  label?: string;
  icon?: string;
  /** Sidebar group key. Optional; extensions that don't care about
   *  grouping can leave it off. */
  category?: string;
  children?: StudioRoute[];
  /** Display under a custom heading instead of the default category. Used
   *  by extensions that want a localized group label (e.g. "Trasabilitate"). */
  parent?: string;
  /** Hide from the sidebar even when label is set. Useful for detail
   *  pages (`/items/:id`) that are reachable via in-app navigation. */
  hidden?: boolean;
}

export interface StudioFieldType {
  type: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  editor: () => Promise<{ default: any }>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  display: () => Promise<{ default: any }>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filter?: () => Promise<{ default: any }>;
}

export interface AssetPreviewHandler {
  match: (asset: { url: string; name?: string; mimeType?: string }) => boolean;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any; // Svelte component
}

/**
 * Declare an extension together with the capabilities it uses, so `ctx` is typed
 * by them (roadmap R8). The list must match `permissions` in manifest.json —
 * the manifest is what the engine enforces and an administrator approves;
 * `zveltio extension validate` reports a difference.
 *
 *   export default defineExtension(['secrets'], { name, category, register });
 *
 * Returns the extension unchanged, with the list attached as `capabilities`.
 */
/** `ZveltioExtension`'s own default schema type, without spelling it again. */
type DefaultExtensionDB = ZveltioExtension extends ZveltioExtension<infer D> ? D : never;

export function defineExtension<const C extends readonly Capability[], DB = DefaultExtensionDB>(
  capabilities: C,
  extension: ZveltioExtension<DB, C[number]>,
): ZveltioExtension<DB, C[number]> & { readonly capabilities: C } {
  return Object.assign(extension, { capabilities });
}

export type { Hono };

export * from './capabilities.js';
