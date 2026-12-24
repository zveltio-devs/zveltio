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
import { Hono } from 'hono';
import type { Context } from 'hono';
import { type Database } from '../../db/index.js';
import { auditLog } from '../audit.js';
import {
  checkPermission,
  materializeDefaultGrants,
  registerSensitiveResources,
  actionCollections,
  existingCollections,
} from '../tenancy/index.js';
import type { ServiceDeps } from '../service-registry.js';
import {
  keyAwareCheckPermission,
  registerExtensionPublicRoutes,
} from '../../middleware/extension-auth-gate.js';
import { problemOnError } from '../problem.js';
import type { ZveltioExtension } from '@zveltio/sdk/extension';
import {
  getWorkerHost as _getWorkerHost,
  getWorkerHostIfInitialized,
} from '../worker-extension-host.js';
import type { ExtensionManifest } from './manifest-schema.js';
import { type DeclaredRoute, type RouteSpec } from '../declared-routes.js';
import { registerSignInProviders, routeIdentity } from './sign-in.js';
import { routeDirectory } from './directory.js';
import { callerFilesCall } from './caller-files.js';
import type { ExtensionContext } from './internals.js';
import { gateInternals } from './capabilities.js';
import {
  type CompiledAction,
  compileActions,
  declareEgress,
  mountActions,
  type WorkerContext,
  ownCollections,
  routeCollections,
  routeHost,
} from './actions.js';
import { compileJobs, hostCall, registerJobs, verifiedJobsCode } from './jobs.js';
import type { HostCall } from './job-runner.js';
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
 * Build the per-extension context its actions and route host run in.
 *
 * Every extension is a worker (ADR 0062 step 6), so only what the engine still
 * answers on its behalf is built: the key-aware permission check, the
 * capability-gated internals and the caller-scoped route host.
 */
export function buildRestrictedContext(
  ctx: ExtensionContext,
  extName: string,
  capabilities: readonly string[] = [],
  /** Declared-but-unapproved capabilities — for the denial message only. */
  pendingCapabilities: readonly string[] = [],
  /** What its routes' `host.collections` reaches (`routeCollections`); nothing by default. */
  routes: ReturnType<typeof routeCollections> = routeCollections(null),
): WorkerContext {
  // Capability-gated: each guarded internals member throws unless the
  // manifest declared it. Enforcement sits here, on the HOST side of the
  // boundary.
  const internals = gateInternals(extName, ctx.internals, capabilities, pendingCapabilities);
  return {
    checkPermission: keyAwareCheckPermission(extName, ctx.checkPermission ?? checkPermission),
    internals,
    // ADR 0025: as the caller.
    host: (c) => routeHost(c, extName, routes, internals),
  };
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
async function registerExtensionRoutes(
  extension: ZveltioExtension,
  restrictedCtx: WorkerContext,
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
            return hostCall(restrictedCtx.host(c).collections, call as HostCall, args);
          },
          // ADR 0034: the inline route's own `host.files`, as the request's caller.
          files: (c, member, args) => {
            const files = restrictedCtx.host(c).files;
            if (!files) throw new Error(`${extName}: no route files`);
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
  } else {
    // Every extension runs as a worker (ADR 0062 step 6): an extension with no
    // engine entry has nothing to mount here, and loading one in process is gone.
    throw new Error(
      `Extension "${extName}" has no worker to start; extensions no longer load in process (ADR 0062)`,
    );
  }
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
  /** Optional dependencies `resolveManifest` found not loaded or too old: absent to this one. */
  absentOptional: readonly string[] = [],
  /** The operator key its directory signature verified against (ADR 0056 d1), if any. */
  keyId?: string,
  /** The registry key the archive kept with its files verified against, if any. */
  registryKeyId?: string,
  /** `enforcePublisherTier` verified its tier first-party (level 0 on the runner, ADR 0062 d2). */
  firstParty = false,
): Promise<void> {
  // Every extension is a worker (ADR 0062 d1); `enforcePublisherTier` refused an unbundled one.
  if (manifest?.engine?.bundled !== true) {
    throw new Error(`Extension "${extName}" runs as a worker, which needs a bundled engine entry`);
  }
  // First, so a mismatch refuses the load before anything is granted for it. A
  // worker's are paired in the worker, and run there (ADR 0056).
  const actions = compileActions(extName, manifest, (name) => (input, host) => {
    const workers = getWorkerHostIfInitialized();
    if (!workers) throw new Error(`action ${extName}/${name}: no worker host`);
    return workers.runAction(extName, name, input, host);
  });
  // A worker's module is not imported here: its worker pairs its routes.
  const declaredRoutes: DeclaredRoute[] = [];
  const jobs = compileJobs(
    extName,
    manifest,
    (manifest?.jobs ?? []).length > 0 ? verifiedJobsCode(extDir, manifest) : null,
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
  const workerIsolation = manifest?.engine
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
  const restrictedCtx = buildRestrictedContext(ctx, extName, effective, pending, routes);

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
  // Worker isolation (ADR 0062 d1):
  // delegate register() to WorkerExtensionHost. The worker spawns,
  // re-imports the SAME bundle, and runs register() in its own thread.
  // Migrations + field types + services etc. already ran in this main
  // thread above. Worker is responsible only for serving routes.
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
    // A hot load onto a built matcher keeps the worker and defers its routes.
    if (!(regErr as Error)?.message?.includes('matcher is already built')) throw regErr;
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
    loaded?.permissions ?? [],
    loaded?.pendingCapabilities ?? [],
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
  } catch (err) {
    console.error(`❌ Hot-reload: failed to re-register extension "${name}":`, err);
  }
}
