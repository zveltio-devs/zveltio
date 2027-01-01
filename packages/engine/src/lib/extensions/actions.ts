/**
 * Extension actions (RFC v3 "Actions"): synchronous business logic the engine
 * serves at `POST /ext/<name>/actions/<action>`.
 *
 * The manifest declares each one — a permission, a JSON Schema input, the
 * collections it reads and writes — and the module implements it. The engine
 * owns everything around the function: the caller's Casbin check, the input
 * validation, the data path (`ActionHost.collections`, the data API as the
 * caller), the request transaction it runs in, and the audit row.
 */

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { sql } from 'kysely';
import type {
  ActionHost,
  CatalogCollection,
  DataApiReadQuery,
  ExtensionAction,
  HostCollections,
  RefusalStatus,
  RouteHost,
  UpdateExpect,
} from '@zveltio/sdk/extension';
import type { DataApiAnswer } from './host-types.js';
import { getDb } from '../../db/index.js';
import { auditLog } from '../audit.js';
import { auditLogRetried } from '../audit-retry.js';
import { type FieldError, problem, ProblemException, toFieldErrors } from '../problem.js';
import { egressAllows } from '../edge-functions/egress.js';
import {
  declaredCapabilities,
  declaredSlots,
  EGRESS_PREFIX,
  readGranted,
  slotBindings,
} from './consent.js';
import {
  asGatePrincipal,
  gateAdmitsAction,
  gatePrincipal,
  keyAwareCheckPermission,
  publicRouteRequest,
} from '../../middleware/extension-auth-gate.js';
import { afterRequestSettles } from '../../middleware/tenant.js';
import type { ExtensionManifest } from './manifest-schema.js';
import { capabilityDenied, holdsCapability } from './capabilities.js';
import { ANY_COLLECTION } from '../manifest-capabilities.js';
import {
  actionWrites,
  catalogAsCaller,
  type ExtensionContext,
  type ExtensionInternals,
} from './internals.js';
import { enqueueJob, extensionPrincipal, hostCall, jobData } from './jobs.js';
import { admitFileGrant, type FileGrant } from './file-grants.js';
import { callerFiles, grantedFiles, type HandedFiles } from './caller-files.js';
import {
  asIdentityOn,
  checkPermission,
  DEFAULT_TENANT_ID,
  effectiveTimeZone,
  encodeApiKeyScopes,
  beforeRequestTransactionEnds,
  getCurrentTenantTrx,
  isRoleSubject,
  issuerRowIdentity,
  keyIssuerRowActor,
  rowActor,
  runAfterCommitJob,
} from '../tenancy/index.js';
import { activeForRequest } from './activation.js';
import { withSavepoint } from '../savepoint.js';
import { asEngineRole } from '../role-window.js';
import {
  DDLManager,
  decryptField,
  isApiKeyPrincipal,
  normalizeFields,
  type RequestUser,
} from '../data/index.js';
import { generatePDFAsync } from '../pdf-queue.js';
import type { Database } from '../../db/index.js';
import type { GatePrincipal } from '../../middleware/extension-auth-gate.js';

export interface CompiledAction {
  name: string;
  permission: { resource: string; action: string };
  input: z.ZodType;
  /** `input` as the manifest declares it (JSON Schema), for `GET /api/actions`. */
  inputSchema: Record<string, unknown>;
  reads: ReadonlySet<string>;
  writes: ReadonlySet<string>;
  /** The jobs `ActionHost.enqueue` may queue. */
  enqueues: ReadonlySet<string>;
  /** The other extensions' actions `ActionHost.actions.run` may run, as `<extension>.<action>`. */
  calls: ReadonlySet<string>;
  run: ExtensionAction;
}

/** A declared input JSON Schema as zod; refuses one zod cannot use. */
export function compileInput(
  kind: 'action' | 'job',
  d: { name: string; input: Record<string, unknown> },
  refuse: (why: string) => never,
): z.ZodType {
  try {
    return z.fromJSONSchema(d.input as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    return refuse(
      `${kind} "${d.name}": input is not a usable JSON Schema (${(err as Error).message})`,
    );
  }
}

/**
 * Compile the manifest's actions, each input schema. Every extension is a
 * worker (ADR 0056, ADR 0062): its module is not imported here, the worker
 * pairs the implementations, and each action's `run` is `worker(name)`, which
 * runs it there.
 */
export function compileActions(
  extName: string,
  manifest: ExtensionManifest | null,
  worker: (action: string) => ExtensionAction,
): Map<string, CompiledAction> {
  const declared = manifest?.actions ?? [];
  const out = new Map<string, CompiledAction>();
  if (declared.length === 0) return out;
  const refuse = (why: string): never => {
    throw new Error(`Extension "${extName}": ${why}`);
  };
  const paired = declared.map((d) => ({
    declared: d,
    input: compileInput('action', d, refuse),
    run: worker(d.name),
  }));
  for (const { declared: a, input, run } of paired) {
    out.set(a.name, {
      name: a.name,
      permission: a.permission,
      input,
      inputSchema: a.input,
      reads: new Set(a.reads),
      writes: new Set(a.writes),
      enqueues: new Set(a.enqueues),
      calls: new Set(a.calls),
      run,
    });
  }
  return out;
}

/**
 * Mount the actions route. Call BEFORE the extension's own `register()`: Hono
 * runs handlers in registration order, so a `use('*')` the extension adds later
 * never sees an action request, and cannot answer for one or rewrite it.
 */
export function mountActions(
  sub: Hono,
  extName: string,
  actions: ReadonlyMap<string, CompiledAction>,
  ctx: WorkerContext,
): void {
  served.delete(extName);
  if (actions.size === 0) return;
  served.set(extName, { actions, ctx });
  sub.post('/actions/:name', async (c) => {
    const def = actions.get(c.req.param('name'));
    if (!def) return c.json({ error: 'Not found' }, 404);
    // Who the gate admitted, recorded before any extension code ran — never `c.get('user')`.
    const p = gatePrincipal(c);
    if (!p) return c.json({ error: 'Unauthorized', code: 'EXT_AUTH_REQUIRED' }, 401);
    // Without the request transaction each write would commit on its own, and a
    // throw half-way would keep the first half.
    if (!p.trx) throw new Error(`action ${extName}/${def.name}: this request holds no transaction`);
    if (!(await mayRunAction(p.user, extName, def))) {
      const { resource, action } = def.permission;
      return c.json({ error: 'Forbidden', code: 'permission_required', resource, action }, 403);
    }
    // `$files` is the engine's (ADR 0032): the stored files the caller hands a
    // job, taken out before the input schema sees the body.
    const body: unknown = await c.req.json().catch(() => undefined);
    const handed = hasFiles(body) ? body.$files : undefined;
    const parsed = def.input.safeParse(hasFiles(body) ? withoutFiles(body) : body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'Invalid input',
          code: 'invalid_input',
          errors: toFieldErrors(parsed.error.issues),
        },
        400,
      );
    }
    // As the caller, before the action's code runs.
    const grant = hasFiles(body)
      ? await admitFileGrant(p.trx, p.user, p.tenantId ?? DEFAULT_TENANT_ID, handed)
      : undefined;
    auditAction(c, p, extName, def.name, undefined, grant);
    let result: unknown;
    try {
      const files = grant && { grant, readBytes: 0 };
      result = await def.run(
        parsed.data,
        await actionHost(c, p, p.trx, extName, def, ctx, true, files),
      );
    } catch (err) {
      throw refusalProblem(err) ?? err;
    }
    await refuseForeignRedirect(extName, result);
    return c.json({ result: result ?? null });
  });
}

/**
 * ADR 0061 decision 1: a `{ "redirect": <URL> }` result sends the caller's
 * browser to an https host the operator named for this extension (its consented
 * `egress:<authority>` or a slot binding), nowhere else. Otherwise the request
 * fails and rolls back: an extension cannot use the engine's origin as an open
 * redirect.
 */
async function refuseForeignRedirect(extName: string, result: unknown): Promise<void> {
  if (typeof result !== 'object' || result === null || !Object.hasOwn(result, 'redirect')) return;
  const target = (result as { redirect: unknown }).redirect;
  // ponytail: a second pool connection while the request holds its transaction,
  // only for a redirect result (an OAuth start); the consent as recorded now,
  // as a job's fetch reads it (ADR 0023 d4).
  const granted = (await readGranted(getDb(), extName)) ?? [];
  if (!redirectAllowed(granted, declaredEgress.get(extName), target)) {
    throw problem(
      'redirect_not_allowed',
      502,
      `action of "${extName}" redirects to a URL that is not https on a host the operator named for it`,
    );
  }
}

/** Each loaded extension's declared egress: consent outside it is dropped, as for a job. */
const declaredEgress = new Map<string, { authorities: Set<string>; slots: Set<string> }>();

/** Record `manifest`'s declared egress authorities and slots, at load. */
export function declareEgress(extName: string, manifest: unknown): void {
  declaredEgress.set(extName, {
    authorities: new Set(declaredCapabilities(manifest).filter((c) => c.startsWith(EGRESS_PREFIX))),
    slots: declaredSlots(manifest),
  });
}

/**
 * Whether `target` is an https URL, no credentials, on an authority the operator
 * named for the extension: a consented, still declared `egress:<authority>`, or
 * the binding of a declared slot.
 */
export function redirectAllowed(
  granted: readonly string[],
  declared: { authorities: Set<string>; slots: Set<string> } | undefined,
  target: unknown,
): boolean {
  if (!declared || typeof target !== 'string' || !URL.canParse(target)) return false;
  const url = new URL(target);
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const hosts = [
    ...granted.filter((c) => declared.authorities.has(c)).map((c) => c.slice(EGRESS_PREFIX.length)),
    ...[...slotBindings(granted, declared.slots).values()].flatMap((b) => b.authorities),
  ];
  return egressAllows(hosts, url);
}

/** What an extension's actions and route host run on: the engine's answers, nothing else. */
export type WorkerContext = Pick<ExtensionContext, 'internals'> & {
  host: (c: unknown) => RouteHost;
};

/**
 * Each loaded extension's actions, with the context they run in, for
 * `ActionHost.actions.run`. Kept by `mountActions`, dropped by `forgetActions` on unload.
 */
const served = new Map<
  string,
  { actions: ReadonlyMap<string, CompiledAction>; ctx: WorkerContext }
>();

export function forgetActions(extName: string): void {
  served.delete(extName);
}

/**
 * May `user` run `extName`'s action `def`: the extension gate admits them to its
 * route (for a key, `$ext:<extName>` for the action's permission action or naming
 * the action, `actionKeyActions`) and `keyAwareCheckPermission` grants
 * `def.permission` to them (for a key, to its issuer). THE one answer — the
 * action route, a called action and `GET /api/actions` all ask this, so the list
 * cannot drift from what the route admits (ADR 0029).
 */
export async function mayRunAction(
  user: RequestUser,
  extName: string,
  def: Pick<CompiledAction, 'name' | 'permission'>,
): Promise<boolean> {
  if (!gateAdmitsAction(extName, def.name, user)) return false;
  const { resource, action } = def.permission;
  // An `admin` grant needs a person's step-up window; a flow's role is nobody.
  if (resource === 'admin' && isRoleSubject(user.id)) return false;
  // A key's scope was the gate's answer, so a key naming the action passes
  // without the permission action; what is left is its issuer's permission now,
  // as `keyAwareCheckPermission` asks it — a key never exceeds its issuer.
  const who = isApiKeyPrincipal(user) ? user.authorUserId : user.id;
  const granted =
    !!who && (await keyAwareCheckPermission(extName, checkPermission)(who, resource, action));
  // On the route, `fenceAdminGrant` throws first: an `admin` grant needs a
  // session's step-up window, which a key never has. Off it, refuse the key here.
  return granted && !(resource === 'admin' && isApiKeyPrincipal(user));
}

/** `GET /api/actions` (ADR 0029): the actions `user` may run, of the extensions active for `c`'s tenant. */
export async function listRunnableActions(
  c: Context,
  user: RequestUser,
  db: Database,
): Promise<{ extension: string; name: string; input: Record<string, unknown> }[]> {
  const out: { extension: string; name: string; input: Record<string, unknown> }[] = [];
  for (const [extension, { actions }] of served) {
    // A switched-off extension answers 404 on the route, as one never installed.
    if (!(await activeForRequest(c, extension, db))) continue;
    for (const def of actions.values()) {
      if (await mayRunAction(user, extension, def)) {
        out.push({ extension, name: def.name, input: def.inputSchema });
      }
    }
  }
  return out;
}

/** After the transaction ends, on the pool: a failure rolls back the request's own writes, and the row recording it must survive that. */
function auditAction(
  c: Context,
  p: GatePrincipal,
  extName: string,
  action: string,
  /** A called action's own failure, which its caller may have caught. */
  threw: () => boolean = () => false,
  /** The stored files the caller handed it (ADR 0032). */
  files?: FileGrant,
): void {
  afterRequestSettles(c, () =>
    auditLog(getDb(), {
      type: 'extension.action.executed',
      userId: p.user.id,
      resourceType: 'extension_action',
      resourceId: `${extName}:${action}`,
      metadata: {
        extension: extName,
        action,
        outcome: c.res.status < 400 && !threw() ? 'success' : 'failure',
        status: c.res.status,
        ...(files ? { files: { read: files.read, write: files.write?.name ?? null } } : {}),
      },
      tenantId: p.tenantId,
    }),
  );
}

/**
 * The host `def` runs with. `mayCall`: the action was called over HTTP, so it may
 * run the actions its manifest lists in `calls` — one level deep, which is all
 * ADR 0014 needs; a called action that calls again throws. `files`: the
 * request's `$files`, for one `enqueue` (ADR 0032) or the action's own
 * `host.files` (ADR 0052), not both; a called action has none.
 */
async function actionHost(
  c: Context,
  p: GatePrincipal,
  trx: NonNullable<GatePrincipal['trx']>,
  extName: string,
  def: CompiledAction,
  ctx: WorkerContext,
  mayCall: boolean,
  files?: HandedFiles,
): Promise<ActionHost> {
  const noGrant = mayCall
    ? 'the request carried no $files'
    : 'it was run by another action, which hands it no files';
  return {
    // On the request's transaction, not the pool: a second connection taken
    // while this one is held is how the engine stands still at c = DB_POOL_MAX.
    timezone: await effectiveTimeZone(trx, p.tenantId),
    collections: hostCollections(
      `action "${def.name}"`,
      def,
      absentIsMissing(callerData(c, ctx.internals, extName), trx, def.reads),
      secretReveal(trx, p.tenantId, extName),
      // ADR 0047: `"*"` only here, where `callerData` is the data API as the
      // caller and nothing else — not on a route's host, nor a job's.
      (kind) => {
        if (!holdsCapability(extName, ANY_COLLECTION[kind])) {
          throw new Error(
            `action "${def.name}" lists "*" in ${kind}, which needs the consent ` +
              `"${ANY_COLLECTION[kind]}": no administrator has approved it ` +
              `(POST /api/marketplace/${extName}/approve-capabilities)`,
          );
        }
      },
    ),
    enqueue: async (job, input, options) => {
      const refuse = (why: string): never => {
        throw new Error(`action "${def.name}" could not enqueue job "${job}": ${why}`);
      };
      const o = options as Record<string, unknown> | undefined;
      const valid =
        o === undefined ||
        (typeof o === 'object' &&
          o !== null &&
          Object.keys(o).every((k) => k === 'files') &&
          (o.files === undefined || o.files === true));
      if (!valid) refuse('its options are { files: true }; no form of enqueue takes file ids');
      if (o?.files !== true) return enqueueJob(extName, p, def, job, input);
      if (!files) refuse(noGrant);
      // Taken before the await: two enqueues in flight cannot both receive it.
      if (files!.to === 'job') refuse("the request's $files already went to another job");
      if (files!.to === 'action') refuse("the action already used the request's $files itself");
      files!.to = 'job';
      return enqueueJob(extName, p, def, job, input, files!.grant);
    },
    // ADR 0052: the request's `$files`, as the caller; the grant's one consumer.
    files: grantedFiles(c, extName, files, noGrant),
    pdf: hostPdf(extName),
    actions: {
      run: async (extension, action, input) => {
        const call = `${extension}.${action}`;
        if (!mayCall || !def.calls.has(call)) {
          throw new Error(
            mayCall
              ? `action "${def.name}" ran "${call}", which its manifest does not list in calls`
              : `action "${def.name}" was itself run by another action, and cannot run "${call}"`,
          );
        }
        return callAction(c, p, trx, extension, action, input, false);
      },
    },
  };
}

/**
 * Run `extension`'s `action` for the caller, checked as its route checks it: for
 * another action (`ActionHost.actions.run`), or for a flow's role.
 */
async function callAction(
  c: Context,
  p: GatePrincipal,
  trx: NonNullable<GatePrincipal['trx']>,
  extension: string,
  action: string,
  input: unknown,
  mayCall: boolean,
): Promise<unknown> {
  // An absent or switched-off extension answers as the HTTP route does: not found.
  const call = `${extension}.${action}`;
  const target = served.get(extension);
  const called = target?.actions.get(action);
  if (!target || !called || !(await activeForRequest(c, extension, getDb()))) {
    throw problem('not_found', 404, `No action "${call}" is available.`);
  }
  // The same checks as `POST /ext/<extension>/actions/<action>`, for the same
  // caller, through the called extension's own context.
  const { resource, action: verb } = called.permission;
  if (!(await mayRunAction(p.user, extension, called))) {
    throw problem(
      'permission_required',
      403,
      `Running "${call}" needs "${verb}" on "${resource}".`,
    );
  }
  // Only the user hands files, over HTTP; a dependency never receives
  // files handed to another extension (ADR 0032).
  if (hasFiles(input)) {
    throw problem('invalid_input', 400, `$files is not an input of "${call}".`);
  }
  const parsed = called.input.safeParse(input);
  if (!parsed.success) {
    throw problem(
      'invalid_input',
      400,
      `Invalid input for "${call}".`,
      toFieldErrors(parsed.error.issues),
    );
  }
  let threw = false;
  auditAction(c, p, extension, action, () => threw);
  const host = await actionHost(c, p, trx, extension, called, target.ctx, mayCall);
  // Its writes carry `extension`'s mark, so a field ADR 0013 keeps for the
  // called extension's actions accepts them. A refusal it throws reaches the
  // caller unchanged, to catch or to let answer the request — and in a
  // savepoint, so what it wrote before throwing goes with it, as over HTTP:
  // a caller that catches must not keep half of the owner's invariant.
  return withSavepoint(
    trx,
    'zv_called_action',
    () => called.run(parsed.data, host),
    (err) => {
      threw = true;
      throw err;
    },
  );
}

type DetachedEnv = { Bindings: { serve: (c: Context) => Promise<void> } };
let detachedApp: Hono<DetachedEnv> | undefined;

/**
 * An action run with no request, as `user` (ADR 0094 decision 5: a flow's role):
 * what `POST /ext/<extension>/actions/<action>` does, on the one transaction
 * `transaction` opens, with its audit row after that has ended. A refusal is
 * thrown, and with it the transaction rolls back.
 */
export async function runActionDetached(run: {
  extension: string;
  action: string;
  input: unknown;
  user: RequestUser;
  tenantId: string;
  transaction: <T>(fn: (trx: Database) => Promise<T>) => Promise<T>;
}): Promise<unknown> {
  // An action's host and its data calls are bound to a context: an app of its own
  // makes one that holds only what is set here.
  if (!detachedApp) {
    const { Hono } = await import('hono');
    detachedApp = new Hono<DetachedEnv>();
    detachedApp.post('/', async (c) => {
      await c.env.serve(c as unknown as Context);
      return c.body(null, 204);
    });
  }
  let outcome: { result: unknown } | { error: unknown } | undefined;
  const serve = async (c: Context): Promise<void> => {
    const settled: (() => void | Promise<void>)[] = [];
    c.set('tenant', { id: run.tenantId } as never);
    c.set('afterRequestSettles', settled);
    try {
      const result = await run.transaction((trx) => {
        c.set('tenantTrx', trx);
        const p: GatePrincipal = {
          user: run.user,
          authType: 'session',
          trx,
          tenantId: run.tenantId,
        };
        return asGatePrincipal(c, p, () =>
          callAction(c, p, trx, run.extension, run.action, run.input, true),
        );
      });
      outcome = { result: result ?? null };
    } catch (err) {
      const error = refusalProblem(err) ?? err;
      outcome = { error };
      const status = error instanceof ProblemException ? error.status : 500;
      c.res = new Response(null, { status });
    }
    for (const job of settled) await runAfterCommitJob(job);
  };
  await detachedApp.fetch(new Request('http://actions.internal/', { method: 'POST' }), { serve });
  if (!outcome) throw new Error(`action ${run.extension}.${run.action} did not run`);
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}

/** A request body carrying the engine's `$files` (ADR 0032). */
function hasFiles(body: unknown): body is { $files: unknown } {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    Object.hasOwn(body, '$files')
  );
}

function withoutFiles(body: { $files: unknown }): Record<string, unknown> {
  const { $files: _, ...rest } = body as Record<string, unknown>;
  return rest;
}

// The SDK's `ACTION_REFUSAL`, by its registered key: the engine imports only
// types from the SDK, and the compiled binary does not resolve it at runtime.
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ACTION_REFUSAL = Symbol.for('zveltio.extension.action-refusal');
/** The SDK's `RefusalStatus` — the record's keys must be exactly that union, so the two cannot drift. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set(
  Object.keys({
    400: 1,
    403: 1,
    404: 1,
    409: 1,
    410: 1,
    412: 1,
    422: 1,
    423: 1,
    429: 1,
  } satisfies Record<RefusalStatus, 1>).map(Number),
);

/**
 * An `ActionRefusal` the action threw, as the problem its caller gets — still a
 * throw, so the request transaction rolls back what the action wrote. Only the
 * SDK's `RefusalStatus` set: an extension cannot answer 2xx through a throw, nor
 * dress a failure up as 401 (which Studio takes for a lost session). Anything
 * else stays a 500.
 */
export function refusalProblem(err: unknown): Error | null {
  if (typeof err !== 'object' || err === null) return null;
  const r = err as {
    [ACTION_REFUSAL]?: unknown;
    status?: unknown;
    code?: unknown;
    message?: unknown;
    errors?: unknown;
  };
  if (r[ACTION_REFUSAL] !== true) return null;
  const { status } = r;
  if (typeof status !== 'number' || !REFUSAL_STATUSES.has(status)) return null;
  const code = typeof r.code === 'string' && REFUSAL_CODE.test(r.code) ? r.code : 'action_refused';
  return problem(
    code,
    status,
    typeof r.message === 'string' ? r.message.slice(0, 500) : undefined,
    refusalReasons(r.errors),
  );
}

/** What an action may name in one refusal: as many as an import names rows. */
const MAX_REASONS = 100;

/** The reasons of a refusal as the envelope's `errors`; anything not of that shape is left out. */
function refusalReasons(errors: unknown): FieldError[] | undefined {
  if (!Array.isArray(errors)) return undefined;
  const reasons = errors.slice(0, MAX_REASONS).flatMap((e: Partial<FieldError> | null) => {
    if (typeof e?.pointer !== 'string' || typeof e.detail !== 'string') return [];
    const reason: FieldError = { pointer: e.pointer.slice(0, 500), detail: e.detail.slice(0, 500) };
    if (typeof e.code === 'string' && REFUSAL_CODE.test(e.code)) reason.code = e.code;
    return [reason];
  });
  return reasons.length > 0 ? reasons : undefined;
}

/**
 * A worker action's `ActionRefusal` (ADR 0056), from the fields it crossed as:
 * marked again, so `refusalProblem` decides it exactly as an inline one, and a
 * calling action catches it as it would inline.
 */
export function crossedRefusal(r: {
  status?: unknown;
  code?: unknown;
  message?: string;
  errors?: unknown;
}): Error {
  return Object.assign(new Error(r.message ?? 'action refused'), {
    [ACTION_REFUSAL]: true,
    status: r.status,
    code: r.code,
    errors: r.errors,
  });
}

/**
 * One `host` call of a worker action (ADR 0056), answered by the `ActionHost`
 * the engine built for that run — the same object an inline action holds, so
 * every check it makes holds here. The arguments are the worker's: checked.
 */
export async function actionHostCall(
  host: ActionHost,
  member: string,
  args: unknown[],
): Promise<unknown> {
  const [a, b, c] = args;
  const str = (v: unknown, what: string): string => {
    if (typeof v !== 'string') throw new Error(`host.${member}: ${what} must be a string`);
    return v;
  };
  switch (member) {
    case 'collections.read':
    case 'collections.list':
    case 'collections.insert':
    case 'collections.update':
    case 'collections.delete':
    case 'collections.catalog':
      return hostCall(host.collections, member, args);
    case 'enqueue':
      return host.enqueue(str(a, 'job'), b, c as { files?: true } | undefined);
    case 'actions.run':
      if (!host.actions) throw new Error('host.actions is not available');
      return host.actions.run(str(a, 'extension'), str(b, 'action'), c);
    case 'files.read':
      if (!host.files) throw new Error('host.files is not available');
      return host.files.read(str(a, 'id'));
    case 'files.share':
      if (!host.files) throw new Error('host.files is not available');
      return host.files.share(str(a, 'id'));
    case 'files.put':
      if (!host.files) throw new Error('host.files is not available');
      if (!(a instanceof Uint8Array)) throw new Error('host.files.put: bytes must be bytes');
      // The options are the worker's: `put` checks each one it reads.
      return host.files.put(a, b as Parameters<typeof host.files.put>[1]);
    case 'pdf.render':
      if (!host.pdf) throw new Error('host.pdf is not available');
      // The options are the worker's: `render` checks them.
      return host.pdf.render(a as string, b as Parameters<typeof host.pdf.render>[1]);
    default:
      throw new Error(`unknown action host call "${member}"`);
  }
}

/** HTML past this is refused before it reaches a render worker. */
const PDF_MAX_HTML = 5 * 1024 * 1024;
const PDF_PAGE_SIZES = new Set(['A4', 'A3', 'A5', 'Letter', 'Legal', '80mm']);

/**
 * `host.pdf` (ADR 0062 step 5): the engine's renderer, for an extension holding
 * `documents`. The bytes come back to the action, which stores them, if at all,
 * through `host.files.put` as the caller. Everything it receives is the
 * extension's, checked here, and only the known page options reach the worker.
 */
export function hostPdf(extName: string): NonNullable<ActionHost['pdf']> {
  return {
    render: async (html, options) => {
      if (!holdsCapability(extName, 'documents')) {
        throw problem(
          'capability_required',
          403,
          `host.pdf.render: "${extName}" does not hold the "documents" capability`,
        );
      }
      if (typeof html !== 'string')
        throw problem('invalid_input', 400, 'host.pdf.render: html must be a string');
      if (html.length > PDF_MAX_HTML) {
        throw problem(
          'payload_too_large',
          413,
          `host.pdf.render: at most ${PDF_MAX_HTML} characters of HTML`,
        );
      }
      const o = (options ?? {}) as Record<string, unknown>;
      const bad = (why: string): never => {
        throw problem('invalid_input', 400, `host.pdf.render: ${why}`);
      };
      if (typeof o !== 'object' || Array.isArray(o)) bad('options must be an object');
      for (const k of Object.keys(o)) {
        if (k !== 'pageSize' && k !== 'orientation' && k !== 'margin') bad(`unknown option "${k}"`);
      }
      if (o.pageSize !== undefined && !PDF_PAGE_SIZES.has(o.pageSize as string))
        bad('pageSize is A4, A3, A5, Letter, Legal or 80mm');
      if (
        o.orientation !== undefined &&
        o.orientation !== 'portrait' &&
        o.orientation !== 'landscape'
      ) {
        bad('orientation is portrait or landscape');
      }
      if (
        o.margin !== undefined &&
        !(typeof o.margin === 'number' && o.margin >= 0 && o.margin <= 200)
      ) {
        bad('margin is a number of points, 0 to 200');
      }
      const { pageSize, orientation, margin } = o;
      let pdf: Buffer;
      try {
        pdf = await generatePDFAsync(html, { pageSize, orientation, margin });
      } catch (err) {
        throw problem(
          'pdf_failed',
          502,
          `host.pdf.render: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
    },
  };
}

/** One data API call per member of `HostCollections`, answering with the route's status and body. */
export interface DataIo {
  read(collection: string, id: string): Promise<DataApiAnswer>;
  list(collection: string, query?: DataApiReadQuery): Promise<DataApiAnswer>;
  create(collection: string, data: Record<string, unknown>): Promise<DataApiAnswer>;
  update(
    collection: string,
    id: string,
    data: Record<string, unknown>,
    expect?: UpdateExpect,
  ): Promise<DataApiAnswer>;
  delete(collection: string, id: string): Promise<DataApiAnswer>;
  /** `GET /api/data`: only where `io` is the data API as the request's caller. */
  catalog?(): Promise<DataApiAnswer>;
}

/**
 * The data API as the request's caller. Writes carry `extName` as the action's
 * extension (`WriteRequest.writtenBy`), bound here in the closure, so a nested
 * or concurrent action keeps its own mark; they need `data:write` as
 * `ctx.internals.*Record` do.
 */
function callerData(c: Context, internals: ExtensionInternals, extName: string): DataIo {
  const w = actionWrites(extName);
  const may = (member: string) => {
    if (!holdsCapability(extName, 'data:write')) {
      throw capabilityDenied(extName, 'data:write', member);
    }
  };
  return {
    read: (collection, id) => internals.readRecord(c, collection, id),
    list: (collection, query) => internals.listRecords(c, collection, query),
    create: async (collection, data) => {
      may('createRecord');
      return w.create(c, collection, '', data);
    },
    update: async (collection, id, data, expect) => {
      may('updateRecord');
      return w.update(c, collection, id, data, expect);
    },
    delete: async (collection, id) => {
      may('deleteRecord');
      return w.delete(c, collection, id, {});
    },
    catalog: () => catalogAsCaller(c),
  };
}

/**
 * A collection the action names in `reads` and no installed extension has made
 * answers 404 to every caller. The data API asks for the permission first, so
 * a member, who has none on a collection that is not there, was refused with
 * 403, and an action that goes on without an optional extension worked for an
 * administrator only. Under `"*"` nothing changes: the name comes from the
 * caller there, who is not told which collections exist.
 */
function absentIsMissing(io: DataIo, trx: Database, reads: ReadonlySet<string>): DataIo {
  const checked = async (collection: string, a: DataApiAnswer): Promise<DataApiAnswer> =>
    a.status === 403 && reads.has(collection) && !(await DDLManager.getCollection(trx, collection))
      ? { status: 404, body: { error: `No collection "${collection}".` } }
      : a;
  return {
    ...io,
    read: async (collection, id) => checked(collection, await io.read(collection, id)),
    list: async (collection, query) => checked(collection, await io.list(collection, query)),
  };
}

/** Adds a collection's secret fields to the records a read found, when the reader owns them. */
export type SecretReveal = (
  collection: string,
  records: Record<string, unknown>[],
) => Promise<void>;

/**
 * ADR 0024 §4: the plaintext of a collection's `secret` fields, for the
 * extension that owns the collection (`zvd_collections.owner_extension`) and no
 * one else. The rows are the ones the caller's data API read returned — tenancy,
 * RLS and row rules decided those; the values are read by their ids, as the
 * table owner, because the column is sealed from request roles. Bounded by the
 * caller's read set (ADR 0075 decision 5), not the request's unit: a subtree
 * reader reads a child's row, so its secret too. An extension's collection
 * cannot take a tree reach (`ownedStructureRefusal`), so the visible set is the
 * whole read set. Each value opens under its row's unit, the key's binding.
 */
export function secretReveal(
  trx: Database,
  tenantId: string | null,
  extName: string,
): SecretReveal {
  return async (collection, records) => {
    const def = await DDLManager.getCollection(trx, collection);
    if (!tenantId || def?.owner_extension !== extName) return;
    const secrets = normalizeFields(def)
      .filter((f) => f.type === 'secret')
      .map((f) => f.name);
    const ids = records.map((r) => r.id).filter((id): id is string => typeof id === 'string');
    if (secrets.length === 0 || ids.length === 0) return;
    const rows = await asEngineRole(trx, () =>
      trx
        .selectFrom(DDLManager.getTableName(collection) as never)
        .select(['id', 'tenant_id', ...secrets] as never)
        .where('id' as never, 'in', ids as never)
        .where(sql<boolean>`tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[])`)
        .execute(),
    );
    const byId = new Map((rows as Record<string, unknown>[]).map((r) => [String(r.id), r]));
    for (const record of records) {
      const row = byId.get(String(record.id));
      if (!row) continue;
      for (const name of secrets) {
        const v = row[name];
        // A value the current key cannot open reads as unset, as `maybeDecrypt`
        // keeps a record readable: recovery is writing a new one.
        record[name] =
          typeof v === 'string'
            ? await decryptField(v, {
                tenant: String(row.tenant_id),
                collection,
                field: name,
                record: String(record.id),
              }).catch((err: Error) => {
                console.error(`[secret] ${collection}.${name}: cannot decrypt — ${err.message}`);
                return null;
              })
            : null;
      }
    }
  };
}

/**
 * `io`, narrowed to the collections `def` declares; a refused call throws.
 * `anyCollection`: the caller passes it only where `io` is the data API as the
 * caller (an action, ADR 0047) — then `"*"` in `def` reaches every collection,
 * once it returns (it throws to refuse). Without it `"*"` matches nothing, and
 * `catalog` (`GET /api/data` as the caller) throws: it needs `"*"` in `reads`.
 */
export function hostCollections(
  what: string,
  def: { reads: ReadonlySet<string>; writes: ReadonlySet<string> },
  io: DataIo,
  reveal: SecretReveal,
  anyCollection?: (kind: 'reads' | 'writes') => void,
): HostCollections {
  const declared = (kind: 'reads' | 'writes', collection: string) => {
    if (def[kind].has(collection)) return;
    if (anyCollection && def[kind].has('*')) return anyCollection(kind);
    throw new Error(
      `${what} reached collection "${collection}", which its manifest does not list in ${kind}`,
    );
  };
  // A refused write fails the action or job, so its transaction rolls back what it wrote before.
  const ok = (a: DataApiAnswer): Record<string, unknown> => {
    if (a.status < 400) return a.body;
    const detail = a.body.error ?? a.body.detail ?? a.body.reason;
    throw problem(
      typeof a.body.code === 'string' ? a.body.code : 'action_data_refused',
      a.status,
      typeof detail === 'string' ? detail : `The data API answered ${a.status}.`,
      toFieldErrors(a.body.errors),
    );
  };
  // The record's type is the caller's word (`list<T>`): nothing here checks it, hence the `as never`.
  return {
    read: async (collection, id) => {
      declared('reads', collection);
      const a = await io.read(collection, id);
      if (a.status === 404) return null;
      const record = ok(a);
      await reveal(collection, [record]);
      return record as never;
    },
    list: async (collection, query) => {
      declared('reads', collection);
      const body = ok(await io.list(collection, query));
      // An `as_of` page is history, which holds no secret: only live rows get one.
      if (Array.isArray(body.records) && body.time_travel === undefined) {
        await reveal(collection, body.records as Record<string, unknown>[]);
      }
      return body as never;
    },
    insert: async (collection, data) => {
      declared('writes', collection);
      return ok(await io.create(collection, data));
    },
    update: async (collection, id, data, options) => {
      declared('writes', collection);
      return ok(await io.update(collection, id, data, options?.expect));
    },
    delete: async (collection, id) => {
      declared('writes', collection);
      ok(await io.delete(collection, id));
    },
    catalog: async () => {
      if (!anyCollection || !io.catalog || !def.reads.has('*')) {
        throw new Error(
          `${what} called host.collections.catalog(), which only an action whose manifest ` +
            'lists "*" in reads has (ADR 0047)',
        );
      }
      anyCollection('reads');
      return ok(await io.catalog()) as { collections: CatalogCollection[] };
    },
  };
}

/**
 * ADR 0025: what a route's `host.collections` reaches — the collections the
 * manifest declares (`collections`, read and written), and those its actions
 * and jobs list in `reads` / `writes`. Not `"*"` (ADR 0047): an action reaches
 * any collection only as its caller, so the wildcard does not widen a route;
 * `routeHost` also passes no `anyCollection`.
 */
export function routeCollections(
  manifest: Pick<ExtensionManifest, 'collections' | 'actions' | 'jobs'> | null,
): { reads: ReadonlySet<string>; writes: ReadonlySet<string> } {
  const declared = manifest?.collections ?? [];
  const entries = [...(manifest?.actions ?? []), ...(manifest?.jobs ?? [])];
  const listed = (kind: 'reads' | 'writes') =>
    new Set([...declared, ...entries.flatMap((e) => e[kind]).filter((c) => c !== '*')]);
  return { reads: listed('reads'), writes: listed('writes') };
}

/**
 * ADR 0025: `host` for one of `extName`'s routes, serving request `c`: the data
 * API as the caller — the gate's principal, or `public` on one of its public
 * routes (ADR 0020) — through the extension's own gated `ctx.internals`
 * (`data:write` for writes, no action mark on what it writes), with the owner
 * reveal (ADR 0024).
 */
export function routeHost(
  c: unknown,
  extName: string,
  def: { reads: ReadonlySet<string>; writes: ReadonlySet<string> },
  internals: ExtensionInternals,
): RouteHost {
  const trxOf = () => {
    const p = gatePrincipal(c);
    if (p) return { trx: p.trx, tenantId: p.tenantId };
    const pub = publicRouteRequest(c);
    return pub?.extName === extName ? { trx: pub.trx, tenantId: pub.tenantId } : undefined;
  };
  return {
    collections: hostCollections(
      `a route of "${extName}"`,
      def,
      {
        read: (collection, id) => internals.readRecord(c, collection, id),
        list: (collection, query) => internals.listRecords(c, collection, query),
        create: (collection, data) => internals.createRecord(c, collection, data),
        update: (collection, id, data, expect) =>
          internals.updateRecord(c, collection, id, data, { expect }),
        delete: (collection, id) => internals.deleteRecord(c, collection, id),
      },
      async (collection, records) => {
        const r = trxOf();
        if (r?.trx) await secretReveal(r.trx, r.tenantId, extName)(collection, records);
      },
    ),
    // ADR 0034: as the caller; none on a public route.
    files: callerFiles(c, extName),
  };
}

/**
 * The data API on a request's transaction `trx` as `extName` itself: its key
 * principal (ADR 0022) holding `grants` only, published for each call and the
 * request's own put back after. A row rule resolves it to the actor with no
 * identity (ADR 0040), whose `user_id` is `''`.
 */
function extensionIo(
  trx: Database,
  tenantId: string,
  extName: string,
  grants: { reads: readonly string[]; writes: readonly string[] },
): DataIo & { within: <T>(fn: () => Promise<T>) => Promise<T> } {
  const user = extensionPrincipal(
    // Not a job name (`[a-z][a-zA-Z0-9]*`), so no job's principal is this one.
    `apikey:job:${extName}:@route`,
    `${extName} route as system`,
    grants,
    null,
  );
  const scopes = encodeApiKeyScopes(user.scopes);
  // `getRlsFilters` resolves the actor from `authorUserId`, the database from `rowActor`.
  const as = async <T>(fn: () => Promise<T>) =>
    asIdentityOn(
      trx,
      {
        userId: user.id,
        email: '',
        role: 'api_key',
        roles: ['api_key'],
        bypass: false,
        collectionGrants: scopes.grants,
        collectionAll: scopes.all,
        rowActor: await rowActor(user),
        // And the author's own row rules, as `getRlsFilters` ANDs them on.
        issuer: issuerRowIdentity(await keyIssuerRowActor(user)),
      },
      fn,
    );
  const data = jobData(user, trx, tenantId, undefined);
  return {
    read: (collection, id) => as(() => data.read(collection, id)),
    list: (collection, query) => as(() => data.list(collection, query)),
    create: (collection, body) => as(() => data.create(collection, body)),
    update: (collection, id, body, expect) => as(() => data.update(collection, id, body, expect)),
    delete: (collection, id) => as(() => data.delete(collection, id)),
    within: as,
  };
}

/**
 * ADR 0062 amendment 2026-11-28, no-caller ingress: a declared `public` route's
 * `host.own` — the collections `extName` owns (`zvd_collections.owner_extension`),
 * read as the extension, the actor with no identity (ADR 0040), on the request's
 * transaction, with the owner's secrets (ADR 0024). Read only: every write
 * member refuses, so a webhook's writes happen in the job it enqueues (ADR
 * 0018). Never another extension's collection nor an engine table. Needs
 * `data:system`, as `asSystem` did. Each read, and each refused collection, is
 * audited with the declared route pattern and ids only (ADR 0060), on the pool
 * once the request settles, so a rolled-back request keeps it; one that cannot
 * be written then goes to the job queue (`audit-retry.ts`).
 */
export function ownCollections(
  c: unknown,
  extName: string,
  access: string | undefined,
): HostCollections {
  const what = `host.own of a public route of "${extName}"`;
  const writes = (): never => {
    throw problem(
      'ext_public_route_read_only',
      403,
      `${what} reads only: a public route writes nothing — enqueue a job and write there (ADR 0018).`,
    );
  };
  const reading = async <T>(
    collection: string,
    run: (io: HostCollections) => Promise<T>,
    /** The ids it returned; `null` for a read that found no row. */
    ids: (result: T) => string[] | null,
  ): Promise<T> => {
    const req = publicRouteRequest(c);
    if (access !== 'public' || req?.extName !== extName) {
      throw new Error(
        `${what} answers only in a request to one of its declared routes with access "public"; ` +
          'a caller route reads as its caller (host.collections)',
      );
    }
    if (!holdsCapability(extName, 'data:system')) {
      throw capabilityDenied(extName, 'data:system', 'host.own');
    }
    const { trx, tenantId } = req;
    if (!trx || !tenantId || getCurrentTenantTrx() !== trx) {
      throw new Error(`${what} acts only in its request's transaction`);
    }
    const audit = (outcome: 'success' | 'not_found' | 'refused' | 'failure', read: string[]) =>
      // The declared pattern, never `sub`: a token in the webhook's URL stays out of the trail.
      afterRequestSettles(c as Context, () =>
        auditLogRetried(getDb(), {
          type: 'extension.route.read',
          resourceType: 'collection',
          resourceId: collection,
          metadata: { extension: extName, route: req.route, collection, outcome, ids: read },
          tenantId,
        }),
      );
    // From the table: the definition's cache answers up to 30 s old, and this is who may read.
    const own = await trx
      .selectFrom('zvd_collections')
      .select('owner_extension')
      .where('name', '=', collection)
      .executeTakeFirst();
    if (own?.owner_extension !== extName) {
      audit('refused', []);
      throw problem(
        'ext_not_own_collection',
        403,
        `${what} reached "${collection}", which is not a collection "${extName}" declares: ` +
          "a public route reads only its own extension's collections as the extension",
      );
    }
    // Held open until the read is done: one the handler did not await must not
    // run on the connection after the COMMIT handed it back.
    let done = () => {};
    const held = new Promise<void>((resolve) => {
      done = resolve;
    });
    if (!beforeRequestTransactionEnds(() => held)) {
      done();
      throw new Error(`${what}: its request is over`);
    }
    let outcome: 'success' | 'not_found' | 'failure' = 'failure';
    let read: string[] = [];
    try {
      const ext = extensionIo(trx, tenantId, extName, {
        reads: [collection],
        writes: [],
      });
      const reveal = secretReveal(trx, tenantId, extName);
      const io = hostCollections(
        what,
        { reads: new Set([collection]), writes: new Set() },
        ext,
        // As the principal that read the rows: the reveal's statement runs as the
        // table owner, whom the collection policies bind under a non-superuser
        // owner, and the request's own identity (the anonymous visitor) holds no
        // grant on the collection.
        (coll, records) => ext.within(() => reveal(coll, records)),
      );
      const result = await run(io);
      const found = ids(result);
      outcome = found ? 'success' : 'not_found';
      read = found ?? [];
      return result;
    } finally {
      done();
      audit(outcome, read);
    }
  };
  const idOf = (r: Record<string, unknown>) => (typeof r.id === 'string' ? [r.id] : []);
  return {
    read: (collection, id) =>
      reading(
        collection,
        (io) => io.read(collection, id),
        (r) => (r ? idOf(r as Record<string, unknown>) : null),
      ),
    list: (collection, query) =>
      reading(
        collection,
        (io) => io.list(collection, query),
        (body) =>
          Array.isArray(body.records)
            ? (body.records as Record<string, unknown>[]).flatMap(idOf)
            : [],
      ),
    insert: async () => writes(),
    update: async () => writes(),
    delete: async () => writes(),
  };
}
