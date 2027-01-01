/**
 * The engine's side of an extension: `ExtensionContext`, the context its loader
 * works with, and `ExtensionInternals`, what a host call is made of. Extension
 * code runs in a worker and receives neither (ADR 0062).
 */

import type { Context } from 'hono';
import { problem } from '../problem.js';
import type { DataApiAnswer, ExtensionConfig, ServiceRegistry } from './host-types.js';
import type { Database } from '../../db/index.js';
import { getDb } from '../../db/index.js';
import type { RouteHost, UpdateExpect } from '@zveltio/sdk/extension';
import type { EventBus } from '../runtime/index.js';
import type { FieldTypeRegistry } from '../data/index.js';
import { DDLManager } from '../data/index.js';
import type { QueryAlterScope } from '../data/index.js';
import type { EntityAccessScope } from '../tenancy/index.js';
import {
  ANONYMOUS_SUBJECT,
  getCurrentTenantTrx,
  asIdentityOn,
  beforeRequestTransactionEnds,
  publicRlsIdentity,
} from '../tenancy/index.js';
import {
  dataApiCatalog,
  dataApiRead,
  dataApiWrite,
  normalizeFields,
  undoneIfRefused,
} from '../data/index.js';
import type { ReadQuery } from '../data/index.js';
import {
  gatePrincipal,
  type PublicRouteRequest,
  publicRouteRequest,
  servedContext,
} from '../../middleware/extension-auth-gate.js';
import { anonymousReadRateLimit } from '../../middleware/rate-limit.js';
import { createRequestScopedDb } from '../tenancy/index.js';
import { enqueueFromPublicRoute } from './jobs.js';
import { bindsCaller } from './capabilities.js';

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
 * What a host call of an extension (`host.collections`, `host.enqueue`) is made
 * of: the data API as the request's caller, and a job from a public route.
 * Engine side only: extension code runs in a worker and holds `host`, not this.
 */
export interface ExtensionInternals {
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
   * `data:write`, because a write is authority.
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
   * column rules, query alters. Ungated: it reads only what the
   * caller could read through the API itself.
   *
   * In one of the calling extension's public routes, where the gate admitted no
   * caller, the caller is the anonymous visitor: the tenant's `public` role, as
   * `GET /api/data` serves it (ADR 0017), whatever session the request carries
   * (ADR 0020). It holds nothing until an operator grants it; the writes above
   * still refuse a public route.
   */
  readRecord: (c: unknown, collection: string, id: string) => Promise<DataApiAnswer>;
  listRecords: (c: unknown, collection: string, query?: ReadQuery) => Promise<DataApiAnswer>;
  /**
   * Queue one of this extension's jobs from a request to one of its
   * public routes, in that request's transaction — see `jobs.ts` and ADR 0018.
   * The job names the route in `fromPublicRoutes`. Gated `data:system`; audited.
   */
  enqueue: (c: unknown, job: string, input: unknown) => Promise<string>;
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
    delete: async (...args: Parameters<typeof remove>) => {
      const gone = await remove(...args);
      // An `m2a` link has no foreign key to miss it.
      if (gone.status === 200) created.delete(`${args[1]}:${args[2].toLowerCase()}`);
      return gone;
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
 * a request the gate admitted as one of `extName`'s public routes, as the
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
        "role in one of this extension's public routes; outside one there is no caller, so " +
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
    // Fixed arity: anything an extension passes past these is never read.
    createRecord: (c, collection, data) => createAsCaller(c, collection, '', data),
    updateRecord: (c, collection, id, data, options) =>
      updateAsCaller(c, collection, id, data, options?.expect),
    deleteRecord: (c, collection, id) => deleteAsCaller(c, collection, id, {}),
    readRecord: (c, collection, id) => readAsCaller(c, collection, id),
    listRecords: (c, collection, query) => readAsCaller(c, collection, null, query),
    enqueue: unbound('enqueue'),
  };
}
