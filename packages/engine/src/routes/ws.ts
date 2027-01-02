import { Hono } from 'hono';
import { guardSession } from '../lib/admin-guard.js';
import { auth } from '../lib/auth.js';
import {
  apiKeyMayWatchSchema,
  authenticate,
  checkAccess,
  realtimeIdentity,
  stillAuthenticated,
  type RealtimePrincipal,
  type RealtimeUser,
} from '../lib/data/index.js';
import { checkWsOrigin } from '../lib/security/index.js';
import {
  DEFAULT_TENANT_ID,
  isGodUser,
  isTenantAdmin,
  permissionGeneration,
  realtimeScopeCurrent,
  requireInstanceAdmin,
  revalidateSockets,
  runWithDomain,
  sweepGeneration,
  stillInTenant,
} from '../lib/tenancy/index.js';
import type { Database } from '../db/index.js';
import {
  inOrder,
  joinPresence,
  leavePresence,
  type PresenceClient,
  presenceChannel,
  presenceRecordChanged,
  realtimeScope,
  type RealtimeScope,
} from '../lib/data/index.js';

/**
 * The database handle `wsRoutes` was given.
 *
 * Module-level because Bun's websocket handlers are a module export, not a
 * closure over the route factory — and resolving column permissions needs a
 * database. Set once at route construction; `null` until then, which only
 * happens before any socket can exist.
 */
let wsDb: Database | null = null;

// Per-connection permission cache (lives only for the WS session duration).
// Maps collectionName → { allowed, checkedAt, gen } — re-checked after TTL, and
// after ANY policy change: an entry from an older `permissionGeneration()` is a
// miss, whoever changed what.
const WS_PERM_CACHE_TTL_MS = 60_000;
type WsPermEntry = { allowed: boolean; checkedAt: number; gen: number };
const wsPermCache = new WeakMap<object, Map<string, WsPermEntry>>();

interface WSConnection {
  userId: string;
  /**
   * The principal as `authenticate` resolved it at upgrade. For a session that
   * is just the id; for an API key it also carries the key's `scopes` and
   * `rlsBypass`, which the subscribe check and the row policies must see —
   * the same fields the REST path hands to `checkAccess` and `getRlsFilters`.
   */
  user: RealtimeUser;
  /**
   * Tenant id resolved at upgrade time from the request's tenant
   * context. Used to scope `broadcastEvent` so a write in tenant A
   * doesn't push to subscribers in tenant B even when they subscribed
   * to the same collection name. `null` for single-tenant deployments.
   */
  tenantId: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  ws: any;
  subscriptions: Set<string>; // collection names or "collection:event" channels
  connectedAt: number;
  /**
   * How the socket authenticated, for `getRlsFilters`. Captured at upgrade
   * because the request context is gone by the time an event is delivered.
   */
  authType: 'session' | 'api_key';
  /** The session or key the socket opened with — `closeUnauthenticatedWs` re-asks it. */
  principal: RealtimePrincipal;
  /**
   * Row and column authorisation per collection, resolved when the socket
   * subscribes to it.
   *
   * `checkPermission(user, collection, 'read')` was the only layer this path
   * applied, while the REST list path and the SSE stream beside it apply three:
   * the permission, the row policies in `zv_rls_policies`, and column
   * permissions. Measured: a member with `can_read = false` on a column read
   * `"salary":"SECRET-WS"` out of the WebSocket fan-out for a record whose
   * `GET /api/data` response had the column redacted. Same write, same user,
   * two doors, two answers.
   *
   * Resolved at subscribe time rather than per event, exactly as
   * `routes/realtime.ts` does it: the delivery loop is synchronous and runs per
   * subscriber per write, so it cannot go to the database. A policy change
   * re-resolves it in `revalidateWsSubscriptions`.
   *
   * It is the read gate (`readScope`), so extension query alters and
   * entity-access checks apply here as on `GET /api/data`. An alter cannot run
   * on an event, so a collection whose alters restrict this reader refuses the
   * subscription; an entity check is async, so `pending` keeps delivery in
   * write order while one runs.
   */
  access: Map<string, RealtimeScope>;
  /** Delivery queue while an async entity-access verdict is pending. */
  pending?: Promise<void>;
  /** The person as `lib/data/presence.ts` knows them; a key has none. */
  person?: PresenceClient;
}

// Connection registry: connectionId -> WSConnection
const connections = new Map<string, WSConnection>();

// Subscription index: channel -> Set<connectionId> for O(1) broadcast lookup
const subscriptionIndex = new Map<string, Set<string>>();

function indexSubscription(channel: string, connId: string): void {
  let set = subscriptionIndex.get(channel);
  if (!set) {
    set = new Set();
    subscriptionIndex.set(channel, set);
  }
  set.add(connId);
}

function unindexSubscription(channel: string, connId: string): void {
  const set = subscriptionIndex.get(channel);
  if (!set) return;
  set.delete(connId);
  if (set.size === 0) subscriptionIndex.delete(channel);
}

function unindexAllSubscriptions(connId: string, subscriptions: Set<string>): void {
  for (const ch of subscriptions) unindexSubscription(ch, connId);
}

let wsCounter = 0;

// ── Route factory ────────────────────────────────────────────────────────────

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function wsRoutes(_db: Database, _auth: any): Hono {
  wsDb = _db;
  const app = new Hono();

  // GET /api/ws — Authenticate then hand off to Bun WebSocket upgrade.
  // The Hono server env must have `server` (passed via app.fetch(req, { server })).
  app.get('/api/ws', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const server = (c.env as any)?.server;
    if (!server) return c.text('WebSocket not supported in this environment', 500);

    // Cross-site WebSocket hijacking: the same-origin policy does not apply to
    // WS handshakes and the browser attaches cookies anyway, so the session
    // check below passes for a socket opened by ANY page the victim visits.
    // Origin is the only thing that separates the real app from an attacker's.
    const originVerdict = checkWsOrigin(c.req.header('origin'), c.req.header('host'));
    if (!originVerdict.allowed) {
      console.warn(`[ws] refused upgrade: ${originVerdict.reason}`);
      return c.json({ error: 'Forbidden origin' }, 403);
    }

    // Session cookie, or an API key in `X-API-Key` / `Authorization: Bearer` —
    // the helper the REST data routes use, so a key is validated (hash, expiry,
    // tenant) exactly as it is there. A browser cannot set headers on a
    // WebSocket, so a key only ever arrives from a server-side client; the
    // Origin check above still guards the cookie path.
    // Read before authenticating: a revocation swept between here and `open`
    // could not see this socket — see `sweepGeneration`. The prefetch's value
    // when it ran, since `authenticate` trusts the lookup the prefetch made.
    const sweepGen = c.get('prefetchSweepGen') ?? sweepGeneration();
    const principal = wsDb ? await authenticate(c, auth, wsDb) : null;
    // What the sweep re-asks for as long as the socket stays open, and who its
    // subscriptions read as — see `realtimeIdentity`. A session without its
    // token could never be re-asked, so it is refused here.
    const identity = principal && realtimeIdentity(principal);
    if (!identity) return c.json({ error: 'Unauthorized' }, 401);
    const { authType, principal: live, user } = identity;

    const id = `ws_${++wsCounter}_${Date.now()}`;
    // Lock the tenant id at upgrade time. The WS connection persists
    // for the life of the socket; later writes broadcast against this
    // captured tenantId so cross-tenant subscribers don't receive
    // each other's events.
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const tenantId = (c.get('tenant') as any)?.id ?? null;
    const upgraded = server.upgrade(c.req.raw, {
      data: {
        id,
        userId: user.id,
        name: principal.user.name ?? '',
        user,
        tenantId,
        authType,
        principal: live,
        sweepGen,
      },
    });

    if (!upgraded) return c.text('WebSocket upgrade failed', 426);
    // Bun takes over the connection — no response body needed.
    return new Response(null, { status: 101 });
  });

  // GET /api/ws/info — unauthenticated liveness check.
  //
  // It used to return the instance-wide connection count, which tells an
  // anonymous observer how busy the deployment is and, sampled over a day, how
  // many people work there and when. That is a business fact, not a health
  // signal. Monitoring needs to know the endpoint answers; the number is
  // available to admins at /api/ws/stats, which is gated.
  app.get('/api/ws/info', (c) => {
    return c.json({ ok: true });
  });

  // GET /api/ws/stats — Admin: per-user connection stats
  app.get('/api/ws/stats', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    const isAdmin = await isTenantAdmin(session.user.id);
    if (!isAdmin) return c.json({ error: 'Forbidden' }, 403);

    // A tenant admin sees the request tenant's sockets only; god, who is above
    // every tenant, sees the whole instance's.
    const tenantId = (c.get('tenant') as { id?: string } | null)?.id ?? null;
    const god = await isGodUser(session.user.id).catch(() => false);
    const mine = [...connections.values()].filter((conn) => god || conn.tenantId === tenantId);
    const activeUsers = new Set(mine.map((conn) => conn.userId));
    return c.json({
      connections: mine.length,
      active_users: activeUsers.size,
    });
  });

  return app;
}

// ── Bun native WebSocket handlers ────────────────────────────────────────────
// Passed to Bun.serve({ websocket: websocketHandler })

/**
 * May this socket read this collection?
 *
 * Two bugs lived in the one line this replaces, and deny-by-default turned the
 * pair of them from a wrong answer into a dead feature.
 *
 * It asked about `data:<collection>`. Migration 001 stripped that prefix from
 * every Casbin policy years ago, and the HTTP path has asked for the bare name
 * ever since — so no policy could match this by name, and the only reason it
 * ever returned true was the blanket `('*', '*', 'read')` wildcard. An operator
 * who wrote a precise rule got it honoured over HTTP and over SSE, and silently
 * ignored here. Now that partial wildcards grant nothing, the same line would
 * refuse every subscription from every non-administrator, and realtime would
 * simply stop working for ordinary users with no error to explain it.
 *
 * It also ran outside the request, where `getCurrentDomain()` falls back to the
 * default tenant. A user whose grants live in their own tenant's domain was
 * checked against a domain they hold nothing in. That one failed closed, so it
 * cost function rather than confidentiality, but it made the check meaningless
 * either way — the answer did not depend on the asker's tenant.
 *
 * The socket captured its tenant at upgrade time, which is the value the
 * request-scoped store would have held, so the fix is to put it back.
 */
async function socketMayRead(conn: WSConnection, collection: string): Promise<boolean> {
  // `checkAccess` is `checkPermission` for a session, and adds an API key's
  // scopes and its system-table refusal — without it a key would be judged by
  // Casbin alone against the synthetic `apikey:<uuid>` subject.
  if (!wsDb) return false;
  const db = wsDb;
  // A lookup that throws is left to the caller: the subscribe gate denies, the
  // sweep keeps the subscription and retries — see `revalidateWsSubscriptions`.
  return runWithDomain(conn.tenantId ?? DEFAULT_TENANT_ID, () =>
    checkAccess(db, conn.user, collection, 'read'),
  );
}

/**
 * Resolve — on every subscribe and every sweep — the read gate the fan-out
 * must apply, as the SSE stream and the REST list path resolve it.
 */
async function resolveSocketAccess(conn: WSConnection, collection: string): Promise<boolean> {
  // Resolved on every subscribe, never reused: the sweep re-resolves only the
  // collections a socket is subscribed to, so a gate kept from before an
  // unsubscribe — or from a refused subscribe — missed every rule and alter
  // change since, and the resubscribe delivered (or refused) by it.
  const scope = await lookupSocketAccess(conn, collection);
  // An alter restricts which rows this reader sees, and an event is a row with
  // no query to apply it to: refuse the subscription rather than deliver what
  // the API would hide, or silently deliver nothing.
  if (scope.altersRestrict) {
    conn.access.delete(collection);
    return false;
  }
  conn.access.set(collection, scope);
  return true;
}

function lookupSocketAccess(conn: WSConnection, collection: string): Promise<RealtimeScope> {
  // A failed lookup throws; it is never caught here as `[]` / `null`. That
  // used to read as "nothing to filter", so the socket then received every row
  // and column the caller's rules hide. The role is readScope's to resolve, as
  // on REST: resolving it here gave extension rules a role REST never passed.
  const db = wsDb;
  if (!db) throw new Error('[ws] no database handle');
  return runWithDomain(conn.tenantId ?? DEFAULT_TENANT_ID, () =>
    realtimeScope(db, collection, conn.user, conn.authType, conn.tenantId),
  );
}

async function socketMayReadCached(
  ws: object,
  conn: WSConnection,
  collectionName: string,
): Promise<boolean> {
  const permCache = wsPermCache.get(ws) ?? new Map<string, WsPermEntry>();
  if (!wsPermCache.has(ws)) wsPermCache.set(ws, permCache);

  const hit = permCache.get(collectionName);
  const now = Date.now();
  if (hit && hit.gen === permissionGeneration() && now - hit.checkedAt < WS_PERM_CACHE_TTL_MS) {
    return hit.allowed && (await resolveSocketAccess(conn, collectionName));
  }

  // Read before the check: one that straddles a change is filed as already stale.
  const gen = permissionGeneration();
  const allowed = await socketMayRead(conn, collectionName);
  permCache.set(collectionName, { allowed, checkedAt: now, gen });
  return allowed && (await resolveSocketAccess(conn, collectionName));
}

/**
 * The channel that carries collection create/alter/drop events. `$` cannot
 * start a collection name (`CollectionSchema` requires `^[a-z]`), so it never
 * collides with a collection's own record channel.
 */
export const SCHEMA_CHANNEL = '$schema';
export type SchemaChangeAction = 'create' | 'alter' | 'drop';

/**
 * May this socket hear about schema changes? Whoever may read it through
 * `/api/collections`: a session that `requireInstanceAdmin` admits in the tenant
 * the socket opened in — a delegated tenant admin outside the root tenant is
 * refused there, and so here — or a key `apiKeyMayWatchSchema` admits.
 */
async function socketIsSchemaAdmin(conn: WSConnection): Promise<boolean> {
  const tenantId = conn.tenantId;
  if (conn.authType === 'api_key') return apiKeyMayWatchSchema(conn.user, tenantId);
  if (!tenantId) return false;
  return runWithDomain(tenantId, () => requireInstanceAdmin(conn.userId));
}

/** Read for a collection, schema admin for `SCHEMA_CHANNEL`. Throws on a failed lookup. */
function socketMayHear(ws: object, conn: WSConnection, name: string): Promise<boolean> {
  return name === SCHEMA_CHANNEL ? socketIsSchemaAdmin(conn) : socketMayReadCached(ws, conn, name);
}

/** No channel of `channel`'s collection left: its scope goes, so no sweep keeps a stale one. */
function forgetUnsubscribed(conn: WSConnection, channel: unknown): void {
  if (typeof channel !== 'string') return;
  const collection = channel.split(':')[0];
  if (![...conn.subscriptions].some((ch) => ch.split(':')[0] === collection)) {
    conn.access.delete(collection!);
  }
}

/** The subscribe gate: a lookup that throws denies the subscription. */
function socketMaySubscribe(ws: object, conn: WSConnection, collectionName: string) {
  return socketMayHear(ws, conn, collectionName).catch((err) => {
    console.error(`[ws] denied subscribe to "${collectionName}": access lookup failed:`, err);
    return false;
  });
}

/**
 * Re-check every open subscription after a policy change, and end the ones the
 * subscriber may no longer read.
 *
 * The fan-out is synchronous and cannot ask Casbin per event, so without this a
 * revoke reached an open socket only when its client resubscribed: a member
 * whose read on a collection was taken away kept receiving its writes for as
 * long as the socket stayed open.
 *
 * A lookup that throws is not a revoke. Dropping the subscription on a
 * transient error sends the client back to a subscribe gate that, during the
 * same outage, refuses it — and nothing resubscribes after `forbidden`. So the
 * subscription stays, the sweep goes on to the other connections, and the
 * answer `true` ("a lookup failed") makes `revalidateSockets`, which serializes
 * this, run it again shortly.
 */
export async function revalidateWsSubscriptions(): Promise<boolean> {
  let failed = false;
  for (const [connId, conn] of [...connections]) {
    if (await recheckSubscriptions(connId, conn)) failed = true;
  }
  return failed;
}

/** One connection's share of `revalidateWsSubscriptions`; `true` = a lookup failed. */
async function recheckSubscriptions(connId: string, conn: WSConnection): Promise<boolean> {
  let failed = false;
  const collections = new Set([...conn.subscriptions].map((ch) => ch.split(':')[0]!));
  for (const collection of collections) {
    let allowed: boolean;
    try {
      // Row rules, column permissions and alters too: `resolveSocketAccess`
      // re-resolves the gate, so a rule written since the subscribe reaches the
      // socket without its client resubscribing, and an alter registered since
      // ends the subscription as at subscribe. Replaced only on success — a
      // lookup that throws leaves the rules it had in force.
      allowed = await socketMayHear(conn.ws, conn, collection);
    } catch (err) {
      console.error(`[ws] permission recheck of "${collection}" failed; retrying:`, err);
      failed = true;
      continue;
    }
    if (allowed) continue;
    const dropped = [...conn.subscriptions].filter((ch) => ch.split(':')[0] === collection);
    for (const ch of dropped) {
      conn.subscriptions.delete(ch);
      unindexSubscription(ch, connId);
    }
    conn.access.delete(collection);
    try {
      conn.ws.send(
        JSON.stringify({ type: 'unsubscribed', collections: dropped, reason: 'forbidden' }),
      );
    } catch {
      /* socket already gone — cleanupSocket handles it */
    }
  }
  return failed;
}

/**
 * Close every socket whose session or API key no longer authenticates — signed
 * out, revoked, expired, its user barred or deleted, its key revoked or its
 * creator barred — or whose tenant is no longer active, or its user no longer a
 * member there (`stillInTenant`). One batched lookup per question for all of
 * them.
 *
 * Closed, not trimmed: the client's reconnect meets the upgrade's 401. A lookup
 * that throws closes nothing and answers `true`, as `revalidateWsSubscriptions`
 * does, so `revalidateSockets` retries.
 */
export async function closeUnauthenticatedWs(): Promise<boolean> {
  const conns = [...connections];
  if (conns.length === 0 || !wsDb) return false;
  let found: Awaited<ReturnType<typeof stillAuthenticated<RealtimePrincipal>>>;
  let inTenant: (conn: WSConnection) => boolean;
  try {
    found = await stillAuthenticated(
      wsDb,
      conns.flatMap(([, c]) => (c.principal ? [c.principal] : [])),
    );
    inTenant = await stillInTenant(
      wsDb,
      conns.map(([, c]) => c),
    );
  } catch (err) {
    console.error('[ws] principal recheck failed; retrying:', err);
    return true;
  }
  let failed = false;
  for (const [connId, conn] of conns) {
    if (!conn.principal || !found.live.has(conn.principal) || !inTenant(conn)) {
      // Out of the registry first, so no event reaches it while the close runs.
      cleanupSocket(conn.ws);
      try {
        conn.ws.close(4001, 'Unauthorized');
      } catch {
        /* already closed */
      }
      continue;
    }
    // A key whose scopes or RLS exemption changed since the upgrade: take the
    // grants as they are now and re-check its subscriptions against them —
    // here, whatever the sweep's scope, and past the cached subscribe answers.
    const grants = conn.principal.kind === 'api_key' && found.keys.get(conn.principal.keyId);
    if (
      grants &&
      (JSON.stringify(grants.scopes) !== JSON.stringify(conn.user.scopes) ||
        grants.rlsBypass !== (conn.user.rlsBypass === true))
    ) {
      conn.user = { ...conn.user, scopes: grants.scopes, rlsBypass: grants.rlsBypass };
      wsPermCache.set(conn.ws, new Map());
      if (await recheckSubscriptions(connId, conn)) failed = true;
    }
  }
  return failed;
}

/**
 * Close every socket with 1012 (service restart), so clients reconnect — to
 * the instance that now serves. Used when single-instance mode retires this one.
 */
export function closeAllWs(): void {
  for (const [, conn] of [...connections]) {
    cleanupSocket(conn.ws);
    try {
      conn.ws.close(1012, 'Service Restart');
    } catch {
      /* already closed */
    }
  }
}

/** Test-only: seed / inspect the in-process WS registries. */
export function _wsPermCacheForTests() {
  // `indexSubscription` is part of the seam because a connection that is in
  // `connections` but not in `subscriptionIndex` receives nothing — a probe
  // that forgot it would pass while the fan-out leaked.
  return { wsPermCache, connections, WS_PERM_CACHE_TTL_MS, indexSubscription };
}

/** This socket's person, for the presence of the records they open. */
function presentOn(
  ws: WSConnection['ws'],
  user: RealtimeUser,
  name: string,
  tenantId: string | null,
): PresenceClient {
  const tell = (frame: object) => {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      /* socket already gone — cleanupSocket handles it */
    }
  };
  return {
    user,
    name,
    tenantId,
    send: (channel, users) => tell({ type: 'presence', channel, users }),
    dropped: (channel) => tell({ type: 'unsubscribed', channel, reason: 'forbidden' }),
  };
}

export const websocketHandler = {
  /**
   * Bun defaults this to 16MB, and every byte of it reaches `JSON.parse` in
   * `message` below. The protocol here is subscribe/unsubscribe/ping frames —
   * a few hundred bytes with a long collection list. 64KB is generous for that
   * and takes a cheap memory-amplification lever away from an authenticated
   * client.
   */
  maxPayloadLength: 64 * 1024,

  /**
   * Per-connection send buffer. Bun also defaults this to 16MB but does NOT
   * close on reaching it, so a client that stops reading while subscribed to a
   * busy collection parks 16MB of engine memory for as long as it stays
   * connected. Dropping the socket is the right answer: realtime is a
   * best-effort stream and the client reconnects and resubscribes.
   */
  backpressureLimit: 1024 * 1024,
  closeOnBackpressureLimit: true,

  /**
   * Explicit rather than inherited: this is the only thing reaping half-open
   * sockets from `connections` + `subscriptionIndex`, since a peer that
   * vanishes without a FIN fires neither `close` nor `error`. Bun's own
   * `sendPings` (default true) keeps healthy idle connections under the limit
   * at the protocol layer, so no application-level heartbeat is needed.
   */
  idleTimeout: 120,

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  open(ws: any) {
    const { id, userId, name, user, tenantId, authType, principal, sweepGen } = ws.data ?? {};
    if (!id || !userId || !principal) {
      // Should never happen — the /api/ws route enforces auth before upgrade.
      ws.close(4001, 'Unauthorized');
      return;
    }

    connections.set(id, {
      userId,
      user: user ?? { id: userId },
      tenantId: tenantId ?? null,
      ws,
      subscriptions: new Set(), // no default subscriptions — clients must explicitly subscribe
      connectedAt: Date.now(),
      authType: authType === 'api_key' ? 'api_key' : 'session',
      principal,
      access: new Map(),
      ...(authType === 'api_key'
        ? {}
        : { person: presentOn(ws, user ?? { id: userId }, name ?? '', tenantId ?? null) }),
    });
    wsPermCache.set(ws, new Map());
    if (sweepGen !== sweepGeneration()) revalidateSockets('principals');

    ws.send(
      JSON.stringify({
        type: 'connected',
        connectionId: id,
        userId,
        timestamp: Date.now(),
      }),
    );
  },

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async message(ws: any, message: string | Buffer) {
    const conn = connections.get(ws.data?.id);
    if (!conn) return;

    try {
      const msg = JSON.parse(typeof message === 'string' ? message : message.toString());

      switch (msg.type) {
        case 'subscribe': {
          // Support both { type:'subscribe', collections:['posts','orders'] }
          // and { type:'subscribe', channel:'posts:insert' }
          if (Array.isArray(msg.collections)) {
            const allowed: string[] = [];
            const denied: string[] = [];
            let resweep = false;
            for (const col of msg.collections) {
              if (col === '*') {
                denied.push(col);
                continue;
              }
              const collectionName = typeof col === 'string' ? col.split(':')[0] : null;
              if (!collectionName) {
                denied.push(col);
                continue;
              }

              // Before the check: a sweep that ran between it and the
              // registration below could not see this subscription.
              const sweep = sweepGeneration();
              const canRead = await socketMaySubscribe(ws, conn, collectionName);
              if (sweep !== sweepGeneration()) resweep = true;

              if (canRead) {
                conn.subscriptions.add(col);
                indexSubscription(col, ws.data.id);
                allowed.push(col);
              } else {
                denied.push(col);
                forgetUnsubscribed(conn, col);
              }
            }
            ws.send(JSON.stringify({ type: 'subscribed', collections: allowed, denied }));
            if (resweep) revalidateSockets('all', false);
          } else if (presenceChannel(msg.channel)) {
            const { person } = conn;
            const joined = !!person && !!wsDb && (await joinPresence(wsDb, person, msg.channel));
            ws.send(
              JSON.stringify(
                joined
                  ? { type: 'subscribed', channel: msg.channel }
                  : {
                      type: 'error',
                      channel: msg.channel,
                      message: `No read permission for "${msg.channel}"`,
                    },
              ),
            );
          } else if (typeof msg.channel === 'string') {
            // `*:insert` too: it passed a god's permission check and was stored,
            // but fan-out matches channels by collection, so it never delivered.
            if (msg.channel.split(':')[0] === '*') {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  message: 'Wildcard subscriptions are not allowed',
                }),
              );
              break;
            }
            const collectionName = msg.channel.split(':')[0];
            const sweep = sweepGeneration();
            const canRead = await socketMaySubscribe(ws, conn, collectionName);
            if (canRead) {
              conn.subscriptions.add(msg.channel);
              indexSubscription(msg.channel, ws.data.id);
              ws.send(JSON.stringify({ type: 'subscribed', channel: msg.channel }));
              if (sweep !== sweepGeneration()) revalidateSockets('all', false);
            } else {
              forgetUnsubscribed(conn, msg.channel);
              ws.send(
                JSON.stringify({
                  type: 'error',
                  message: `No read permission for "${collectionName}"`,
                }),
              );
            }
          }
          break;
        }

        case 'unsubscribe': {
          if (Array.isArray(msg.collections)) {
            for (const col of msg.collections) {
              conn.subscriptions.delete(col);
              unindexSubscription(col, ws.data.id);
              forgetUnsubscribed(conn, col);
            }
            ws.send(JSON.stringify({ type: 'unsubscribed', collections: msg.collections }));
          } else if (presenceChannel(msg.channel)) {
            if (conn.person) leavePresence(conn.person, msg.channel);
            ws.send(JSON.stringify({ type: 'unsubscribed', channel: msg.channel }));
          } else if (typeof msg.channel === 'string') {
            conn.subscriptions.delete(msg.channel);
            unindexSubscription(msg.channel, ws.data.id);
            forgetUnsubscribed(conn, msg.channel);
            ws.send(JSON.stringify({ type: 'unsubscribed', channel: msg.channel }));
          }
          break;
        }

        case 'ping':
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          break;

        default:
          ws.send(JSON.stringify({ type: 'error', message: 'Unknown message type' }));
      }
    } catch {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
    }
  },

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  close(ws: any) {
    cleanupSocket(ws);
  },

  // Bun's WebSocket handler fires `error` when the socket dies before
  // `close` runs (e.g. ETIMEDOUT, abrupt TCP RST). Without an explicit
  // handler the connection state lingers in `connections` and
  // `subscriptionIndex` until the next broadcast tries to send and
  // catches a write error. We treat error as a close so cleanup is
  // symmetric and the indices don't leak entries.
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  error(ws: any, err: unknown) {
    console.warn('[ws] socket error:', err instanceof Error ? err.message : String(err));
    cleanupSocket(ws);
  },
};

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function cleanupSocket(ws: any): void {
  if (ws.data?.id) {
    const conn = connections.get(ws.data.id);
    if (conn) unindexAllSubscriptions(ws.data.id, conn.subscriptions);
    if (conn?.person) leavePresence(conn.person);
    connections.delete(ws.data.id);
  }
  wsPermCache.delete(ws);
}

// ── Broadcast helpers ─────────────────────────────────────────────────────────
// Called by data.ts and other routes to push realtime events to subscribers.

/**
 * Broadcast a CRUD event to all WebSocket clients subscribed to the collection.
 * Subscription matching: '*', 'collection_name', or 'collection_name:event'.
 * The frame is `{ type, collection, event, id, data?, timestamp }`.
 */
export function broadcastEvent(
  collection: string,
  event: 'insert' | 'update' | 'delete',
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: any,
  tenantId: string | null = null,
  withData = true,
  partial = false,
): void {
  // Here because every record event passes here, this instance's and the others'.
  if (event !== 'insert') presenceRecordChanged(collection, data?.id);
  // ADR 0036 decision 3: an event always names its record and may carry no
  // data. `withData` is the engine's choice, never the client's; without it the
  // gate still runs on `data` and the subscriber reads the record by `id`.
  // `partial`: `data` is only what a trimmed bus message kept — `id` and the
  // row-rule columns (decision 4) — so a gate that reads other columns, an
  // extension's entity-access check, cannot decide and refuses.
  const frame = (visible: unknown) =>
    JSON.stringify({
      type: 'event',
      collection,
      event,
      id: data?.id,
      data: withData ? visible : undefined,
      timestamp: Date.now(),
    });
  const payload = frame(data);
  const specificChannel = `${collection}:${event}`;
  const wildcardChannel = `${collection}:*`;

  // Use subscription index for O(subscribers) instead of O(all connections)
  const sent = new Set<string>();
  const stale: Array<{ channel: string; connId: string }> = [];
  for (const channel of [collection, wildcardChannel, specificChannel]) {
    const connIds = subscriptionIndex.get(channel);
    if (!connIds) continue;
    for (const connId of connIds) {
      if (sent.has(connId)) continue;
      sent.add(connId);
      const conn = connections.get(connId);
      if (!conn) {
        // Stale index entry — the close/error handler missed it (e.g.
        // the socket was killed by the kernel without firing either).
        // Prune so the index doesn't grow unbounded across reconnects.
        stale.push({ channel, connId });
        continue;
      }
      // The subscriber's own row policies and column permissions, applied by
      // the same helpers the REST and SSE paths use. Without them this door
      // delivered rows the API would have filtered and columns it would have
      // stripped.
      //
      // No entry means nothing resolved what this socket may see, so it gets
      // nothing — not everything. Subscribing always resolves one; this is the
      // backstop for a path that someday does not. A scope from before the
      // latest rule change, or while the bus is down, delivers nothing either.
      const scope = conn.access.get(collection);
      if (!scope || !realtimeScopeCurrent(scope.generation)) continue;
      // The tenants this socket reads, as `GET` reads them (DR-33): its own and,
      // by its reach, the subtree or list. Never another tenant's write; NULL
      // matches only NULL.
      if (!scope.reaches(tenantId ?? null)) continue;
      if (partial && scope.entityChecks) continue;
      inOrder(conn, scope.admits(data), () => {
        // Again at send: one queued behind an async verdict may outlive its scope.
        if (!realtimeScopeCurrent(scope.generation)) return;
        const visible = scope.shape(data);
        const body = !withData || visible === data ? payload : frame(visible);
        try {
          conn.ws.send(body);
        } catch {
          // Connection dead — close/error will fire eventually and call
          // cleanupSocket. Until then, the next broadcast won't loop
          // forever because `connections.get` returns undefined above.
        }
      });
    }
  }
  for (const { channel, connId } of stale) unindexSubscription(channel, connId);
}

/**
 * Tell every socket subscribed to `SCHEMA_CHANNEL` that a collection was
 * created, altered or dropped. The name and the verb only: no field definitions
 * — a watcher re-reads `/api/collections`, which is gated. No tenant filter:
 * collections are instance-wide (`zvd_collections` has no tenant), so a god on
 * any tenant's host must hear it. Whether each socket may hear it was decided at
 * subscribe and is re-decided by every sweep — that gate is the only filter.
 */
export function broadcastSchemaChange(collection: string, action: SchemaChangeAction): void {
  const connIds = subscriptionIndex.get(SCHEMA_CHANNEL);
  if (!connIds) return;
  const payload = JSON.stringify({
    type: 'schema:changed',
    collection,
    action,
    timestamp: Date.now(),
  });
  for (const connId of connIds) {
    const conn = connections.get(connId);
    if (!conn) continue;
    try {
      conn.ws.send(payload);
    } catch {
      /* socket already gone — cleanupSocket handles it */
    }
  }
}
