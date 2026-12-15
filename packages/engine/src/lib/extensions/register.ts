/**
 * Route-registration core for `ExtensionLoader` (H-04 split).
 *
 * Two dense areas of the loader BOTH build a `restrictedCtx` and register an
 * extension's routes: the tail of `loadExtension` (first load) and
 * `reRegisterExtension` (hot-reload rebuild). This module extracts the shared
 * machinery — `buildRestrictedContext()` + `registerExtensionRoutes()` — plus
 * the two orchestrators that use them (`finalizeExtensionLoad`,
 * `reRegisterExtension`), removing the biggest duplication in the loader.
 *
 * The orchestrators need loader state (`modules`, `loaded`, `lastLoadError`,
 * `ctx`, `runExtensionMigrations`). They take the `ExtensionLoader` instance via
 * a TYPE-ONLY import (no runtime cycle); the loader keeps thin delegating
 * methods so call sites are unchanged. Every `console.*` string, error message,
 * branch order, and `this.*` state write is byte-identical to the pre-split
 * inline code — zero behaviour change.
 */

import {
  defaultRuntimePolicy,
  readRuntimePolicy,
  recordValidatedStamp,
  validatedStamp,
  workerRuntime,
} from './runtime-policy.js';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { tenantMiddleware } from '../../middleware/tenant.js';
import type { Context, Next } from 'hono';
import { getDb, type Database } from '../../db/index.js';
import { auditLog } from '../audit.js';
import {
  checkPermission,
  getUserRoles,
  getCurrentTenantTrx,
  poolOrRefusal,
  materializeDefaultGrants,
  registerSensitiveResources,
  describeDenial,
  actionCollections,
  existingCollections,
  applyRowRulePolicy,
  lockRowRules,
} from '../tenancy/index.js';
import {
  announceSchemaChange,
  DDLManager,
  deferIndexBuilds,
  enqueueIndexBuilds,
  type FieldConfig,
  fieldTypeRegistry,
  hasWrittenBy,
  isolateTable,
  ownedStructureRefusal,
  WRITTEN_BY_ACTIONS,
  writtenByNeedsOwner,
} from '../data/index.js';
import { createRestrictedDb, createDeniedAdminDb } from './extension-context.js';
import { engineHandle } from '../engine-handle.js';
import {
  activationMiddlewareFor,
  guardListenerArgs,
  guardExtensionApp,
  guardPublicHandler,
  guardPerTenantScheduleHandler,
  guardScheduleHandler,
} from './activation.js';
import { type ServiceDeps, serviceRegistry } from '../service-registry.js';
import { clearExtensionHealthChecks, registerHealthCheck } from '../health-registry.js';
import { queryAlterRegistry } from '../data/index.js';
import { entityAccessRegistry } from '../tenancy/index.js';
import { cronRunner } from '../runtime/index.js';
import {
  keyAwareCheckPermission,
  registerExtensionPublicRoutes,
  runExtensionRequest,
} from '../../middleware/extension-auth-gate.js';
import { problem, problemOnError } from '../problem.js';
import type {
  DeclaredRouteHost,
  ExtensionSchedule,
  ZveltioExtension,
} from '@zveltio/sdk/extension';
import {
  getWorkerHost as _getWorkerHost,
  getWorkerHostIfInitialized,
} from '../worker-extension-host.js';
import type { ExtensionManifest } from './manifest-schema.js';
import {
  type DeclaredRoute,
  mountDeclaredRoutes,
  pairRouteHandlers,
  type RouteSpec,
} from '../declared-routes.js';
import { registerSignInProviders, routeIdentity } from './sign-in.js';
import { routeDirectory } from './directory.js';
import { callerFilesCall } from './caller-files.js';
import type { ExtensionContext, ExtensionInternals } from './internals.js';
import { gateInternals } from './capabilities.js';
import {
  type CompiledAction,
  compileActions,
  declareEgress,
  forgetActions,
  mountActions,
  ownCollections,
  routeCollections,
  routeHost,
} from './actions.js';
import { runsAsWorker } from './load-phases.js';
import { compileJobs, hostCall, registerJobs, runsInRunner, verifiedJobsCode } from './jobs.js';
import type { HostCall } from './job-runner.js';
import { buildExtensionConfig } from './config.js';
import {
  readApprovedForward,
  declaredCapabilities,
  readGranted,
  refreshForwardApproval,
  forwardMapOf,
  resolveCapabilities,
  resolveForwarded,
} from './consent.js';
import type { ExtensionLoader } from './extension-loader.js';

/**
 * A Hono route-registration method (`app.get`/`post`/…). Used for the dynamic
 * `app[method]` dispatch in `registerPublicRoute`, where the method name is only
 * known at runtime from the extension's spec.
 */
export type HonoRouteFn = (
  path: string,
  // Hono accepts any number of middlewares before the handler; public routes are
  // mounted with `tenantMiddleware` in front of theirs.
  // biome-ignore lint/suspicious/noExplicitAny: Hono's variadic handler signature
  ...handlers: any[]
) => unknown;

// ── Extension table access helpers ───────────────────────────────────────────
// Some extensions access specific core engine tables that fall outside their
// auto-detected `zv_{extname}_*` namespace. Declare those grants here so the
// RestrictedDb proxy allows them through.
export const EXTENSION_TABLE_GRANTS: Record<string, string[]> = {
  'content/drafts': [
    'zv_revisions',
    // Owned by this extension, but still present in the engine's 001_initial
    // from before the feature moved out. See the note below.
  ],
  // ── Tables an extension owns that the engine also declares ──────────────
  //
  // Every case where an extension's migrations and the engine's create the same
  // table. `buildAllowedTables` refuses engine tables by default, so without an
  // entry here those extensions would lose access to their own data. Anything NOT
  // here — `zv_api_keys`, `zv_tenants`, `casbin_rule`, `session`, `user` — stays
  // refused, which is the point.
  //
  // No count is written down, deliberately: two have stood here and both went
  // stale. An entry goes inert the moment the engine stops declaring its table,
  // and a number in a comment cannot follow that.
  //
  // 22 inert names were removed once the engine's baseline stopped declaring
  // them. The rule that made each removal safe, and the one that has to hold for
  // the next: an entry may go only when THAT extension creates THAT table in its
  // own migrations, because then `buildAllowedTables` grants it unaided. Where it
  // does not, the entry is the only thing standing — `content/documents` reads
  // `zv_document_templates`, which `content/document-templates` creates, so its
  // grant stays and is the single cross-extension one left.
  //
  // `check:table-owners` reports which tables the engine still declares; that is
  // the list to check an entry against before deleting it.
  // `zv_document_templates` is created by `content/document-templates`, NOT by
  // the engine — measured against `engineOwnedTables()`, which reads the
  // engine's own migration files; the note that used to say "engine-declared"
  // here was stale. This extension reads the templates it generates documents
  // from. Two of its seven GET routes answered 500 without this, `/templates`
  // among them.
  'content/documents': ['zv_document_templates'],
  // The extension that CREATES that table, now that this map is read in both
  // directions: a table named here is off-limits to every extension not named
  // on it, so the creator has to appear or it loses its own schema. Measured
  // before adding: 18 ALTER statements in its migrations target it, all of
  // which the ownership check refused until this line existed.
  //
  // It needed no entry while the check only protected ENGINE tables, because
  // this one is not one. That is exactly the gap ownership closes.
  'content/document-templates': ['zv_document_templates'],
  'content/media': [
    // Engine-owned, sole creator since the duplicate-creators repair removed
    // the redeclaring CREATEs from both media extensions (2026-09-10). This
    // grant is now the only thing standing between the extension and a
    // refusal on its own quota table.
    'zv_storage_quotas',
    // The media library's own tables. The engine declares them too because the
    // feature started there; the extension is what maintains them now, which
    // its migrations show and the runtime allowlist had already missed.
    'zv_media_files',
    'zv_media_folders',
    'zv_media_tags',
    'zv_media_file_tags',
    // It creates this one; named under `storage/cloud` alone, the migration
    // guard read that as another extension's table and refused the install.
    'zv_media_favorites',
  ],
  'data/import': ['zv_import_logs'],
  // The media library's tables, because `storage/cloud` is the other half of
  // that feature: it serves the bytes and validates the share tokens for files
  // `content/media` owns. All three are engine-declared (`001_initial.sql`,
  // plus `028_media_file_visibility.sql` for shares), so the table guard was
  // right to refuse them and the extension was right to need them — nobody had
  // written the grant.
  //
  // Measured cost of the omission: four of `storage/cloud`'s thirteen GET
  // routes answered 500, including `/files`, which is the extension's main
  // purpose. Shipped, and broken on every install since.
  // `zv_storage_quotas`: engine-owned, sole creator — see the `content/media`
  // entry above. Same story, same repair, same load-bearing grant.
  'storage/cloud': [
    'zv_storage_quotas',
    'zv_media_files',
    'zv_media_folders',
    'zv_media_shares',
    // content/media creates both; trash and file versions read them with raw
    // SQL, which meets the same allowlist since raw SQL is checked.
    'zv_media_versions',
    'zv_media_favorites',
  ],
};

/**
 * Granted tables an extension's database role may SELECT and never write: the
 * engine writes them, after its own check. `zv_validation_rules` is every
 * tenant's schema metadata, and a tenant admin wrote it through `ctx.db`.
 */
export const READ_ONLY_TABLE_GRANTS: readonly string[] = [
  'zv_validation_rules',
  // Instance-wide since 091: writeValidationRuleGroup.
  'zvd_validation_rule_groups',
];

/**
 * Every table the ENGINE creates, read once from its own migration SQL.
 *
 * This is the list an extension must not be able to add itself to. Deriving it
 * from the same files the engine actually applies means it cannot drift: a
 * table added in migration 062 is protected the day it lands, with nothing to
 * remember to update here.
 */
let _engineTables: Set<string> | null = null;
export async function engineOwnedTables(): Promise<Set<string>> {
  if (_engineTables) return _engineTables;
  const tables = new Set<string>();
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?/gi;

  const collect = (content: string): void => {
    re.lastIndex = 0;
    for (const m of content.matchAll(re)) tables.add(m[1].toLowerCase());
  };

  // Source mode reads the .sql files; a compiled binary has no filesystem to
  // read them from and carries them as `EMBEDDED_MIGRATIONS` instead. Same
  // fork the migration runner makes — and getting it wrong here is not
  // cosmetic: the first release built after this landed refused to load ANY
  // extension, because `readdirSync` threw on a directory that does not exist
  // inside the binary and this function fails loud by design.
  const dir = join(import.meta.dir, '..', '..', 'db', 'migrations', 'sql');
  let readFromDisk = false;
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) collect(await Bun.file(join(dir, file)).text());
    readFromDisk = files.length > 0;
  } catch {
    /* not source mode — fall through to the embedded copy */
  }

  if (!readFromDisk) {
    const { EMBEDDED_MIGRATIONS } = await import('../../db/migrations/embedded.js');
    for (const file of Object.keys(EMBEDDED_MIGRATIONS).sort()) {
      collect(EMBEDDED_MIGRATIONS[file] as string);
    }
  }

  if (tables.size === 0) {
    // Fail LOUD rather than open: an empty set would silently restore the
    // self-grant this guard exists to stop.
    throw new Error(
      'Could not determine the engine-owned tables from either the migrations ' +
        'directory or the embedded copy. Refusing to grant extension table access ' +
        'against an empty protected list.',
    );
  }

  _engineTables = tables;
  return tables;
}

/**
 * Tables an extension may reach, auto-detected from its own migrations.
 *
 * The detection is `CREATE TABLE` in files the extension ships, which made the
 * extension the author of its own permissions: a migration containing
 * `CREATE TABLE IF NOT EXISTS zv_api_keys` added `zv_api_keys` to this set and
 * `createRestrictedDb` let it through. The statement does not even have to do
 * anything — `IF NOT EXISTS` against a table the engine already owns is a
 * silent no-op that leaves the grant behind.
 *
 * The clamp is deliberately "not an ENGINE table" rather than "inside the
 * extension's own `zv_<ext>_*` namespace". The namespace rule reads better and
 * is what `assertExtSqlAllowed` enforces for raw SQL, but the installed
 * ecosystem does not follow it: 109 of ~300 extension tables are named for the
 * feature rather than the folder — `workflow/approvals` owns `zv_approval_*`,
 * `geospatial/postgis` owns `zv_geofences`. Those are still the extension's own
 * tables. Rejecting them would break a third of the catalogue to restate a
 * convention, while the thing actually worth refusing is narrower and exact.
 *
 * Reaching an engine table stays possible through `EXTENSION_TABLE_GRANTS`: a
 * short list in this repo, changed by a pull request rather than by the
 * extension asking for itself.
 */
export async function buildAllowedTables(
  migrationPaths: string[],
  extName: string,
): Promise<Set<string>> {
  const engineTables = await engineOwnedTables();
  const granted = new Set((EXTENSION_TABLE_GRANTS[extName] ?? []).map((t) => t.toLowerCase()));
  // The grants SEED the set. They used not to.
  //
  // `granted` was read in exactly one place — the guard below, which suppresses
  // the warning on a `CREATE TABLE` the extension already wrote — and never
  // added to `tables`. So a granted engine table that the extension does not
  // itself CREATE never entered the allowlist, and `createRestrictedDb` refused
  // it: `permitted` is the `zvd_` prefix, or the owned prefix, or
  // `allowedTables.has(...)`, and the grant reached none of the three.
  //
  // Measured over the whole registry: 5 of 18 entries reached the allowlist and
  // 13 did not — and every one of the five is a table the extension also
  // CREATEs, which is why it worked, and why it would have worked without the
  // grant too. The list was doing nothing it was written to do.
  //
  // The comment above has the rule backwards for the same reason: it says an
  // entry may be removed only where the extension does not create the table,
  // because there the entry is "the only thing standing". Those are precisely
  // the inert ones.
  const tables = new Set<string>(granted);
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?/gi;
  for (const p of migrationPaths) {
    try {
      // Comments stripped first. This reads migration files to decide which
      // tables an extension may be granted, and it was reading PROSE: a comment
      // saying `CREATE TABLE IF NOT EXISTS` (backtick-quoted, so no space after
      // EXISTS) made the optional group fail and the capture land on "IF" —
      // whereupon the engine announced it would not grant access to a table
      // called IF. Harmless there, but the same misparse in the other direction
      // would grant on the strength of a sentence.
      const content = (await Bun.file(p).text()).replace(/--[^\n]*/g, '');
      for (const m of content.matchAll(re)) {
        const name = m[1];
        const lower = name.toLowerCase();
        if (engineTables.has(lower) && !granted.has(lower)) {
          console.warn(
            `[extensions] "${extName}" has a CREATE TABLE for ${name} in its migrations, ` +
              `which is an ENGINE table. Not granting access — the statement cannot have ` +
              `created it, and a migration is not a place to award permissions. Add it to ` +
              `EXTENSION_TABLE_GRANTS if the extension genuinely needs it.`,
          );
          continue;
        }
        tables.add(name);
      }
    } catch {
      /* skip unreadable files */
    }
  }
  return tables;
}

/**
 * Build the per-extension `restrictedCtx` handed to `extension.register()`.
 *
 * Shared by first-load (`finalizeExtensionLoad`) and hot-reload
 * (`reRegisterExtension`). The only difference between the two call sites is
 * whether the `registerPublicRoute` escape hatch logs a success line on each
 * mounted route (first-load does, hot-reload does not) — controlled by
 * `logPublicRoute`. Everything else is identical.
 */

/**
 * Unsubscribe callbacks for every event listener an extension registered.
 *
 * `unloadExtension` already tears down services, cron schedules, query alters
 * and auth exemptions — with a comment on the services one saying, in as many
 * words, that hot-reload leaks without it. Event listeners were never given the
 * same treatment, so `ctx.events.on(...)` in an extension's `register()` piled
 * up a fresh listener on every reload: the same handler ran two, then three
 * times for one event.
 *
 * Observed on `compliance/ro/efactura`, whose auto-draft ran three times for a
 * single invoice after two reloads. It looked harmless only because that
 * handler happens to check for an existing row first; a listener that appends,
 * charges or notifies would have done it three times.
 */
const extensionListeners = new Map<string, Array<() => void>>();

/** Drop every listener an extension registered. Called by unloadExtension. */
export function unregisterExtensionListeners(extName: string): number {
  const unsubs = extensionListeners.get(extName) ?? [];
  for (const off of unsubs) {
    try {
      off();
    } catch {
      /* a listener already removed by other means is not a failure */
    }
  }
  extensionListeners.delete(extName);
  return unsubs.length;
}

export function buildRestrictedContext(
  ctx: ExtensionContext,
  extName: string,
  app: Hono,
  allowedTables: Set<string> | undefined,
  logPublicRoute: boolean,
  capabilities: readonly string[] = [],
  /** Declared-but-unapproved capabilities — for the denial message only. */
  pendingCapabilities: readonly string[] = [],
  /** Manifest `dependencies` + `optionalDependencies`: whose services it may read. */
  serviceDeps: ServiceDeps = new Map(),
  /** What its routes' `host.collections` reaches (`routeCollections`); nothing by default. */
  routes: ReturnType<typeof routeCollections> = routeCollections(null),
): ExtensionContext {
  const hasAdminDb = capabilities.includes('db:admin');
  // Drop any health checks this extension registered on a previous load so a
  // hot-reload never leaves a stale probe pointing at unloaded code (H-1.4).
  clearExtensionHealthChecks(extName);
  // Every listener this extension registers is remembered, so unloading it can
  // take them away again — see `extensionListeners`.
  unregisterExtensionListeners(extName);
  //
  // `Object.create`, NOT a spread. Spreading copies own enumerable properties
  // only, and the bus is a class instance whose methods live on the prototype —
  // so `{ ...ctx.events, on }` produced an object with exactly the two methods
  // defined below and nothing else. `ctx.events.emitAsync` became "not a
  // function" for every extension, which is to say every invoice, every record
  // event, every hook. Delegating through the prototype keeps the rest intact
  // and still lets `on` be overridden.
  //
  // Guarded because a context may arrive without a bus at all — the unit tests
  // build one to check route mounting and nothing else. `Object.create(undefined)`
  // throws, where the old spread quietly produced an object carrying the two
  // methods below and no bus behind them, which would have thrown later and
  // further from the cause. No bus in, no bus out.
  const trackedEvents: typeof ctx.events = !ctx.events
    ? ctx.events
    : Object.assign(Object.create(ctx.events), {
        // Signatures borrowed from the bus itself rather than widened to `any`.
        // The wrapper is generic over every event, but it never needs to look
        // inside one — it forwards the arguments untouched and only keeps the
        // unsubscribe function, so `Parameters<…>` says exactly that.
        on: (...args: Parameters<typeof ctx.events.on>) => {
          const off = ctx.events.on(...guardListenerArgs(args, extName, ctx.db));
          const list = extensionListeners.get(extName) ?? [];
          list.push(off);
          extensionListeners.set(extName, list);
          return off;
        },
        onBefore: (...args: Parameters<NonNullable<typeof ctx.events.onBefore>>) => {
          const off = ctx.events.onBefore?.(...guardListenerArgs(args, extName, ctx.db));
          if (typeof off === 'function') {
            const list = extensionListeners.get(extName) ?? [];
            list.push(off);
            extensionListeners.set(extName, list);
          }
          return off;
        },
      });

  const internals = guardTenantTrx(
    gateInternals(extName, ctx.internals, capabilities, pendingCapabilities),
    extName,
    allowedTables,
  );
  return {
    ...ctx,
    events: trackedEvents,
    // H-12: `ctx.db` is now TENANT-SCOPED. It resolves the current request/job
    // tenant transaction (with the RLS GUC set) via the ALS on every query,
    // falling back to the global pool only outside any tenant context
    // (boot/CLI). So an extension can no longer read or write across tenants by
    // reaching for `ctx.db` instead of `reqDb(c)` — the last multi-tenant hole.
    // Refused instead of the pool where the host opened no transaction on
    // purpose (`runAsTenantWithoutTransaction`), and wherever a non-root firm is in scope with no transaction open.
    db: createRestrictedDb(
      () => getCurrentTenantTrx() ?? poolOrRefusal(ctx.db),
      extName,
      allowedTables,
    ),
    // Configuration resolved host-side, so extensions stop reading the engine's
    // whole environment (and stop missing the admin's Studio storage settings).
    config: buildExtensionConfig(extName),
    // Explicit, capability-gated cross-tenant handle (the global pool). Present
    // only when the manifest declares the `db:admin` permission — otherwise any
    // use throws, so the escape hatch is visible at review + install time.
    adminDb: hasAdminDb
      ? createRestrictedDb(ctx.db, extName, allowedTables)
      : createDeniedAdminDb(extName),
    // Per-request tenant-scoped DB (explicit form, when the handler has `c`):
    // the request's tenant transaction wrapped in the same table guard. Without
    // one it refuses: falling back to the pool ran the query as no tenant.
    reqDb: (c: Context) => {
      const trx = c?.get?.('tenantTrx') as Database | null | undefined;
      if (!trx) {
        throw new Error(
          `extension "${extName}": ctx.reqDb(c) has no tenant transaction on this request; ` +
            'use ctx.db, which resolves the tenant wherever there is one',
        );
      }
      return createRestrictedDb(trx, extName, allowedTables);
    },
    checkPermission: keyAwareCheckPermission(extName, ctx.checkPermission ?? checkPermission),
    // So `permissionGate` can tell the person who to ask, instead of naming an
    // internal permission at them. Handed to every extension rather than left
    // for each to reinvent — the refusal is the host's contract with the user,
    // and fifty-seven versions of it is how a product stops feeling like one.
    describeDenial: (resource: string, action: string) =>
      describeDenial(getCurrentTenantTrx() ?? ctx.db, resource, action),
    getUserRoles: ctx.getUserRoles ?? getUserRoles,
    // Always the announcing one: the engine's bootstrap ctx carries the bare
    // `DDLManager`, and `??` handed every extension that, not this.
    DDLManager: engineSqlHelper(announcingDDLManager),
    // Hand each extension a scoped view of the registry so its register()
    // calls are tagged for cleanup on unload, and held — like a worker's at the
    // broker — to its namespace and to the owners its manifest declares.
    services: serviceRegistry.scope(extName, serviceDeps),
    queryAlter: queryAlterRegistry.scope(extName),
    entityAccess: entityAccessRegistry.scope(extName),
    // Subsystem health checks (H-1.4). Namespaced + cleared here so a hot-reload
    // drops the previous registration before the extension re-adds it.
    onHealthCheck: (name, run, opts) => registerHealthCheck(`ext:${extName}:${name}`, run, opts),
    // Escape hatch: extensions on `mountStrategy: 'subapp'` may need a few
    // routes outside the `/ext/<name>/` namespace (public CDN links, dynamic
    // user-deployed endpoints). registerPublicRoute mounts them on the
    // global `app` directly. They disappear on the next rebuild like every
    // other extension route, so disable still works correctly.
    registerPublicRoute: (spec) => {
      const m = (spec.method ?? 'GET').toLowerCase() as Lowercase<typeof spec.method>;
      const fn = (app as unknown as Record<string, HonoRouteFn | undefined>)[m];
      if (typeof fn !== 'function') {
        console.warn(
          `[extension-loader] ${extName} requested unsupported HTTP method "${spec.method}" — skipped`,
        );
        return;
      }
      const handler = guardPublicHandler(spec.handler, extName, ctx.db);
      try {
        // Behind `tenantMiddleware`, like `/api/*` and `/ext/*`.
        //
        // A public route is outside both prefixes by design — an IdP wants
        // `/scim/v2/Users`, not `/ext/auth/scim/...` — and that meant it ran with
        // NO tenant context at all: `ctx.db` falls through to the global pool
        // with `zveltio.current_tenant` unset, and the SCIM tables carry FORCE
        // ROW LEVEL SECURITY. With the GUC unset the policy resolves to the
        // default tenant, so on a correctly-configured (non-superuser) engine
        // role every non-default tenant's SCIM token lookup returned zero rows
        // and answered `401 Invalid bearer token`, permanently and with no
        // diagnostic. On a superuser role the policies were skipped and RLS
        // provided no second layer at all.
        //
        // "Public" here has only ever meant "outside the /ext namespace" and
        // "no session required" — it was never meant to mean "no tenant". When
        // the request cannot name a tenant the middleware falls through exactly
        // as before, so a genuinely tenant-less public route is unaffected.
        //
        // This does not by itself make multi-tenant SCIM work: the bearer token
        // IS the tenant identity, so the token lookup has to happen before a
        // tenant can be resolved from the request. That is the extension's
        // question to answer; this is the engine no longer removing the context
        // when the request does carry one (per-tenant hostname, x-tenant-slug).
        fn.call(
          app,
          spec.path,
          tenantMiddleware,
          // An extension request like `/ext/*`: its `admin` checks are fenced.
          (c: Context, next: Next) =>
            runExtensionRequest(c, ctx.auth, async () => handler(c, next)),
        );
        if (logPublicRoute) {
          console.log(
            `🛣️  Extension "${extName}" registered public route: ${spec.method} ${spec.path}`,
          );
        }
      } catch (err) {
        console.warn(
          `[extension-loader] ${extName} public route ${spec.method} ${spec.path} failed:`,
          (err as Error).message,
        );
      }
    },
    // Capability-gated: each guarded internals member throws unless the
    // manifest declared it. Enforcement sits here, on the HOST side of the
    // boundary — the previous capability policy died because its only live
    // call site was inside the WASM host, so no denial was ever reachable for
    // a JS extension.
    internals,
    // ADR 0025: as the caller, or as the extension inside its `asSystem` calls.
    host: (c) => routeHost(c, extName, routes, internals),
  };
}

/**
 * `ctx.internals.withTenantIsolation` hands its callback the same table guard
 * `ctx.db` has.
 *
 * It handed over the bare transaction: an extension that `ctx.db` refuses on
 * `user`, `account` or any engine table reached all of them through `trx`. The
 * guard is the per-extension one — own namespace, granted tables, collections —
 * so `data/export` (`zvd_export_jobs`) and `data/import` (`zv_import_logs`,
 * granted) keep working.
 */
function guardTenantTrx<T>(
  internals: T,
  extName: string,
  allowedTables: Set<string> | undefined,
): T {
  if (!internals) return internals;
  return new Proxy(internals as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'withTenantIsolation' || typeof value !== 'function') return value;
      return <R>(tenantId: string, fn: (trx: Database) => Promise<R>) =>
        (value as ExtensionInternals['withTenantIsolation'])(tenantId, (trx) =>
          fn(createRestrictedDb(trx, extName, allowedTables)),
        );
    },
  }) as T;
}

/**
 * Mount an extension's routes according to its `mountStrategy` / worker
 * isolation. Shared by first-load and hot-reload.
 *
 * `isolation` is resolved from the manifest on first load and from the
 * persisted `loaded` record on hot-reload. It used to be derived from the
 * manifest alone, and hot-reload passed `manifest = null` — so an extension the
 * publisher-tier gate had deliberately confined to a worker came back inline in
 * the main thread on the next enable/disable, running untrusted third-party
 * code with the engine's own privileges.
 */
/**
 * Give an extension's routers the engine's error handler, since Hono cannot.
 *
 * `app.route(path, sub)` decides whether the parent's error handling applies by
 * comparing `sub.errorHandler` against its own module-level default — an
 * IDENTITY check on a function object. Every extension bundles its own copy of
 * Hono (4.12.28 today, against the engine's 4.13.0), because the compiled Bun
 * binary cannot resolve bare specifiers from a dynamically-imported bundle and
 * so `extension pack` inlines everything. Two copies mean two different default
 * `errorHandler` objects, so that check can NEVER succeed, and Hono takes the
 * other branch: it wraps every route in `compose([], sub.errorHandler)` — the
 * EXTENSION's default handler, which answers a bare 500 and prints the raw
 * error.
 *
 * So no error raised inside any extension has ever reached `problemOnError`.
 * Not the 22P02 → 400 mapping that was written for exactly these routes and
 * unit-tested in isolation; not the engine's error logging either. Two audit
 * rounds read that mapping, agreed it was correct, and it was — it just never
 * ran. `problemNormalizer` re-dressed the 500 into a problem+json envelope
 * afterwards, which is why the response looked handled and only the status
 * betrayed it.
 *
 * Measured, not deduced: `problemOnError` logs when it runs, and for
 * `/api/revisions/not-a-uuid` it does while for `/ext/crm/contacts/not-a-uuid`
 * it does not — same Postgres error underneath. The identity mechanism was then
 * confirmed against a single Hono copy by giving a sub-app any custom handler:
 * the parent's stops applying, exactly as with two copies.
 *
 * Setting `sub.onError(problemOnError)` puts the engine's handler in the branch
 * Hono actually takes. Nested routers keep working: once a router carries this,
 * anything routed INTO it is compared against the extension's own default, that
 * check succeeds within one copy, and the whole tree ends up under this
 * handler.
 *
 * Overriding rather than preserving is safe here and was checked: no extension
 * bundle calls `.onError(` on its own app. If one ever does, this replaces it —
 * which is the right default for a host that owns the error contract, and the
 * extension can still handle errors inside its own handlers.
 */
/**
 * Just enough of a router to mount it and hand it an error handler. Typed
 * structurally rather than as `Hono`, because the object an extension passes
 * comes from its own bundled copy and is not this module's `Hono` class.
 */
interface MountableApp {
  onError?: (handler: typeof problemOnError) => unknown;
}

function propagateErrorHandler(target: Hono): () => void {
  const original = target.route.bind(target);
  type RouteFn = typeof original;
  const patched = ((path: string, sub: MountableApp) => {
    try {
      sub?.onError?.(problemOnError);
    } catch {
      /* not Hono-shaped — mounting it is the caller's problem, not ours */
    }
    return original(path, sub as Parameters<RouteFn>[1]);
  }) as RouteFn;

  (target as unknown as { route: RouteFn }).route = patched;
  return () => {
    (target as unknown as { route: RouteFn }).route = original;
  };
}

async function registerExtensionRoutes(
  extension: ZveltioExtension,
  restrictedCtx: ExtensionContext,
  app: Hono,
  extName: string,
  isolation: {
    entry: string;
    extDir: string;
    /** Its manifest `routes` (ADR 0039): the worker pairs and mounts them. */
    routes?: RouteSpec[];
    /** The operator key its directory signature verified against (ADR 0056 d1). */
    keyId?: string;
    /** The registry key its kept archive signature verified against (level 2). */
    registryKeyId?: string;
    /** That registry signature's catalogue tier is first-party: level 0 (ADR 0062 d2). */
    firstParty?: boolean;
  } | null,
  db: Database,
  actions: ReadonlyMap<string, CompiledAction> = new Map(),
  declaredRoutes: readonly DeclaredRoute[] = [],
): Promise<void> {
  const mountStrategy = extension.mountStrategy ?? 'global';
  if (isolation) {
    const host = _getWorkerHost(app);
    // Stop first: this runs on hot-reload as well as first load, and `start`
    // refuses to spawn a second worker for the same extension. Carrying the
    // isolation decision across a reload without this turned a silent downgrade
    // to inline into a hard failure — the throw aborted re-registration, so the
    // extension's routes were never mounted and every /ext/<name>/* request
    // 404'd after an enable or disable. `stop` is a no-op when nothing is
    // running, so first load is unaffected. The proxy routes are re-mounted by
    // the new worker, and the old ones are unmounted by stop().
    await host.stop(extName);
    // Its routes' `forwardCredentials` are the extension's own claim; its
    // worker gets the caller's credentials only on what an operator approved.
    // Unreadable approval is no approval.
    const declaredForwardCredentials = forwardMapOf(isolation.routes);
    const { effective: forwardCredentials, pending } = resolveForwarded(
      declaredForwardCredentials,
      await readApprovedForward(db, extName).catch(() => null),
    );
    if (pending.length > 0) {
      console.warn(
        `   ⚠  ${extName}: credential forwarding not approved (${pending.join(', ')}) — its ` +
          `worker receives no caller credentials until an administrator approves them ` +
          `(POST /api/marketplace/${extName}/approve-forward-credentials).`,
      );
    }
    try {
      await host.start(
        extName,
        isolation.extDir,
        isolation.entry,
        // Its declared model, and the answers to its `host` calls from this same inline context.
        {
          forwardCredentials,
          declaredForwardCredentials,
          declaredRoutes: isolation.routes ?? [],
          // ADR 0056: the worker runs them; the engine mounts and decides them, as inline.
          actions: [...actions.keys()],
          mountActions: (sub) => {
            const own = new Hono();
            own.onError(problemOnError);
            mountActions(own, extName, actions, restrictedCtx);
            sub.route('/', own);
          },
          collections: (c, call, args) => {
            if (!restrictedCtx.host) throw new Error(`${extName}: no route host`);
            return hostCall(restrictedCtx.host(c).collections, call as HostCall, args);
          },
          // ADR 0034: the inline route's own `host.files`, as the request's caller.
          files: (c, member, args) => {
            const files = restrictedCtx.host?.(c).files;
            if (!files) throw new Error(`${extName}: no route host`);
            return callerFilesCall(files, member, args);
          },
          identity: (c, access, call, args) =>
            identityCall(c as Context, extName, access, call, args),
          own: (c, access, call, args) =>
            hostCall(ownCollections(c, extName, access), call as HostCall, args),
          enqueue: (c, job, input) => {
            if (!restrictedCtx.internals.enqueue) {
              throw new Error('enqueue is not available to this extension');
            }
            return restrictedCtx.internals.enqueue(c, job, input);
          },
          keyId: isolation.keyId,
          registryKeyId: isolation.registryKeyId,
          firstParty: isolation.firstParty,
          // ADR 0062 d3: the operator's choice; unreadable at load is the default.
          runtime: workerRuntime(
            await readRuntimePolicy(db, extName).catch(() => defaultRuntimePolicy(extName)),
          ),
          readRuntime: async () => workerRuntime(await readRuntimePolicy(db, extName)),
          validated: {
            has: async (stamp) => (await validatedStamp(db, extName)) === stamp,
            record: (stamp) => recordValidatedStamp(db, extName, stamp),
          },
        },
      );
    } finally {
      // A change made while the worker spawned found none running and was
      // skipped: read again now that one runs, in its queue, so a withdrawal
      // wins. Also when `start` threw after registering it (a hot load onto an
      // app whose matcher is built keeps the worker and defers the routes).
      if (host.isRunning(extName)) await refreshForwardApproval(db, [extName]);
    }
  } else if (mountStrategy === 'subapp') {
    const subApp = new Hono();
    subApp.onError(problemOnError);
    // On the sub-app itself, not on `/ext/<name>` in the parent, so it holds
    // wherever the sub-app ends up mounted.
    subApp.use('*', activationMiddlewareFor(extName, db));
    // Before `register`, so the extension's own middleware never runs for them.
    mountActions(subApp, extName, actions, restrictedCtx);
    mountDeclaredRoutes(subApp, declaredRoutes, (c, r) =>
      declaredRouteHost(c, restrictedCtx, extName, r.access),
    );
    const restore = propagateErrorHandler(subApp);
    try {
      await extension.register(subApp, restrictedCtx);
      app.route(`/ext/${extName}`, subApp);
    } catch (err) {
      // Not mounted, so not served to a dependent's `host.actions.run` either.
      forgetActions(extName);
      throw err;
    } finally {
      restore();
    }
  } else {
    // The engine's own app is the target here, so the patch is removed as soon
    // as this extension has registered — a later caller must not inherit it.
    const restore = propagateErrorHandler(app);
    try {
      // `mountStrategy: 'global'` hands over the ENGINE'S OWN app, and the
      // extension picks its own paths — so the gate goes on the handle, not on
      // a prefix. Every handler registered through it is wrapped.
      await extension.register(guardExtensionApp(app, extName, db), restrictedCtx);
    } finally {
      restore();
    }
  }
}

/**
 * An inline extension's declared routes, paired with its handlers (ADR 0039).
 * On the sub-app, like actions: a `global` one has none to mount them on ahead
 * of its own middleware.
 */
function inlineRoutes(
  extName: string,
  manifest: ExtensionManifest | null,
  extension: ZveltioExtension,
): DeclaredRoute[] {
  const declared = manifest?.routes ?? [];
  if (declared.length === 0 && Object.keys(extension.routes ?? {}).length === 0) return [];
  const refuse = (why: string): never => {
    throw new Error(`Extension "${extName}": ${why}`);
  };
  if (extension.mountStrategy !== 'subapp') refuse("declared routes need mountStrategy 'subapp'");
  return pairRouteHandlers(declared, extension.routes, refuse);
}

/**
 * A declared route's `host` (ADR 0039 decision 4): the route host every
 * extension route has (ADR 0025, ADR 0034), `ctx.internals.enqueue` bound to
 * the request (ADR 0018), gated as that member is, signing in (decision 7),
 * which answers on a public route of an `auth:session` holder only, and the
 * directory (decision 9), on a route of an `identity:provision` holder: a public
 * one, or a caller one whose caller's author administers the tenant (ADR 0045).
 */
function declaredRouteHost(
  c: Context,
  ctx: ExtensionContext,
  extName: string,
  access: string | undefined,
): DeclaredRouteHost {
  if (!ctx.host) throw new Error('no route host');
  return {
    ...ctx.host(c),
    enqueue: (job, input) => {
      if (!ctx.internals.enqueue) throw new Error('enqueue is not available to this extension');
      return ctx.internals.enqueue(c, job, input);
    },
    // ADR 0062 no-caller ingress: its own collections, read as the extension, on a public route.
    own: ownCollections(c, extName, access),
    identity: declaredRouteIdentity(c, extName, access),
  };
}

/** A declared route's `host.identity`, inline or in a worker: its manifest `access` decides. */
function declaredRouteIdentity(c: Context, extName: string, access: string | undefined) {
  return {
    ...routeIdentity(c, extName, access ?? 'caller'),
    ...routeDirectory(c, extName, access ?? 'caller'),
  };
}

/** The `host.identity` members a worker's route may call: the inline route's. */
const IDENTITY_MEMBERS = new Set([
  'signIn',
  'signInRefused',
  'provision',
  'update',
  'setActive',
  'remove',
  'list',
  'get',
]);

/**
 * One `host.identity` call of a worker-isolated declared route: answered by the
 * same `host.identity` an inline route with that manifest `access` gets, with
 * its checks. `signIn`'s headers cross the channel as their entries.
 */
async function identityCall(
  c: Context,
  extName: string,
  access: string | undefined,
  call: string,
  args: unknown[],
): Promise<unknown> {
  if (!IDENTITY_MEMBERS.has(call)) throw new Error(`unknown host.identity call "${call}"`);
  const identity = declaredRouteIdentity(c, extName, access) as unknown as Record<
    string,
    (...a: unknown[]) => Promise<unknown>
  >;
  const result = await identity[call]!(...args);
  if (call !== 'signIn') return result;
  const { user, headers } = result as { user: unknown; headers: Headers };
  return { user, headers: [...headers] };
}

/**
 * Gate one extension schedule.
 *
 * `cron-runner.ts` calls `schedule.handler(ctx, runId)` once, with no firm in
 * scope, so there is nobody to ask the per-firm question — see
 * `isExtensionActiveAnywhere`. All this can enforce is that a schedule
 * belonging to an extension no firm has turned on does not run. A schedule
 * declaring `perTenant: true` is run once per firm instead, and asked per firm.
 *
 * The handler gets THIS extension's restricted context, not the runner's. The
 * runner holds one base context for everybody — the raw pool and the ungated
 * internals — and handed it to every handler, so a schedule of an extension
 * declaring nothing could read `"user"`, decrypt secrets and enter any tenant:
 * all that `buildRestrictedContext` withholds from the same extension's routes.
 */
function guardedSchedule(
  s: ExtensionSchedule,
  extName: string,
  db: Database,
  restrictedCtx: ExtensionContext,
): ExtensionSchedule {
  const handler = (s as { handler?: unknown }).handler;
  if (typeof handler !== 'function') return s;
  // A schedule runs after the app is built; it cannot add routes.
  const ctx: ExtensionContext = {
    ...restrictedCtx,
    registerPublicRoute: () => {
      console.warn(`[cron-runner] ${extName}: schedules cannot register public routes — no-op`);
    },
  };
  const run = (_runnerCtx: unknown, runId: string) =>
    (handler as ExtensionSchedule['handler'])(ctx, runId);
  const guard = s.perTenant === true ? guardPerTenantScheduleHandler : guardScheduleHandler;
  return { ...s, handler: guard(run, extName, db) } as ExtensionSchedule;
}

/**
 * The register-core of `loadExtension`, run after the module is imported,
 * migrations + field types are done, and the allowed-tables set is built:
 * build `restrictedCtx`, register routes (worker/subapp/global with the
 * matcher-already-built swallow), register cron schedules, capture the loaded
 * entry + cleanup, and write the success audit log.
 *
 * Kept together so the state writes (`loader.modules` was already set by the
 * caller; here `loader.loaded`) happen in the same order with the same values
 * as the pre-split inline code.
 */
export async function finalizeExtensionLoad(
  loader: ExtensionLoader,
  extension: ZveltioExtension,
  extName: string,
  extDir: string,
  app: Hono,
  ctx: ExtensionContext,
  manifest: ExtensionManifest | null,
  allowedTables: Set<string>,
  /** Optional dependencies `resolveManifest` found not loaded or too old: absent to this one. */
  absentOptional: readonly string[] = [],
  /** The operator key its directory signature verified against (ADR 0056 d1), if any. */
  keyId?: string,
  /** The registry key the archive kept with its files verified against, if any. */
  registryKeyId?: string,
  /** `enforcePublisherTier` verified its tier first-party (level 0 on the runner, ADR 0062 d2). */
  firstParty = false,
): Promise<void> {
  // ADR 0062 d1: where it runs is the engine's choice, never its manifest's.
  const worker = runsAsWorker(extName, manifest, keyId);
  // `enforcePublisherTier` refused it already; never half a worker, half inline.
  if (worker && manifest?.engine?.bundled !== true) {
    throw new Error(`Extension "${extName}" runs as a worker, which needs a bundled engine entry`);
  }
  // First, so a mismatch refuses the load before anything is granted for it. A
  // worker's are paired in the worker, and run there (ADR 0056).
  const actions = compileActions(
    extName,
    manifest,
    extension,
    worker
      ? (name) => (input, host) => {
          const workers = getWorkerHostIfInitialized();
          if (!workers) throw new Error(`action ${extName}/${name}: no worker host`);
          return workers.runAction(extName, name, input, host);
        }
      : undefined,
  );
  // A worker-isolated module is not imported here: its worker pairs its routes.
  const declaredRoutes = worker ? [] : inlineRoutes(extName, manifest, extension);
  const jobs = compileJobs(
    extName,
    manifest,
    extension,
    worker,
    (manifest?.jobs ?? []).some((j) => runsInRunner(j, worker))
      ? verifiedJobsCode(extDir, manifest)
      : null,
  );
  // What the manifest DECLARES is only a request. What an administrator
  // consented to is what the gate enforces — otherwise an extension widens its
  // own power by shipping a new manifest, and the contract means nothing on the
  // one path that matters (update). See consent.ts.
  // With its jobs' `egress:<authority>` (ADR 0022), consented like any other.
  const declared = declaredCapabilities(manifest);
  declareEgress(extName, manifest);
  const granted = await readGranted(ctx.db, extName).catch(() => null);
  const { effective, pending, grandfathered } = resolveCapabilities(declared, granted);
  if (pending.length > 0) {
    console.warn(
      `🔒 Extension "${extName}" requests capabilities that were never approved: ` +
        `${pending.join(', ')}. It is running WITHOUT them — approve at ` +
        `POST /api/marketplace/${extName}/approve-capabilities to grant.`,
    );
  }

  // The resources this extension guards, and which of them are confidential.
  //
  // Both halves were documented and neither was wired. `registerSensitiveResources`
  // was exported with a comment saying "extensions may add their own" and had no
  // caller anywhere outside its own test — so a third-party extension holding
  // medical records or disciplinary files had no way to say so, and the only
  // route was editing the engine's source. And the CI gate that requires
  // `manifest.resources` tells authors that "grants for a resource are created
  // from this declaration", which nothing read at runtime: an extension arriving
  // after migration 034 got no default grants at all, so under deny-by-default
  // every one of its routes answered 403 to everyone but an administrator.
  //
  // Sensitive first, then materialize, because the order decides the outcome:
  // `materializeDefaultGrants` skips what `isSensitiveResource` withholds, and
  // doing it the other way round would hand out read access to exactly the data
  // the extension asked to keep closed.
  // Replaced, empty or not: the version loading now decides, one that drops a name drops it.
  registerSensitiveResources(extName, manifest?.sensitiveResources ?? []);
  // And the collections its actions are gated on (extension model v3), once they exist:
  // one created later gets `execute` from `DDLManager.createCollection`.
  const gatedCollections = manifest ? actionCollections(manifest) : [];
  const declaredResources = manifest?.resources ?? [];
  if (declaredResources.length > 0 || gatedCollections.length > 0) {
    try {
      // A rule names an existing object (migration 116): a v1 resource that is
      // no collection gets none.
      const targets = await existingCollections(ctx.db, [
        ...declaredResources,
        ...gatedCollections,
      ]);
      const written = await materializeDefaultGrants(ctx.db, targets, {
        extension: true,
      });
      if (written > 0) {
        console.log(`   🔑 ${extName}: default access granted on ${written} permission(s)`);
      }
    } catch (err) {
      console.warn(
        `   ⚠  ${extName}: could not grant default access to its resources — ` +
          `they stay administrator-only until the boot reconcile grants them:`,
        (err as Error).message,
      );
    }
  }

  // Pass a RestrictedDb proxy — extensions cannot query zv_* system tables.
  // Also inject the full public API (checkPermission, auth, DDLManager…) and
  // ctx.internals.* so extensions never have to relative-import engine modules.
  const dependencies = (manifest?.dependencies ?? []).map((d) => d.name);
  // An optional dependency not loaded, or too old to use, is declared but absent:
  // its services read as unregistered to this extension, inline and through the
  // broker alike. lifecycle.ts keeps the map current as dependencies load and unload.
  const serviceDeps: ServiceDeps = new Map([
    ...dependencies.map((d): [string, boolean] => [d, true]),
    ...(manifest?.optionalDependencies ?? []).map((d): [string, boolean] => [
      d.name,
      !absentOptional.includes(d.name),
    ]),
  ]);
  const workerIsolation =
    worker && manifest?.engine
      ? {
          entry: manifest.engine.entry,
          extDir,
          routes: manifest.routes,
          keyId,
          registryKeyId,
          firstParty,
        }
      : undefined;
  const routes = routeCollections(manifest);
  const restrictedCtx = buildRestrictedContext(
    ctx,
    extName,
    app,
    allowedTables,
    true,
    effective,
    pending,
    serviceDeps,
    routes,
  );

  // Register routes — if the live app's Hono matcher is already built (happens
  // after the first request during hot-load), swallow that specific error and
  // still mark the extension as loaded. triggerReload() will rebuild a fresh
  // Hono app where routes register correctly.
  //
  // S3-01: extensions with `mountStrategy: 'subapp'` get a fresh per-extension
  // Hono instance; the engine mounts it at `/ext/<name>`. Disable simply
  // drops the sub-app on the next app rebuild — no orphan routes.
  // The default 'global' path remains unchanged for backward compatibility.
  //
  // C-minimal worker isolation (`runsAsWorker`, ADR 0062 d1):
  // delegate register() to WorkerExtensionHost. The worker spawns,
  // re-imports the SAME bundle, and runs register() in its own thread.
  // Migrations + field types + services etc. already ran in this main
  // thread above. Worker is responsible only for serving routes.
  let routeRegistrationDeferred = false;
  try {
    await registerExtensionRoutes(
      extension,
      restrictedCtx,
      app,
      extName,
      workerIsolation ?? null,
      ctx.db,
      actions,
      declaredRoutes,
    );
  } catch (regErr: unknown) {
    if ((regErr as Error)?.message?.includes('matcher is already built')) {
      routeRegistrationDeferred = true;
    } else {
      throw regErr;
    }
  }

  // Register native schedules. Failure here is non-fatal — log and
  // continue so the extension is otherwise functional.
  if (typeof extension.schedules === 'function') {
    try {
      const schedules = extension.schedules() ?? [];
      for (const s of schedules) {
        cronRunner.register(
          extName,
          guardedSchedule(s as ExtensionSchedule, extName, ctx.db, restrictedCtx),
        );
      }
      if (schedules.length > 0) {
        console.log(`⏰ Extension "${extName}" registered ${schedules.length} schedule(s)`);
      }
    } catch (err) {
      console.warn(
        `[cron-runner] failed to read schedules() for "${extName}":`,
        (err as Error).message,
      );
    }
  }

  // Register the extension's declared public routes with the `/ext/*` auth gate.
  // Anything NOT listed here is fail-closed (401 for anonymous callers) — see
  // middleware/extension-auth-gate.ts.
  // And the declared routes, each with its access (ADR 0039); `publicRoutes` is deprecated.
  const publicRoutes = manifest?.publicRoutes ?? [];
  if (publicRoutes.length > 0) {
    console.warn(
      `[extensions] "${extName}" declares publicRoutes, deprecated by ADR 0039: declare each in "routes" with access "public".`,
    );
  }
  const apiKeyRoutes = (manifest as { apiKeyRoutes?: string[] } | null)?.apiKeyRoutes ?? [];
  const manifestRoutes = manifest?.routes ?? [];
  registerExtensionPublicRoutes(
    extName,
    publicRoutes,
    apiKeyRoutes,
    actions.values(),
    manifestRoutes,
  );
  registerSignInProviders(extName, manifest?.signInProviders ?? []);

  // With the effective capabilities: an unapproved `data:system` runs no job.
  registerJobs(extName, jobs, effective);
  loader.loaded.set(extName, {
    name: extName,
    version: manifest?.version,
    cleanup:
      typeof extension.cleanup === 'function' ? extension.cleanup.bind(extension) : undefined,
    registeredRoutes: true,
    allowedTables,
    // The EFFECTIVE set, so a hot-reload re-asserts consent rather than
    // quietly re-reading the manifest and granting what it asks for.
    permissions: effective,
    declaredCapabilities: [...declared],
    pendingCapabilities: pending,
    capabilitiesGrandfathered: grandfathered,
    publicRoutes,
    apiKeyRoutes,
    workerIsolation,
    serviceDeps,
    actions,
    declaredRoutes,
    manifestRoutes,
    routes,
  });
  // A refusal from an earlier attempt no longer describes this extension.
  loader.lastLoadError.delete(extName);
  console.log(`🔌 Extension loaded: ${extName}`);

  // Audit trail — record successful load. No userId: system events
  // are tracked by event type, and 'system' is not a user id.
  auditLog(ctx.db, {
    type: 'extension.loaded',
    tenantId: null,
    resourceId: extName,
    resourceType: 'extension',
    metadata: { version: extension.name, actor: 'system' },
  }).catch((err: Error) => {
    console.error('[extension-loader] audit log failed:', err.message);
  });
}

/**
 * Re-register a loaded extension's routes onto a fresh Hono app.
 * Used by buildHonoApp() during hot-reload — does NOT re-run migrations or npm installs.
 * Safe to call multiple times: only registers routes, no side effects.
 */
export async function reRegisterExtension(
  loader: ExtensionLoader,
  name: string,
  app: Hono,
): Promise<void> {
  const extension = loader.modules.get(name);
  if (!extension || !loader.ctx) return;

  const loaded = loader.loaded.get(name);
  // Re-assert the public-route allowlist on hot-reload (the registry is process
  // -global, but this keeps it correct if the module map was rebuilt).
  registerExtensionPublicRoutes(
    name,
    loaded?.publicRoutes ?? [],
    loaded?.apiKeyRoutes ?? [],
    loaded?.actions?.values(),
    loaded?.manifestRoutes,
  );
  const restrictedCtx = buildRestrictedContext(
    loader.ctx,
    name,
    app,
    loaded?.allowedTables,
    false,
    loaded?.permissions ?? [],
    loaded?.pendingCapabilities ?? [],
    loaded?.serviceDeps,
    loaded?.routes,
  );

  try {
    // Carry the first-load isolation decision across the reload, so a
    // worker-confined extension is served by its worker rather than quietly
    // re-registered inline. The module is the one the worker already runs
    // (only a load replaces it), so a running worker is kept, not respawned.
    const kept = loaded?.workerIsolation ? _getWorkerHost(app).remount(name) : false;
    if (!kept) {
      await registerExtensionRoutes(
        extension,
        restrictedCtx,
        app,
        name,
        loaded?.workerIsolation ?? null,
        loader.ctx.db,
        loaded?.actions,
        loaded?.declaredRoutes,
      );
    }

    // Re-register schedules on hot-reload. unregisterAll is idempotent and
    // we want the new definitions to win.
    cronRunner.unregisterAll(name);
    if (typeof extension.schedules === 'function') {
      try {
        for (const s of extension.schedules() ?? []) {
          cronRunner.register(
            name,
            guardedSchedule(s as ExtensionSchedule, name, loader.ctx.db, restrictedCtx),
          );
        }
      } catch (err) {
        console.warn(
          `[cron-runner] schedules() threw on hot-reload of "${name}":`,
          (err as Error).message,
        );
      }
    }
  } catch (err) {
    console.error(`❌ Hot-reload: failed to re-register extension "${name}":`, err);
  }
}

/**
 * A helper whose every SQL statement is the ENGINE's, handed the engine's view
 * of whatever handle the extension passes.
 *
 * `ctx.DDLManager.createCollection(ctx.db, …)` reads `information_schema`,
 * writes `zvd_collections` and creates the search trigger's function — raw SQL
 * that `ctx.db` refuses from an extension, and that DDLManager has always run.
 * The table names it touches are its own (`getTableName` puts every collection
 * under `zvd_`), so it is trusted whole. A helper that runs a statement on a
 * table the EXTENSION names (`internals.dynamicInsert`) is not wrapped here; it
 * unwraps only its own metadata read.
 */
function engineSqlHelper<T extends object>(helper: T): T {
  return new Proxy(helper, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) =>
        (value as (...a: unknown[]) => unknown).apply(target, args.map(engineHandle));
    },
  });
}

/**
 * Run a schema change an extension asked for on the pool, as the engine,
 * whatever handle it passed — the way the DDL queue runs it.
 *
 * Not on the request transaction: there its role is `zveltio_rls`, which owns
 * no table and may not CREATE (42501), or with no such role the engine's, where
 * CREATE INDEX CONCURRENTLY refuses a transaction block (25001) — so the two
 * modes failed differently. Committed before it returns, so the extension's
 * next `ctx.db` statement in the request sees the change and its grants
 * (ai-alchemist creates a collection and fills it).
 *
 * A CONCURRENTLY build on an existing table would wait on that open request,
 * which is waiting on it; with one open those go to the DDL queue
 * (`enqueueIndexBuilds`), recorded before the request goes on, so neither its
 * rollback nor a crash leaves the committed column unindexed. A unique key
 * cannot wait that way, and `refuseDdl` refuses it (`buildsUniqueKey`).
 */
async function onEnginePool<T>(
  run: (pool: Database) => Promise<T>,
  { alters = [], refs = [] }: Touches = {},
): Promise<T> {
  const pool = getDb();
  const trx = getCurrentTenantTrx();
  if (!trx) return run(pool);
  await refuseOwnLock(trx, alters, refs);
  const { result, indexes } = await deferIndexBuilds(() => run(pool));
  if (indexes.length > 0) await enqueueIndexBuilds(pool, indexes);
  return result;
}

/** Tables a mutation ALTERs or DROPs, and tables it adds a foreign key to. */
interface Touches {
  alters?: string[];
  refs?: string[];
}

/**
 * Refuse, at once, a schema change on a table this request already locked.
 *
 * The change runs on another connection, so it waits on the request's own lock
 * — any lock, for an ALTER or DROP; a write lock, for a foreign key's
 * ShareRowExclusive on the referenced table — until the 2 s lock_timeout, and
 * then a 503 told the client to retry what can never succeed. One catalog read
 * on the request's backend, only when a request transaction is open.
 */
async function refuseOwnLock(trx: Database, alters: string[], refs: string[]): Promise<void> {
  if (alters.length + refs.length === 0) return;
  const oid = (t: string) => sql`to_regclass(format('public.%I', ${t}::text))`;
  const none = sql`NULL::oid`;
  const held = await sql<{ t: string }>`
    SELECT DISTINCT c.relname::text AS t FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
     WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.granted
       AND (l.relation IN (${alters.length ? sql.join(alters.map(oid)) : none})
            OR (l.relation IN (${refs.length ? sql.join(refs.map(oid)) : none})
                AND l.mode NOT IN ('AccessShareLock', 'RowShareLock')))`.execute(trx);
  if (held.rows.length === 0) return;
  throw problem(
    'schema_change_after_write',
    409,
    `This request already used ${held.rows.map((r) => `"${r.t}"`).join(', ')}, so a schema ` +
      'change on it would wait on the request itself. Make the schema change before touching ' +
      'the table in the request, or in a separate request.',
  );
}

/** What each `POOL_ONLY` mutation locks, from its arguments after the handle. */
const POOL_ONLY_TOUCHES: Partial<Record<(typeof POOL_ONLY)[number], (a: unknown[]) => Touches>> = {
  applyRelationFK: (a) => ({ alters: [String(a[0])], refs: [String(a[2])] }),
  createJunctionTable: (a) => ({
    refs: [DDLManager.getTableName(String(a[0])), DDLManager.getTableName(String(a[1]))],
  }),
  dropJunctionTable: (a) => ({ alters: [String(a[0])] }),
  addUniqueKey: (a) => ({ alters: [String(a[0])] }),
  refreshSearchTrigger: (a) => ({ alters: [DDLManager.getTableName(String(a[0]))] }),
};
const collection = (name: string): Touches => ({ alters: [DDLManager.getTableName(name)] });

/** `DDLManager` statics that change nothing: an extension calls them as they are. */
const DDL_READS = new Set([
  'getTableName',
  'invalidateCache',
  'tableExists',
  'isEngineJunction',
  'getTableDependents',
  'reservedName',
  'getRelations',
  'getCollections',
  'getCollection',
  'previewCollection',
  'columnNames',
  'introspectTable',
  // Rebuilds engine-owned search triggers from the fields each collection stores.
  'reconcileSearchTriggers',
]);

const bare = (t: unknown) => String(t).replace(/^zvd_/, '');

/**
 * The collections each mutating static acts on, from its arguments. A mutator
 * missing here is refused outright, so a static added later is closed until
 * someone names what it touches.
 */
const DDL_TOUCHES: Record<string, (a: unknown[]) => Promise<string[]> | string[]> = {
  createCollection: (a) => [(a[1] as { name: string }).name],
  registerMetadata: (a) => [(a[1] as { name: string }).name],
  updateCollectionMetadata: (a) => [String(a[1])],
  addField: (a) => [String(a[1])],
  removeField: (a) => [String(a[1])],
  setFieldKeys: (a) => [String(a[1])],
  dropFieldRules: (a) => [String(a[1])],
  dropCollection: (a) => [String(a[1])],
  dropInTransaction: (a) => [String(a[1])],
  forgetDroppedCollection: (a) => [String(a[0])],
  forgetFieldRules: (a) => [String(a[0])],
  grantDefaults: (a) => [String(a[1])],
  syncFieldsFromDB: (a) => [String(a[1])],
  refreshSearchTrigger: (a) => [String(a[1])],
  registerRelation: (a) => {
    const r = a[1] as { source_collection: string; target_collection: string };
    return [r.source_collection, r.target_collection];
  },
  applyRelationFK: (a) => [bare(a[1]), bare(a[3])],
  createJunctionTable: (a) => [String(a[1]), String(a[2])],
  dropJunctionTable: async (a) =>
    (
      await getDb()
        .selectFrom('zvd_relations')
        .select(['source_collection', 'target_collection'])
        .where('junction_table', '=', String(a[1]))
        .execute()
    ).flatMap((r) => [r.source_collection, r.target_collection]),
  addUniqueKey: (a) => [bare(a[1])],
  setTenantUniqueKey: (a) => [bare(a[1])],
};

/**
 * `ctx.DDLManager` never changes a collection an extension declares — those
 * change only with the extension's files (owned structure) — nor sets or strips
 * a `writtenBy` flag, which every write path reads. A refusal is the data
 * API's problem: 409 `written_by_actions` for a flag, else 409 `owned_structure`.
 */
async function refuseDdl(method: string, args: unknown[]): Promise<void> {
  const touches = DDL_TOUCHES[method];
  if (!touches) throw problem('ddl_unavailable', 403, `ctx.DDLManager.${method} is not offered`);
  if (getCurrentTenantTrx() && buildsUniqueKey(method, args)) {
    throw problem(
      'unique_key_in_request',
      409,
      'A unique key is not built inside an open request: built online it would wait on the ' +
        'request, and built in the request the table would refuse writes for the whole build. ' +
        "Declare the field in the collection's file, or add it where no request is open.",
    );
  }
  // What the call would write: a definition, a field or a fields list.
  const def = method === 'createCollection' || method === 'registerMetadata' ? args[1] : undefined;
  const field = method === 'addField' ? (args[2] as { writtenBy?: unknown }) : undefined;
  const meta = method === 'updateCollectionMetadata' ? (args[2] as object) : undefined;
  if (
    (def && hasWrittenBy(def)) ||
    field?.writtenBy !== undefined ||
    (meta && hasWrittenBy(meta))
  ) {
    throw problem(WRITTEN_BY_ACTIONS, 409, writtenByNeedsOwner(String(args[1])));
  }
  for (const name of await touches(args)) {
    if (hasWrittenBy(await DDLManager.getCollection(getDb(), name))) {
      throw problem(WRITTEN_BY_ACTIONS, 409, writtenByNeedsOwner(name));
    }
  }
  const owned = await ownedStructureRefusal(getDb(), await touches(args));
  if (owned) throw problem('owned_structure', 409, owned.message);
}

/**
 * Whether a `DDLManager` call builds a unique key on a table that exists
 * (extension-api v2 entry 8). Online (`CREATE UNIQUE INDEX CONCURRENTLY`, DR-37)
 * the build waits for every older transaction, the open request's included, so
 * inside one it can only be built under the table's lock; after the commit it
 * comes too late, the field already published and writable and the request
 * already answered. A table `createCollection` creates is empty, keys and all.
 */
function buildsUniqueKey(method: string, a: unknown[]): boolean {
  const field = a[2] as Pick<FieldConfig, 'name' | 'type' | 'unique'> | undefined;
  switch (method) {
    case 'addField':
    case 'addUniqueKey':
      return !!field && fieldTypeRegistry.getUniqueKeyDDL(field) !== null;
    case 'setFieldKeys':
      return field?.unique === true && Array.isArray(a[3]) && a[3].includes('unique');
    case 'setTenantUniqueKey':
      return a[3] === true;
    default:
      return false;
  }
}

/** Every static of `base` but the reads, behind `refuseDdl`. */
function guardDdl(base: typeof DDLManager): typeof DDLManager {
  const guarded = Object.create(base) as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(DDLManager)) {
    const fn = (base as unknown as Record<string, unknown>)[name];
    if (typeof fn !== 'function' || DDL_READS.has(name)) continue;
    guarded[name] = async (...args: unknown[]) => {
      await refuseDdl(name, args);
      return (fn as (...a: unknown[]) => unknown).apply(base, args);
    };
  }
  return guarded as unknown as typeof DDLManager;
}

type AfterDb<F> = F extends (db: Database, ...rest: infer R) => unknown ? R : never;

/** The mutations that need nothing beyond `onEnginePool`. */
const POOL_ONLY = [
  'syncFieldsFromDB',
  'registerRelation',
  'applyRelationFK',
  'createJunctionTable',
  'dropJunctionTable',
  'addUniqueKey',
  'refreshSearchTrigger',
  'reconcileSearchTriggers',
] as const;

/**
 * `DDLManager` as extensions receive it: every mutation runs through
 * `onEnginePool`, and the ones that change a collection tell the schema
 * watchers (`$schema`) as the host's own routes and the DDL queue do — after
 * the request's commit when there is one.
 */
export const announcingDDLManager: typeof DDLManager = guardDdl(
  Object.assign(
    Object.create(DDLManager),
    Object.fromEntries(
      POOL_ONLY.map((name) => [
        name,
        (_db: Database, ...rest: unknown[]) =>
          onEnginePool(
            (pool) =>
              (DDLManager[name] as (...a: unknown[]) => Promise<unknown>).call(
                DDLManager,
                pool,
                ...rest,
              ),
            POOL_ONLY_TOUCHES[name]?.(rest),
          ),
      ]),
    ),
    {
      async createCollection(_db: Database, ...[def]: AfterDb<typeof DDLManager.createCollection>) {
        // Tenant RLS and the narrow roles' grants commit with the table, before
        // the extension fills it; a table that cannot be isolated is not created.
        await onEnginePool((pool) => DDLManager.createCollection(pool, def));
        announceSchemaChange(def.name, 'create');
      },
      async registerMetadata(_db: Database, ...[def]: AfterDb<typeof DDLManager.registerMetadata>) {
        // The registry row and what a created collection's table is under commit
        // together: a `*` rule reaches a registered collection only, and a table
        // the extension made has no tenant policy, grant check or seal of the
        // engine's. Refused, the adoption is too.
        await onEnginePool(
          (pool) =>
            pool.transaction().execute(async (trx) => {
              // First: a rule writer listing the collections now would miss this one.
              await lockRowRules(trx, 'shared');
              await DDLManager.registerMetadata(trx, def);
              if (await DDLManager.tableExists(trx, def.name)) {
                await isolateTable(trx, DDLManager.getTableName(def.name), def.fields);
              }
              await applyRowRulePolicy(trx, def.name);
            }),
          collection(def.name),
        );
        DDLManager.invalidateCache(def.name);
        // A table the extension adopts gets what `createCollection` gives one it
        // creates, not nothing until the next boot's reconcile.
        await DDLManager.grantDefaults(getDb(), def.name);
      },
      async dropCollection(_db: Database, ...rest: AfterDb<typeof DDLManager.dropCollection>) {
        await onEnginePool((pool) => DDLManager.dropCollection(pool, ...rest), collection(rest[0]));
        announceSchemaChange(rest[0], 'drop');
      },
      async updateCollectionMetadata(
        _db: Database,
        ...rest: AfterDb<typeof DDLManager.updateCollectionMetadata>
      ) {
        await onEnginePool(
          (pool) => DDLManager.updateCollectionMetadata(pool, ...rest),
          collection(rest[0]),
        );
        announceSchemaChange(rest[0], 'alter');
      },
      async addField(_db: Database, ...rest: AfterDb<typeof DDLManager.addField>) {
        await onEnginePool((pool) => DDLManager.addField(pool, ...rest), collection(rest[0]));
        announceSchemaChange(rest[0], 'alter');
      },
      async removeField(_db: Database, ...rest: AfterDb<typeof DDLManager.removeField>) {
        await onEnginePool((pool) => DDLManager.removeField(pool, ...rest), collection(rest[0]));
        announceSchemaChange(rest[0], 'alter');
      },
    },
  ),
);
