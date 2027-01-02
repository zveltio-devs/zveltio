/**
 * Who has a record open: the channel `record:<collection>:<id>`, on the
 * WebSocket and on the SSE stream.
 *
 * Being subscribed is being present, so nothing is stored and no client sends a
 * heartbeat. A subscriber hears the id and the name of each signed-in user of
 * its own tenant who has the record open, and nothing a client wrote.
 *
 * The gate is the realtime one (ADR 0036) asked of the record itself: whoever
 * would hear its changes. It is asked again when a rule changes, when the
 * record changes, and every 30 s for what time alone ends (a share).
 *
 * Between instances each one tells the others whom it holds on a channel, over
 * the realtime bus, when that changes. An instance that says nothing for 75 s
 * is taken as gone, with its people.
 *
 * ponytail: every change sends the channel's whole list; send the difference if
 * hundreds of people ever have one record open.
 */

import type { Database } from '../../db/index.js';
import { PRESENCE_EVENT, realtimeBus, type RealtimeBusMessage } from '../runtime/index.js';
import {
  DEFAULT_TENANT_ID,
  realtimeScopeCurrent,
  runWithDomain,
  runWithoutTenantTrx,
  sweepGeneration,
  withTenantIsolation,
} from '../tenancy/index.js';
import { checkAccess, type RealtimeUser } from './auth.js';
import { DDLManager } from './ddl-manager.js';
import { realtimeScope, type RealtimeScope } from './read-scope.js';
import type { CollectionDef } from './types.js';
import { bulkOnVirtual, isUuid, selectReadable } from './write-pipeline.js';

const HEARTBEAT_MS = 30_000;
const SILENT_MS = 75_000;
/** Records one connection may have open at once. */
const MAX_CHANNELS = 20;
/** People one instance names per channel: what fits a pg_notify message. */
const MAX_NAMED = 50;

export interface PresentUser {
  id: string;
  name: string;
}

/** One open connection, as its door describes it. */
export interface PresenceClient {
  user: RealtimeUser;
  name: string;
  tenantId: string | null;
  /** Hands the client the people on `channel`. */
  send(channel: string, users: PresentUser[]): void;
  /** Tells the client that it is off `channel`, which it may no longer read. */
  dropped(channel: string): void;
}

interface Member {
  client: PresenceClient;
  scope: RealtimeScope;
  /** The record's own unit. */
  unit: string | null;
  /** The list this client was last given. */
  sent?: string;
}

const CHANNEL = /^record:([a-z][a-z0-9_]*):([0-9a-f-]{36})$/;

/** The record a channel names, or null when `channel` is not a presence channel. */
export function presenceChannel(channel: unknown): { collection: string; id: string } | null {
  const m = typeof channel === 'string' ? CHANNEL.exec(channel) : null;
  return m && isUuid(m[2]!) ? { collection: m[1]!, id: m[2]! } : null;
}

let db: Database | null = null;
/** The channels each open client asked for: set before its gate is asked. */
const wanted = new Map<PresenceClient, Set<string>>();
const members = new Map<string, Map<PresenceClient, Member>>();
/** By tenant and channel: whom each other instance holds there. */
const elsewhere = new Map<string, Map<string, PresentUser[]>>();
const heard = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | undefined;

const keyOf = (tenantId: string | null, channel: string) => `${tenantId ?? ''} ${channel}`;

/** The gate: the scope the client reads the record by, or null when it may not. Throws on a failed lookup. */
function gate(client: PresenceClient, channel: string): Promise<Omit<Member, 'client'> | null> {
  const { collection, id } = presenceChannel(channel)!;
  const { user, tenantId } = client;
  const tenant = tenantId ?? DEFAULT_TENANT_ID;
  const pool = db!;
  return runWithoutTenantTrx(() =>
    runWithDomain(tenant, async () => {
      if (!(await checkAccess(pool, user, collection, 'read'))) return null;
      const def = (await DDLManager.getCollection(pool, collection)) as CollectionDef | null;
      if (!def || bulkOnVirtual(def)) return null;
      const scope = await realtimeScope(pool, collection, user, 'session', tenantId);
      if (scope.altersRestrict) return null;
      const row: Record<string, unknown> | undefined = await withTenantIsolation(
        tenant,
        async (trx) =>
          (await selectReadable(trx, scope.table)).where('id', '=', id).executeTakeFirst(),
        { userId: user.id },
      );
      if (!row) return null;
      const unit = (row.tenant_id as string | null) ?? null;
      return scope.reaches(unit) && (await scope.admits(row)) ? { scope, unit } : null;
    }),
  );
}

function localUsers(tenantId: string | null, channel: string): PresentUser[] {
  const byId = new Map<string, PresentUser>();
  for (const { client } of members.get(channel)?.values() ?? []) {
    if (client.tenantId === tenantId) {
      byId.set(client.user.id, { id: client.user.id, name: client.name });
    }
  }
  return [...byId.values()];
}

/** Gives every client of `tenantId` on `channel` the list, if it is not the one it has. */
function deliver(tenantId: string | null, channel: string): void {
  const byId = new Map<string, PresentUser>();
  for (const users of elsewhere.get(keyOf(tenantId, channel))?.values() ?? []) {
    for (const u of users) byId.set(u.id, u);
  }
  for (const u of localUsers(tenantId, channel)) byId.set(u.id, u);
  const users = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const list = JSON.stringify(users);
  for (const m of members.get(channel)?.values() ?? []) {
    // A scope from before the latest rule change hears nothing until it is asked again.
    if (m.client.tenantId !== tenantId || m.sent === list) continue;
    if (!realtimeScopeCurrent(m.scope.generation)) continue;
    m.sent = list;
    m.client.send(channel, users);
  }
}

function publish(data: object, collection = '', record_id?: string, tenantId?: string | null) {
  realtimeBus()
    .publish({
      event: PRESENCE_EVENT,
      collection,
      ...(record_id ? { record_id } : {}),
      tenantId: tenantId ?? null,
      data,
      timestamp: new Date().toISOString(),
    })
    .catch((err: Error) => console.error('[presence] not announced:', err.message));
}

/** Tells the other instances whom this one holds on `channel`; `ask` for theirs. */
function announce(tenantId: string | null, channel: string, ask = false): void {
  const { collection, id } = presenceChannel(channel)!;
  const users = localUsers(tenantId, channel).slice(0, MAX_NAMED);
  publish({ users, ask }, collection, id, tenantId);
}

/** The tenants with someone here on `channel`. */
const tenantsOn = (channel: string) =>
  new Set([...(members.get(channel)?.values() ?? [])].map((m) => m.client.tenantId));

/**
 * Put `client` on `channel`: false when it may not read the record, which is
 * also the answer for one that does not exist.
 */
export async function joinPresence(
  pool: Database,
  client: PresenceClient,
  channel: string,
): Promise<boolean> {
  db = pool;
  const mine = wanted.get(client) ?? new Set<string>();
  wanted.set(client, mine);
  if (mine.size >= MAX_CHANNELS && !mine.has(channel)) return false;
  mine.add(channel);
  // Before the gate: a sweep that ran between it and the registration missed this one.
  const sweep = sweepGeneration();
  const passed = await gate(client, channel).catch((err: Error) => {
    console.error(`[presence] denied ${channel}: access lookup failed:`, err.message);
    return null;
  });
  // Closed, or taken off the channel, meanwhile.
  if (!wanted.get(client)?.has(channel)) return false;
  if (!passed) {
    leavePresence(client, channel);
    return false;
  }
  const { tenantId } = client;
  const first = !tenantsOn(channel).has(tenantId);
  const before = JSON.stringify(localUsers(tenantId, channel));
  const on = members.get(channel) ?? new Map<PresenceClient, Member>();
  members.set(channel, on);
  on.set(client, { client, ...passed });
  if (first || JSON.stringify(localUsers(tenantId, channel)) !== before) {
    announce(tenantId, channel, first);
  }
  timer ??= setInterval(heartbeat, HEARTBEAT_MS);
  timer.unref?.();
  deliver(tenantId, channel);
  if (sweep !== sweepGeneration()) void recheck(channel, [client]);
  return true;
}

/** Take `client` off `channel`, or off every channel when its connection ends. */
export function leavePresence(client: PresenceClient, channel?: string): void {
  const asked = wanted.get(client);
  if (!asked) return;
  for (const ch of channel === undefined ? [...asked] : [channel]) {
    asked.delete(ch);
    const on = members.get(ch);
    if (!on?.delete(client)) continue;
    const { tenantId, user } = client;
    const here = tenantsOn(ch).has(tenantId);
    if (!here) elsewhere.delete(keyOf(tenantId, ch));
    if (on.size === 0) members.delete(ch);
    // Still here in another tab: nobody left.
    if (localUsers(tenantId, ch).some((u) => u.id === user.id)) continue;
    announce(tenantId, ch);
    deliver(tenantId, ch);
  }
  if (asked.size === 0) wanted.delete(client);
  if (members.size === 0) {
    clearInterval(timer);
    timer = undefined;
  }
}

function drop(client: PresenceClient, channel: string): void {
  leavePresence(client, channel);
  client.dropped(channel);
}

/** Ask the gate again for `clients` on `channel`; true when a lookup failed. */
async function recheck(channel: string, clients: PresenceClient[]): Promise<boolean> {
  let failed = false;
  for (const client of clients) {
    try {
      const passed = await gate(client, channel);
      const member = members.get(channel)?.get(client);
      if (!member) continue;
      if (passed) Object.assign(member, passed);
      else drop(client, channel);
    } catch (err) {
      // Not a revoke: the client stays, and hears nothing by its stale scope.
      console.error(`[presence] recheck of ${channel} failed; retrying:`, (err as Error).message);
      failed = true;
    }
  }
  for (const tenantId of tenantsOn(channel)) deliver(tenantId, channel);
  return failed;
}

/** After a rule change, every client. For `revalidateSockets`, which retries on true. */
export async function revalidatePresence(): Promise<boolean> {
  let failed = false;
  for (const [channel, on] of [...members]) {
    if (await recheck(channel, [...on.keys()])) failed = true;
  }
  return failed;
}

/** The record was written, here or on another instance: some may no longer read it. */
export function presenceRecordChanged(collection: string, id: unknown): void {
  if (members.size === 0) return;
  const channel = `record:${collection}:${String(id)}`;
  const on = members.get(channel);
  if (on) void recheck(channel, [...on.keys()]);
}

/** What another instance says: whom it holds on a channel, or only that it is there. */
export function receivePresence(msg: RealtimeBusMessage): void {
  heard.set(msg.originId, Date.now());
  const channel = `record:${msg.collection}:${msg.record_id}`;
  const tenantId = msg.tenantId ?? null;
  // Not kept for a channel nobody has open here: the first to open it asks.
  if (!msg.collection || !tenantsOn(channel).has(tenantId)) return;
  const { users, ask } = (msg.data ?? {}) as { users?: PresentUser[]; ask?: boolean };
  if (Array.isArray(users)) {
    const key = keyOf(tenantId, channel);
    const instances = elsewhere.get(key) ?? new Map<string, PresentUser[]>();
    elsewhere.set(key, instances);
    if (users.length > 0) instances.set(msg.originId, users);
    else instances.delete(msg.originId);
    deliver(tenantId, channel);
  }
  if (ask) announce(tenantId, channel);
}

/** The bus was down, so what others said meanwhile is lost: ask again. */
export function resyncPresence(): void {
  for (const channel of members.keys()) {
    for (const tenantId of tenantsOn(channel)) announce(tenantId, channel, true);
  }
}

function heartbeat(now = Date.now()): void {
  publish({});
  for (const [origin, at] of heard) {
    if (now - at < SILENT_MS) continue;
    heard.delete(origin);
    for (const instances of elsewhere.values()) instances.delete(origin);
  }
  for (const [channel, on] of [...members]) {
    for (const m of [...on.values()]) if (!m.scope.reaches(m.unit)) drop(m.client, channel);
    for (const tenantId of tenantsOn(channel)) deliver(tenantId, channel);
  }
}

/** Test-only: the heartbeat at a chosen time, and what is held. */
export const _presenceForTests = { heartbeat, members, elsewhere, wanted };
