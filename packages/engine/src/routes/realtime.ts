import { Hono } from 'hono';
import { guardSession } from '../lib/admin-guard.js';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Database } from '../db/index.js';
import { auth } from '../lib/auth.js';
import {
  checkPermission,
  DEFAULT_TENANT_ID,
  isGodUser,
  isTenantAdmin,
  permissionGeneration,
  realtimeScopeCurrent,
  revalidateSockets,
  runWithDomain,
  sweepGeneration,
  stillInTenant,
} from '../lib/tenancy/index.js';
import {
  authenticate,
  checkAccess,
  isApiKeyPrincipal,
  realtimeIdentity,
  stillAuthenticated,
  type RealtimePrincipal,
  type RealtimeUser,
} from '../lib/data/index.js';
import { inOrder, realtimeScope, type RealtimeScope } from '../lib/data/index.js';
import { getCache, ORIGIN_ID } from '../lib/runtime/index.js';

// Standard channel names (mirrors old-repo CHANNELS for SDK compatibility)
export const CHANNELS = {
  DATA_CHANGES: 'zveltio:data:*',
  NOTIFICATIONS: 'zveltio:notifications',
  SYSTEM: 'zveltio:system',
} as const;

interface SubscriptionFilter {
  field: string;
  op: 'eq' | 'neq' | 'in';
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  value: any;
}

interface StreamSub {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  stream: any;
  collections: string[]; // empty = all
  recordId?: string; // filter to specific record ID
  filters: SubscriptionFilter[]; // field-level filters on the record payload
  /**
   * Tenant id at the time the subscription was opened. Required for
   * cross-tenant isolation in `broadcastDataEvent`: without it a
   * subscriber in tenant A would receive every write made to the
   * same-named collection (e.g. `contacts`) in every other tenant.
   * `null` for single-tenant deployments.
   */
  tenantId: string | null;
  /**
   * The non-data channels this subscription was authorized for, exactly as
   * `?channel=` asked for them. `broadcastSSE` fanned out to every open
   * stream without consulting anything, so a presence join in one tenant was
   * delivered to every connected client on the instance — including tenants
   * that had never heard of the channel.
   */
  channels: string[];
  /**
   * Row and column authorisation, resolved once when the stream opened.
   *
   * Subscribing checked `checkPermission(user, collection, 'read')` and nothing
   * else, while the REST list path applies three layers: the permission, the
   * row policies in `zv_rls_policies`, and column permissions. So a user
   * restricted by policy to their own records — the ordinary case the feature
   * exists for — received every write to the collection over SSE, with every
   * column, including ones the API would have stripped. The same collection,
   * read through a different door, answered a different question.
   *
   * Resolved at subscribe time rather than per event: the alternative is two
   * database lookups per subscriber per write. A policy change re-resolves it
   * in `revalidateSseStreams`, which ends the stream when the answer moved.
   */
  access: StreamAccess;
  /** How `access` was resolved for `user`, for the sweep to ask again. */
  resolveAccess: (user: RealtimeUser) => Promise<StreamAccess>;
  /**
   * The wildcard stream names no collection up front, so its gate is resolved
   * on the first event for each collection and kept until the next sweep. It
   * used to have none: `access` was empty and the fan-out delivered every row
   * and column of every collection.
   */
  lazyAccess: Map<string, Promise<RealtimeScope>>;
  /** The gate for one collection, for `user` as it is now. */
  resolveOne: (collection: string) => Promise<RealtimeScope>;
  /** Delivery queue while an async verdict is pending (`inOrder`). */
  pending?: Promise<void>;
  /** The session or API key the stream opened with — `closeUnauthenticatedSse` re-asks it. */
  principal: RealtimePrincipal;
  /**
   * Who the stream reads as — the user `checkAccess` and the row rules see, as
   * on the WebSocket (`realtimeIdentity`). A key's `scopes` and `rlsBypass` are
   * replaced by `closeUnauthenticatedSse` when the key's row changes.
   */
  user: RealtimeUser;
}

/**
 * May `user` hear the wildcard stream or a non-data channel? A tenant admin
 * only — never an API key: no scope names a channel. So presence and broadcast
 * channels stay with people; a program has no presence.
 */
function mayHearEverything(user: RealtimeUser): Promise<boolean> {
  return isApiKeyPrincipal(user) ? Promise.resolve(false) : isTenantAdmin(user.id);
}

/** The read gate per collection the stream delivers. */
type StreamAccess = Map<string, RealtimeScope>;

/**
 * What a stream's access means for delivery, comparable across two lookups.
 * Hidden columns only — a read-only column is still delivered.
 */
function accessKey(access: StreamAccess): string {
  return JSON.stringify(
    [...access].map(([col, a]) => [
      col,
      a.rls.map((f) => JSON.stringify(f)).sort(),
      [...a.columns.hidden].sort(),
      a.altersRestrict,
    ]),
  );
}

// Active SSE connections: userId → Set of subscriptions
const connections = new Map<string, Set<StreamSub>>();

/** The handle `realtimeRoutes` was given — the sweep runs outside any request. */
let sseDb: Database | null = null;

/**
 * Redis channel name, namespaced by tenant.
 *
 * Channel names are user-facing strings: `zveltio:presence:standup` means the
 * same thing in every tenant, so with one Valkey behind several engine
 * instances a publish in tenant A was delivered to subscribers in tenant B.
 * In-process delivery was already tenant-checked; the cache path was the way
 * around it. `null` (single-tenant) keeps the bare name so existing
 * deployments and any external subscriber keep working.
 */
function busChannel(tenantId: string | null, channel: string): string {
  return tenantId ? `t:${tenantId}:${channel}` : channel;
}

/** Undo `busChannel` — the message handler needs the logical name back. */
function stripBusNamespace(channel: string): string {
  return channel.replace(/^t:[0-9a-fA-F-]{36}:/, '');
}

function ctxTenantId(c: Context): string | null {
  return (c.get('tenant') as { id?: string } | null)?.id ?? null;
}

// ── Presence ──────────────────────────────────────────────────────────────────
// In-memory fallback when Valkey is unavailable.
//
// Keyed by the SAME `presenceKey(tenantId, channel)` the Valkey path uses, and
// that is not a tidiness point. This map used to be keyed on the bare channel
// while the Valkey path was tenant-scoped, so an instance with no cache — the
// default for a small self-hosted install, and also any instance whose cache
// call happens to throw, since every branch below falls through to here — served
// one tenant's roster to another for any channel name they shared. Channel names
// are guessable (`zvd_invoices`, `record:zvd_salaries:<id>`), and as the listing
// route says: the roster is the disclosure, not the join.
const presenceStore = new Map<string, Map<string, number>>();
const PRESENCE_TTL_MS = 60_000; // consider user offline after 60s without heartbeat

function presenceCleanup(key: string) {
  const members = presenceStore.get(key);
  if (!members) return;
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  for (const [uid, ts] of members) {
    if (ts < cutoff) members.delete(uid);
  }
  if (members.size === 0) presenceStore.delete(key);
}

/**
 * The Valkey key a channel's presence set lives under.
 *
 * It was `presence:${channel}`, with no tenant in it. Channel names are
 * user-facing strings, so two tenants that both have a `standup` channel shared
 * one set: each saw the other's members join and leave, with the userId and the
 * display metadata attached. The SSE bus was carefully tenant-scoped; the store
 * behind it was not.
 *
 * A function rather than three template literals, because the bug was that one
 * of three places could differ — and two of them did not even take a tenant.
 */
function presenceKey(tenantId: string | null, channel: string): string {
  return `presence:${tenantId ?? 'default'}:${channel}`;
}

/**
 * The Valkey key a member's display metadata lives under.
 *
 * The comment above says the fix was a function "because the bug was that one
 * of three places could differ". It was written while three template literals
 * for THIS key were left in place, one line below — same bug, same function,
 * untouched. The set got a tenant and the metadata beside it did not.
 *
 * Nothing reads this hash today, so the omission disclosed nothing: the key
 * carries a userId and the value is that user's own name and email. It is
 * being fixed because the first feature that reads it back — showing names in
 * a presence list, the obvious next step — turns a dormant inconsistency into
 * a cross-tenant leak, and whoever writes that reader will have no reason to
 * suspect the key underneath them is unscoped.
 */
function presenceMetaKey(tenantId: string | null, channel: string, userId: string): string {
  return `presence_meta:${tenantId ?? 'default'}:${channel}:${userId}`;
}

/**
 * Test seam for the presence key shape.
 *
 * Exported rather than reached through a `mock.module` on the runtime: mocking
 * `getCache` globally replaces it for every other test file in the same
 * `bun test` run — measured at 53 unrelated failures — and these functions
 * already take the cache as their first argument, so no mock is needed to
 * observe what they write.
 */
/**
 * Test seam for the SSE subscriber registry.
 *
 * The harness drives the app through `app.request`, whose response body does
 * not surface writes made after the first flush — measured: a stream was open,
 * `broadcastDataEvent` ran against it, and the body read back held only the
 * `connected` frame. So a test that asserts on the HTTP body cannot tell
 * delivery from silence. Reaching the subscription itself can.
 */
export const _sseConnectionsForTests = () => connections;

export const _presenceInternals = {
  join: (...args: Parameters<typeof presenceJoin>) => presenceJoin(...args),
  leave: (...args: Parameters<typeof presenceLeave>) => presenceLeave(...args),
};

async function presenceJoin(
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  cache: any,
  tenantId: string | null,
  channel: string,
  userId: string,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  meta: Record<string, any>,
) {
  const ts = Date.now();
  if (cache) {
    try {
      const key = presenceKey(tenantId, channel);
      await cache.zadd(key, ts, userId);
      await cache.pexpire(key, PRESENCE_TTL_MS * 2);
      // Store user meta as hash
      const metaKey = presenceMetaKey(tenantId, channel, userId);
      await cache.hset(metaKey, meta);
      await cache.pexpire(metaKey, PRESENCE_TTL_MS * 2);
      return;
    } catch {
      /* fall through to in-memory */
    }
  }
  const fallbackKey = presenceKey(tenantId, channel);
  if (!presenceStore.has(fallbackKey)) presenceStore.set(fallbackKey, new Map());
  presenceStore.get(fallbackKey)!.set(userId, ts);
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
async function presenceLeave(cache: any, tenantId: string | null, channel: string, userId: string) {
  if (cache) {
    try {
      await cache.zrem(presenceKey(tenantId, channel), userId);
      await cache.del(presenceMetaKey(tenantId, channel, userId));
      return;
    } catch {
      /* fall through */
    }
  }
  presenceStore.get(presenceKey(tenantId, channel))?.delete(userId);
}

async function presenceList(
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  cache: any,
  tenantId: string | null,
  channel: string,
): Promise<Array<{ userId: string; lastSeen: number }>> {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  if (cache) {
    try {
      const key = presenceKey(tenantId, channel);
      await cache.zremrangebyscore(key, 0, cutoff);
      const members: string[] = await cache.zrange(key, 0, -1, 'WITHSCORES');
      const result: Array<{ userId: string; lastSeen: number }> = [];
      for (let i = 0; i < members.length; i += 2) {
        result.push({ userId: members[i], lastSeen: parseInt(members[i + 1]) });
      }
      return result;
    } catch {
      /* fall through */
    }
  }
  const fallbackKey = presenceKey(tenantId, channel);
  presenceCleanup(fallbackKey);
  const members = presenceStore.get(fallbackKey);
  if (!members) return [];
  return [...members.entries()].map(([userId, lastSeen]) => ({ userId, lastSeen }));
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function matchesSub(sub: StreamSub, collection: string, event: string, record: any): boolean {
  if (
    sub.collections.length > 0 &&
    !sub.collections.includes(collection) &&
    !sub.collections.includes(`${collection}:${event}`)
  )
    return false;
  return !(sub.recordId && record?.id !== sub.recordId);
}

/** A filter's value and a record's, compared as the list compares them: `5` and `"5"` are one. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const text = (v: unknown) =>
    v instanceof Date ? v.toISOString() : typeof v === 'object' ? null : String(v);
  return text(a) !== null && text(a) === text(b);
}

/**
 * The subscriber's `?filter=`, against the record as the subscriber may see it.
 * Checked against the raw record, a filter on a hidden column told the
 * subscriber its value: the event arrived exactly when the guess was right.
 */
function matchesFilters(
  sub: StreamSub,
  visible: Record<string, unknown>,
  partial: boolean,
): boolean {
  for (const f of sub.filters) {
    // A partial record (a trimmed bus message) may lack the column: undecidable, so no.
    if (partial && !(f.field in visible)) return false;
    const val = visible[f.field];
    if (f.op === 'eq' && !sameValue(val, f.value)) return false;
    if (f.op === 'neq' && sameValue(val, f.value)) return false;
    if (f.op === 'in' && !(Array.isArray(f.value) && f.value.some((v) => sameValue(val, v))))
      return false;
  }
  return true;
}

/**
 * Broadcast a data event — applies per-subscription filtering before
 * sending. `tenantId` constrains delivery to subscribers whose reach
 * includes that tenant (`RealtimeScope.reaches`); pass `null` only for legacy
 * single-tenant deployments. Without this scoping, a subscriber to
 * `contacts` in tenant A would receive every contact write made in
 * every tenant (the SSE stream and the cache channel name both use
 * just the collection slug).
 */
export function broadcastDataEvent(
  collection: string,
  event: string,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  record: any,
  tenantId: string | null = null,
  withData = true,
  partial = false,
): void {
  // ADR 0036 decision 3, as in `broadcastEvent`: `id` always, `data` when the
  // engine chooses to send it. The gate and the filters still run on `record`.
  // `partial`: `record` is only what a trimmed bus message kept (decision 4), so
  // an entity-access check or a `?filter=` on a column it lacks cannot decide,
  // and refuses.
  const frame = (visible: unknown) =>
    JSON.stringify({
      channel: `zveltio:data:${collection}`,
      event,
      collection,
      id: record?.id,
      data: withData ? visible : undefined,
      timestamp: new Date().toISOString(),
    });
  const payload = frame(record);

  for (const [, subs] of connections) {
    for (const sub of subs) {
      if (!matchesSub(sub, collection, event, record)) continue;

      // The subscriber's read gate — row policies, extension alters, entity
      // access and column permissions, as on the REST list path. Without it the
      // stream delivered rows and columns the API would have withheld.
      const write = (scope: RealtimeScope) => {
        // Again at send: one queued behind an async verdict may outlive its scope.
        if (!realtimeScopeCurrent(scope.generation)) return;
        const visible = scope.shape(record);
        if (!matchesFilters(sub, visible, partial)) return;
        const body = !withData || visible === record ? payload : frame(visible);
        try {
          sub.stream.writeSSE({ data: body, event: 'data' });
        } catch {
          /* client disconnected */
        }
      };
      // A scope from before the latest rule change, or while the bus is down,
      // delivers nothing until the sweep re-resolves it.
      // Each path asks `reaches`: the write's tenant must be one this stream
      // reads, as `GET` reads it (DR-33) — never another tenant's write, and
      // NULL matches only NULL.
      const scope = sub.access.get(collection);
      if (scope) {
        if (realtimeScopeCurrent(scope.generation) && scope.reaches(tenantId ?? null)) {
          if (!partial || !scope.entityChecks)
            inOrder(sub, scope.admits(record), () => write(scope));
        }
      } else if (sub.collections.length === 0) {
        // The wildcard stream: resolved on first use, under the stream's tenant.
        // A lookup that fails drops the event and is retried on the next one.
        let lazy = sub.lazyAccess.get(collection);
        if (!lazy) {
          lazy = runWithDomain(sub.tenantId ?? DEFAULT_TENANT_ID, () => sub.resolveOne(collection));
          lazy.catch(() => sub.lazyAccess.delete(collection));
          sub.lazyAccess.set(collection, lazy);
        }
        let resolved: RealtimeScope | undefined;
        const verdict = lazy.then((s) => {
          resolved = s;
          return (
            realtimeScopeCurrent(s.generation) &&
            s.reaches(tenantId ?? null) &&
            (!partial || !s.entityChecks) &&
            s.admits(record)
          );
        });
        inOrder(sub, verdict, () => write(resolved!));
      }
      // Otherwise nothing resolved what this stream may see: it gets nothing.
    }
  }
}

/** `?channel=data:<collection>[:event]` — gated as a read on the collection. */
const DATA_CHANNEL = /^zveltio:data:([a-zA-Z0-9_]+)(?::[a-zA-Z0-9_]+)?$/;

/**
 * Does everything this stream was opened with still pass the gate in `/stream`,
 * and resolve to the row rules and column permissions it is filtering with?
 *
 * Those used to be read once, at open: a rule written afterwards reached the
 * stream only when its client reconnected. A change ends the stream rather than
 * swapping the snapshot, for the reason `revalidateSseStreams` gives.
 */
function streamStillAllowed(sub: StreamSub): Promise<boolean> {
  const reads = new Set(sub.collections.map((col) => col.split(':')[0]!));
  let needsAdmin = sub.collections.length === 0; // the wildcard stream
  for (const ch of sub.channels) {
    const m = DATA_CHANNEL.exec(ch);
    if (m) reads.add(m[1]!);
    else needsAdmin = true;
  }
  // The stream captured its tenant when it opened; the request that held the
  // domain is long gone.
  return runWithDomain(sub.tenantId ?? DEFAULT_TENANT_ID, async () => {
    if (needsAdmin && !(await mayHearEverything(sub.user))) return false;
    // `checkAccess`: Casbin for a session, the scopes for a key.
    for (const col of reads) if (!(await checkAccess(sseDb!, sub.user, col, 'read'))) return false;
    const fresh = await sub.resolveAccess(sub.user);
    if (accessKey(fresh) !== accessKey(sub.access)) return false;
    // The same rules, resolved now: current again, so the stream delivers.
    sub.access = fresh;
    return true;
  });
}

/**
 * Re-check every open SSE stream after a policy change, and end the ones whose
 * subscriber may no longer read what the stream delivers.
 *
 * The stream's subscription set is its URL, so a revoke ends it rather than
 * trims it: the client's reconnect goes back through `/stream`, which answers
 * with the collections it may still read (`denied` lists the rest) or 403, and
 * resolves row and column rules afresh.
 *
 * A lookup that throws is not a revoke. Ending every stream on a transient
 * error would send each client into a gate that, during the same outage,
 * refuses it — and an `EventSource` does not retry a 403. So the stream stays
 * and the answer `true` ("a lookup failed") makes `revalidateSockets`, which
 * serializes this, run it again shortly; a revoke lands once lookups recover.
 */
export async function revalidateSseStreams(): Promise<boolean> {
  let failed = false;
  for (const [, subs] of [...connections]) {
    for (const sub of [...subs]) {
      let allowed: boolean;
      try {
        allowed = await streamStillAllowed(sub);
      } catch (err) {
        console.error('[realtime] SSE permission recheck failed; retrying:', err);
        failed = true;
        continue;
      }
      // The stream's abort listener leaves the registry synchronously, before
      // any further write can reach it.
      if (!allowed) sub.stream.abort();
      // The wildcard stream's per-collection gates re-resolve on next use.
      else sub.lazyAccess.clear();
    }
  }
  return failed;
}

/** End every stream, so clients reconnect — see `closeAllWs`. */
export function closeAllSse(): void {
  for (const set of [...connections.values()]) for (const sub of [...set]) sub.stream.abort();
}

/**
 * End every stream whose session or API key no longer authenticates — signed
 * out, revoked, expired, its user barred or deleted, its key revoked or its
 * creator barred — or whose tenant is no longer active, or its user no longer a
 * member there (`stillInTenant`). The whole stream: its reconnect meets
 * `/stream`'s 401 (403 for the tenant). One batched lookup per question; a
 * failed one ends nothing and answers `true`, as `revalidateSseStreams` does.
 */
export async function closeUnauthenticatedSse(): Promise<boolean> {
  const subs = [...connections.values()].flatMap((set) => [...set]);
  if (subs.length === 0 || !sseDb) return false;
  let found: Awaited<ReturnType<typeof stillAuthenticated<RealtimePrincipal>>>;
  let inTenant: (sub: (typeof subs)[number]) => boolean;
  try {
    found = await stillAuthenticated(
      sseDb,
      subs.flatMap((s) => (s.principal ? [s.principal] : [])),
    );
    inTenant = await stillInTenant(sseDb, subs);
  } catch (err) {
    console.error('[realtime] SSE principal recheck failed; retrying:', err);
    return true;
  }
  let failed = false;
  for (const sub of subs) {
    if (!sub.principal || !found.live.has(sub.principal) || !inTenant(sub)) {
      sub.stream.abort();
      continue;
    }
    // A key whose scopes or RLS exemption changed since the stream opened: take
    // the grants as they are now and re-check the stream against them, as
    // `closeUnauthenticatedWs` does — ended, not trimmed, if it lost a read.
    const grants = sub.principal.kind === 'api_key' && found.keys.get(sub.principal.keyId);
    if (
      grants &&
      (JSON.stringify(grants.scopes) !== JSON.stringify(sub.user.scopes) ||
        grants.rlsBypass !== (sub.user.rlsBypass === true))
    ) {
      sub.user = { ...sub.user, scopes: grants.scopes, rlsBypass: grants.rlsBypass };
      try {
        if (!(await streamStillAllowed(sub))) sub.stream.abort();
      } catch (err) {
        console.error('[realtime] SSE key recheck failed; retrying:', err);
        failed = true;
      }
    }
  }
  return failed;
}

/**
 * Broadcast a generic (non-data) event to the clients subscribed to `channel`.
 *
 * It used to write to every open stream — every user, every tenant, whatever
 * they had subscribed to. Presence join/leave carries a userId and a display
 * name, and `POST /realtime/broadcast` carries an arbitrary payload, so this
 * handed both to unrelated tenants. The `?channel=` authorization added to the
 * subscribe route decided who *may* receive a channel; nothing then applied
 * that decision at delivery.
 *
 * `tenantId` scopes delivery the way `broadcastDataEvent` does. Equality is
 * required in both directions: null does not match a tenant.
 */
function sendToChannel(
  channel: string,
  event: string,
  payload: string,
  tenantId: string | null,
): void {
  for (const [, subs] of connections) {
    for (const sub of subs) {
      if ((sub.tenantId ?? null) !== (tenantId ?? null)) continue;
      if (!sub.channels.includes(channel)) continue;
      try {
        sub.stream.writeSSE({ data: payload, event });
      } catch {
        /* client disconnected */
      }
    }
  }
}

/** A channel as clients subscribe to it: `broadcast:x` and `zveltio:broadcast:x` are one. */
function channelName(name: string): string {
  return name.startsWith('zveltio:') ? name : `zveltio:${name}`;
}

/** An SSE event name is one line: a line break in it would end the field. */
function isEventName(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !/[\r\n]/.test(value);
}

/** What a subscriber of a non-data channel gets, whichever replica it is connected to. */
function channelFrame(channel: string, event: string, data: unknown): string {
  return JSON.stringify({ channel, event, data, timestamp: new Date().toISOString() });
}

/**
 * Deliver on a non-data channel to every replica: in process here, through
 * Valkey elsewhere. The frame travels whole. The other replicas used to be sent
 * a message of another shape, under another SSE event name, so a client got
 * `presence.join` or not depending on the replica it was connected to.
 */
async function announce(c: Context, channel: string, event: string, data: unknown): Promise<void> {
  const tenantId = ctxTenantId(c);
  const frame = channelFrame(channel, event, data);
  sendToChannel(channel, event, frame, tenantId);
  try {
    await getCache()?.publish(
      busChannel(tenantId, channel),
      JSON.stringify({ originId: ORIGIN_ID, event, frame }),
    );
  } catch {
    /* non-fatal: the streams of this replica have it */
  }
}

/**
 * Parse ?filter={"status":"published"} or ?filter={"status":{"neq":"draft"}}
 * into SubscriptionFilter[]; every operator on a field applies. A filter the
 * stream cannot evaluate is an error, never dropped (ADR 0019 decision 6):
 * malformed JSON was read as "no filter" and delivered every event, and
 * `{"price":{"gt":50}}` was read as `eq` 50.
 */
export function parseSubFilters(
  raw: string | undefined,
): { ok: true; filters: SubscriptionFilter[] } | { ok: false; error: string } {
  if (!raw) return { ok: true, filters: [] };
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    obj = undefined;
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: "Malformed filter: 'filter' must be a JSON object" };
  }
  const filters: SubscriptionFilter[] = [];
  for (const [field, value] of Object.entries(obj)) {
    if (field === '_or' || field === '_and') {
      return { ok: false, error: `'${field}' is not supported on a stream` };
    }
    // `customer.city`: an event carries one record, so `neq` matched every one.
    if (field.includes('.')) {
      return { ok: false, error: `'${field}' names a related record: not supported on a stream` };
    }
    if (typeof value !== 'object' || value === null) {
      filters.push({ field, op: 'eq', value });
      continue;
    }
    if (Array.isArray(value)) {
      return { ok: false, error: `Filter on '${field}' is a list; use {"in": [...]}` };
    }
    for (const [op, val] of Object.entries(value)) {
      if (op !== 'eq' && op !== 'neq' && op !== 'in') {
        return {
          ok: false,
          error: `Filter operator '${op}' on '${field}' is not supported on a stream (eq, neq, in)`,
        };
      }
      filters.push({ field, op, value: val });
    }
  }
  return { ok: true, filters };
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function realtimeRoutes(_db: Database, _auth: any): Hono {
  sseDb = _db;
  const app = new Hono();

  // GET /stream — SSE endpoint for real-time updates
  // Query params:
  //   ?collection=col1,col2          — subscribe to data collections (empty = all data)
  //   ?channel=broadcast:x,presence:y — subscribe to broadcast/presence channels
  //   ?record_id=uuid                — only events for this record
  //   ?filter={"field":"value"}      — field-level filter on record payload
  app.get('/stream', async (c) => {
    // Read before the gate: a revoke swept while this request is between its
    // checks and its registration would otherwise miss the stream. The sweep
    // generation predates the prefetch's lookup, the session trusted here.
    const gen = permissionGeneration();
    const sweep = c.get('prefetchSweepGen') ?? sweepGeneration();
    // A session, or an API key — validated, principal and user exactly as the
    // WebSocket upgrade takes them (`realtimeIdentity`), so the collection gate
    // below is `checkAccess` (the key's scopes), row rules apply unless the key
    // is exempt, and the sweep re-asks the key as it re-asks the key's sockets.
    // Nobody, or an unknown, revoked, expired or another tenant's key → 401; a
    // session without its token could never be re-asked → 401.
    const authenticated = await authenticate(c, auth, _db);
    const identity = authenticated && realtimeIdentity(authenticated);
    if (!identity) return c.json({ error: 'Unauthorized' }, 401);
    const { principal, user, authType } = identity;

    const userId = user.id;
    const rawCollections = c.req.query('collection')?.split(',').filter(Boolean) ?? [];
    const extraChannels = c.req.query('channel')?.split(',').filter(Boolean).map(channelName) ?? [];
    const recordId = c.req.query('record_id') || undefined;
    const parsedFilters = parseSubFilters(c.req.query('filter'));
    if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);
    const filters = parsedFilters.filters;

    // Permission gate — caller must have data:<collection>:read for every
    // collection they want to stream. Without this, a curl with the
    // session cookie could subscribe to zvd_users / account and receive a
    // mirror of every write that happens there in real time. ws.ts
    // already enforces the same check; realtime.ts (SSE) was missing it.
    //
    // Wildcard streaming (empty collections) is also gated: it's only
    // allowed for admins, since otherwise it would expose data from every
    // collection in the system to any authenticated user.
    if (rawCollections.length === 0) {
      const isAdmin = await mayHearEverything(user).catch(() => false);
      if (!isAdmin) {
        return c.json(
          {
            error: 'Wildcard collection streams require admin; specify ?collection=name1,name2',
          },
          403,
        );
      }
    }
    const collections: string[] = [];
    const denied: string[] = [];
    for (const col of rawCollections) {
      // Collection channel may carry an `:event` suffix (e.g. "orders:insert").
      const base = col.split(':')[0];
      // Reject obviously invalid names early so they never hit Casbin
      if (!base || !/^[a-zA-Z0-9_]+$/.test(base)) {
        denied.push(col);
        continue;
      }
      const canRead = await checkAccess(_db, user, base, 'read').catch(() => false);
      if (canRead) {
        collections.push(col);
      } else {
        denied.push(col);
      }
    }
    if (collections.length === 0 && rawCollections.length > 0) {
      return c.json(
        {
          error: 'No read permission on any of the requested collections',
          // Under `errors`: the problem+json normalizer keeps that member and
          // drops any other, so a bare `denied` never reached the client.
          errors: { denied },
        },
        403,
      );
    }

    // `?channel=` used to be forwarded to Redis unchecked, while `?collection=`
    // went through Casbin above. Since a bare channel is prefixed with
    // `zveltio:`, `?channel=data:zvd_salaries` produced exactly the channel the
    // collection gate exists to protect — the same subscription, one query
    // parameter to the left.
    //
    // A `data:<collection>` channel now needs read on that collection, like any
    // other way of asking for it. Anything else is an internal or
    // extension-owned channel whose contents this route cannot reason about, so
    // it requires instance admin: fail closed on the unknown rather than
    // enumerate what happens to be sensitive today.
    const allowedExtraChannels: string[] = [];
    for (const ch of extraChannels) {
      const dataMatch = DATA_CHANNEL.exec(ch);
      if (dataMatch) {
        if (await checkAccess(_db, user, dataMatch[1]!, 'read').catch(() => false)) {
          allowedExtraChannels.push(ch);
        } else {
          denied.push(ch);
        }
        continue;
      }
      if (await mayHearEverything(user).catch(() => false)) {
        allowedExtraChannels.push(ch);
      } else {
        denied.push(ch);
      }
    }

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const tenantId = (c.get('tenant') as any)?.id ?? null;

    // Resolve row + column authorisation for every collection this stream may
    // deliver, once, here. The delivery loop is synchronous and runs per write
    // per subscriber, so it cannot go to the database; and `checkPermission`
    // alone — which is all this route used to do — is one of the three layers
    // the REST path applies.
    //
    // The role is resolved by `readScope`, as for REST and the WebSocket. It
    // used to be `session.user.role ?? 'user'` — never populated, so every
    // stream ran as `'user'` and a `member` rule never applied here. `email`
    // for a `user_email` row rule.
    //
    // Not caught, the role lookup included: `[]` / `null` mean "nothing to
    // filter" and a fallback role escapes the real role's rules, so a failed
    // lookup is refused (500), as the REST list path refuses on the same error.
    // The sweep calls it again outside this request, under the stream's tenant,
    // with the key's grants as they are then.
    const scopeFor = (who: RealtimeUser, col: string): Promise<RealtimeScope> =>
      realtimeScope(_db, col, who, authType, tenantId);
    const resolveAccess = async (who: RealtimeUser): Promise<StreamAccess> => {
      const access: StreamAccess = new Map();
      for (const col of new Set(collections.map((x) => x.split(':')[0]!))) {
        access.set(col, await scopeFor(who, col));
      }
      return access;
    };
    const access = await resolveAccess(user);

    // An alter restricts which rows this reader sees, and an event is a row
    // with no query to apply it to: such a collection is denied, as one the
    // caller may not read is, rather than streamed unfiltered or not at all.
    for (const [col, scope] of access) {
      if (!scope.altersRestrict) continue;
      access.delete(col);
      for (let i = collections.length - 1; i >= 0; i--) {
        if (collections[i]!.split(':')[0] === col) denied.push(...collections.splice(i, 1));
      }
    }
    if (collections.length === 0 && rawCollections.length > 0) {
      return c.json(
        { error: 'No read permission on any of the requested collections', errors: { denied } },
        403,
      );
    }

    // nginx holds a response back to fill its buffer: without this an event waits
    // for the ones after it.
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      const sub: StreamSub = {
        stream,
        collections,
        recordId,
        filters,
        tenantId,
        channels: allowedExtraChannels,
        access,
        resolveAccess,
        lazyAccess: new Map(),
        resolveOne: (col) => scopeFor(sub.user, col),
        principal,
        user,
      };

      if (!connections.has(userId)) connections.set(userId, new Set());
      const userSubs = connections.get(userId)!;
      userSubs.add(sub);

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      let subscriber: any = null;
      let pingInterval: ReturnType<typeof setInterval> | undefined;
      // Registered before the first await: `revalidateSseStreams` can abort the
      // stream from here on, and an abort with no listener yet leaks the
      // subscriber and the ping timer and never ends the handler.
      const ended = new Promise<void>((resolve) => {
        stream.onAbort(async () => {
          clearInterval(pingInterval);
          userSubs.delete(sub);
          // Only our own set: a revoke may have removed it, and a new stream
          // for the same user put a fresh one in its place.
          if (userSubs.size === 0 && connections.get(userId) === userSubs) {
            connections.delete(userId);
          }
          if (subscriber) {
            try {
              await subscriber.unsubscribe();
              await subscriber.disconnect();
            } catch {
              /* ignore */
            }
          }
          resolve();
        });
      });
      // Not a change of its own: no bump, which would silence every stream.
      if (permissionGeneration() !== gen || sweepGeneration() !== sweep) {
        revalidateSockets('all', false);
      }

      // Subscribe to cache channels if cache is available
      const cache = getCache();

      // No data channel is subscribed here. Record events reach this stream
      // through `broadcastDataEvent` alone — from this instance's write path and
      // from other instances via `realtimeBus` — which applies the stream's row
      // rules and column permissions. This subscription forwarded whatever
      // arrived on `zveltio:data:<collection>` with neither, and the engine's
      // only publisher there was `POST /publish`, which now refuses data channels.
      //
      // Namespaced by tenant. Without this the subscription was to a channel
      // whose name is the same in every tenant, so one Valkey shared by several
      // engine instances delivered other tenants' messages here.
      const channels = allowedExtraChannels
        .filter((ch) => !DATA_CHANNEL.test(ch))
        .map((ch) => busChannel(tenantId, ch));

      if (cache && channels.length > 0) {
        try {
          subscriber = cache.duplicate();
          await subscriber.subscribe(...channels);

          subscriber.on('message', (_channel: string, message: string) => {
            try {
              // Every publisher on these channels also delivers in-process, so
              // this instance's own message would arrive twice. `record_id` and
              // `?filter=` are not checked here: they describe records, these
              // channels carry none, and matching them against the channel name
              // dropped every message from another replica for such a stream.
              const { originId, event, frame } = JSON.parse(message);
              if (originId === ORIGIN_ID || !frame) return;
              stream.writeSSE({ data: frame, event });
            } catch {
              /* stream closed or malformed message */
            }
          });
        } catch {
          /* Redis unavailable: this replica's own messages still arrive */
        }
      }

      await stream.writeSSE({
        data: JSON.stringify({
          type: 'connected',
          userId,
          collections,
          denied,
          channels: allowedExtraChannels,
          record_id: recordId ?? null,
          filters,
          timestamp: new Date().toISOString(),
        }),
        event: 'connected',
      });

      if (!stream.aborted) {
        pingInterval = setInterval(() => {
          stream.writeSSE({ data: 'ping', event: 'ping' }).catch(() => {});
        }, 30_000);
      }

      await ended;
    });
  });

  // ── Presence ───────────────────────────────────────────────────
  // POST /presence/:channel — Join a presence channel (or send heartbeat)
  app.post('/presence/:channel', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;

    const channel = c.req.param('channel');
    const meta = await c.req.json().catch(() => ({}));
    const cache = getCache();

    // Client metadata first, identity last.
    //
    // These were the other way round, so `...meta` — the request body —
    // overwrote `name` and `email`. The userId is a separate argument and was
    // never forgeable, which is what made this easy to wave away: I said as
    // much in an earlier pass and was wrong. The id was safe and the display
    // name was not, and a presence list is read by people, who see the name.
    await presenceJoin(cache, ctxTenantId(c), channel, session.user.id, {
      ...meta,
      name: session.user.name,
      email: session.user.email,
    });

    await announce(c, `zveltio:presence:${channel}`, 'presence.join', {
      channel,
      userId: session.user.id,
      user: { name: session.user.name },
    });

    return c.json({ success: true, channel });
  });

  // DELETE /presence/:channel — Leave a presence channel
  app.delete('/presence/:channel', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;

    const channel = c.req.param('channel');
    const cache = getCache();

    await presenceLeave(cache, ctxTenantId(c), channel, session.user.id);

    await announce(c, `zveltio:presence:${channel}`, 'presence.leave', {
      channel,
      userId: session.user.id,
    });

    return c.json({ success: true });
  });

  // GET /presence/:channel — List users in a channel
  app.get('/presence/:channel', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;

    const channel = c.req.param('channel');

    // Joining announces yourself; LISTING tells you who else is there, and a
    // channel name usually says what "there" is. `zvd_salaries` or
    // `record:zvd_salaries:<id>` would otherwise let any member learn who is
    // looking at a salary record — the roster is the disclosure, not the join.
    //
    // Only channels that name a collection are gated, and on read of that
    // collection: an ad-hoc room name discloses nothing but its own existence,
    // and requiring a permission for one would end the collaboration feature
    // this exists for.
    const named = /^(?:record:)?(zvd_[a-z0-9_]+)(?::|$)/i.exec(channel);
    if (named) {
      const collection = named[1].replace(/^zvd_/, '');
      if (!(await checkPermission(session.user.id, collection, 'read').catch(() => false))) {
        return c.json({ error: 'Forbidden' }, 403);
      }
    }

    const cache = getCache();
    const members = await presenceList(cache, ctxTenantId(c), channel);
    return c.json({ channel, members });
  });

  // ── Broadcast channels ─────────────────────────────────────────
  // POST /broadcast/:channel — Publish a message to a custom channel
  // Tenant admin only, to publish and to subscribe (SSE ?channel=broadcast:name)
  app.post('/broadcast/:channel', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;

    // Sending and receiving now need the same thing.
    //
    // Subscribing to a non-data channel requires tenant admin (see the
    // `?channel=` gate above); sending to one required only a session. The
    // blast radius was narrow — the name is forced into `zveltio:broadcast:`
    // so it cannot reach a data channel, and only admins could hear it — but
    // "any member may push a message that only admins receive" is a nuisance
    // path with no legitimate caller: nothing in the Studio or the SDK uses
    // this route.
    if (!(await isTenantAdmin(session.user.id).catch(() => false))) {
      return c.json({ error: 'Admin access required' }, 403);
    }

    const channel = c.req.param('channel');
    if (channel.length > 128) return c.json({ error: 'Channel name too long' }, 400);

    const body = await c.req.json().catch(() => null);
    if (!isEventName(body?.event) || body.payload === undefined) {
      return c.json({ error: 'event (one line of text) and payload are required' }, 400);
    }

    const broadcastChannel = `zveltio:broadcast:${channel}`;
    await announce(c, broadcastChannel, body.event, {
      payload: body.payload,
      senderId: session.user.id,
    });

    return c.json({ success: true, channel: broadcastChannel });
  });

  // GET /connections — Admin: list active SSE connections
  app.get('/connections', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    // The comment above said "Admin" and the code checked only for a session,
    // so any member could enumerate every connected userId on the instance.
    // `/api/ws/stats` next door already gates the same information this way.
    if (!(await isTenantAdmin(session.user.id).catch(() => false))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    // A tenant admin sees the request tenant's streams only; god, who is above
    // every tenant, sees the whole instance's.
    const tenantId = ctxTenantId(c);
    const god = await isGodUser(session.user.id).catch(() => false);
    const users = [...connections.entries()]
      .map(([userId, subs]) => ({
        userId,
        streams: [...subs].filter((s) => god || (s.tenantId ?? null) === tenantId).length,
      }))
      .filter((u) => u.streams > 0);
    return c.json({
      connections: users.length,
      users,
    });
  });

  // POST /publish — Admin: publish a custom event to all SSE clients
  app.post('/publish', async (c) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;

    const isAdmin = await isTenantAdmin(session.user.id);
    if (!isAdmin) return c.json({ error: 'Admin access required' }, 403);

    const body = await c.req.json().catch(() => null);
    if (typeof body?.channel !== 'string' || !body.channel || body.payload === undefined) {
      return c.json({ error: 'channel and payload are required' }, 400);
    }
    // The tenant namespace is added here, never taken from the caller. With no
    // request tenant `busChannel` keeps the name as given, so `t:<uuid>:<name>`
    // landed verbatim on another tenant's Valkey channel.
    if (stripBusNamespace(body.channel) !== body.channel) {
      return c.json({ error: 'Channel names cannot carry a tenant namespace' }, 400);
    }
    // A data channel carries record events, and those come from the write path,
    // which filters each one through the subscriber's row rules and column
    // permissions. A payload published here reached every stream on
    // `?channel=data:<collection>` with neither, dressed as a record event.
    const channel = channelName(body.channel);
    if (channel.startsWith('zveltio:data:')) {
      return c.json({ error: 'Data channels are published by the write path only' }, 400);
    }

    const event = body.event ?? 'message';
    if (!isEventName(event)) return c.json({ error: 'event must be one line of text' }, 400);

    await announce(c, channel, event, body.payload);

    return c.json({ success: true });
  });

  return app;
}
