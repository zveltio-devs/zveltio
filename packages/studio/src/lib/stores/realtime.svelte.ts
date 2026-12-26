/**
 * Realtime store — single shared WebSocket to the engine that fans out
 * collection change events to anything that subscribes.
 *
 * Engine surface (packages/engine/src/routes/ws.ts):
 *   - GET /api/ws upgrades to a WS bound to the current session
 *   - Client sends `{ type: 'subscribe', collections: [...] }`
 *   - Server pushes `{ type: 'event', collection, event, id, data?, timestamp }`
 *     on inserts/updates/deletes. `id` is always there; `data` only when the
 *     engine chooses to send it (ADR 0036 decision 3), so a consumer reads
 *     the record through the data API rather than from the event.
 *
 * Consumers: `realtime.onCollection(name, () => reload())` fires on every
 * event of that collection; the reaction is to reload what the page shows.
 *
 * Optimistic UI plays nicely with this: the optimistic patch lands in
 * local state immediately; the event that follows triggers a reload that
 * brings the authoritative server-side shape. If the server rejects, the
 * optimistic helper rolls back; no event follows, so state stays consistent.
 */

import { currentTenantSlug } from '#lib/api.js';

interface RealtimeEvent {
  type: 'event' | 'connected' | 'subscribed' | string;
  collection?: string;
  event?: 'insert' | 'update' | 'delete';
  /** The record the event names; always set on a record event. */
  id?: string;
  /** The record, only when the engine sends it. Never rely on it. */
  data?: Record<string, unknown>;
  channel?: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  [k: string]: any;
}

type CollectionListener = (event: RealtimeEvent) => void;
type SystemListener = (event: RealtimeEvent) => void;

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
const ENGINE_URL = (typeof window !== 'undefined' && (window as any).__ZVELTIO_ENGINE_URL__) || '';

let socket: WebSocket | null = null;
// Set while `disconnect()` is tearing the socket down. The `close` event lands
// asynchronously — after `disconnect()` has returned and cleared `socket` — so
// without this flag the close handler cannot tell a sign-out from a dropped
// connection and reconnects the tab that just signed out.
let closingOnPurpose = false;
let connectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let subscribedCollections = new Set<string>();
let listeners = new Map<string, Set<CollectionListener>>();
// System-level events (server-pushed without a subscription handshake):
// `studio:reloaded`, future `tenant:limit_reached`, etc. Indexed by the
// message's `type` field rather than `collection`.
let systemListeners = new Map<string, Set<SystemListener>>();

// Exposed reactive state. Components can `import { realtime } from ...`
// then read `realtime.connected` to render a status indicator.
let _connected = $state(false);
let _lastError = $state<string | null>(null);

function wsUrl(): string {
  const base = ENGINE_URL || `${location.protocol}//${location.host}`;
  // No header can be set on a WebSocket: the unit goes in the URL.
  const slug = currentTenantSlug();
  return `${base.replace(/^http/, 'ws')}/api/ws${slug ? `?tenant=${encodeURIComponent(slug)}` : ''}`;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  // Exponential backoff capped at 15s. The first 3 attempts are quick so
  // a brief network hiccup recovers without the user noticing; afterwards
  // we throttle to avoid hammering an engine that's genuinely down.
  const delay = Math.min(15_000, 250 * 2 ** Math.min(connectAttempt, 6));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function connect(): Promise<void> {
  // A subscription taken after sign-out is a fresh start, not the teardown
  // still in progress.
  closingOnPurpose = false;
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  connectAttempt++;
  try {
    socket = new WebSocket(wsUrl());
  } catch (err) {
    _lastError = err instanceof Error ? err.message : 'WS construct failed';
    scheduleReconnect();
    return;
  }

  socket.addEventListener('open', () => {
    _connected = true;
    _lastError = null;
    connectAttempt = 0;
    // Re-subscribe to anything we had before the reconnect. The server
    // doesn't persist subscriptions across the session boundary, so a
    // fresh connection needs to re-send the full subscribe payload.
    if (subscribedCollections.size > 0) {
      socket?.send(
        JSON.stringify({
          type: 'subscribe',
          collections: [...subscribedCollections],
        }),
      );
    }
    // 25s ping is well inside the engine's 30s LISTEN/NOTIFY keepalive +
    // most browser/proxy idle timeouts. Cheap insurance.
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      try {
        socket?.send(JSON.stringify({ type: 'ping' }));
      } catch {
        /* socket already closed */
      }
    }, 25_000);
  });

  socket.addEventListener('message', (e) => {
    let msg: RealtimeEvent;
    try {
      msg = JSON.parse(String((e as MessageEvent).data));
    } catch {
      return;
    }

    // System messages: identified by the type field, no `collection`.
    // Deliver via tenant-scoped broadcast helpers when implemented.
    if (!msg.collection && msg.type) {
      const sysSet = systemListeners.get(msg.type);
      if (sysSet && sysSet.size > 0) {
        for (const fn of [...sysSet]) {
          try {
            fn(msg);
          } catch (err) {
            console.error('[realtime] system listener threw:', err);
          }
        }
      }
      return;
    }

    if (!msg.collection) return;
    const set = listeners.get(msg.collection);
    if (!set || set.size === 0) return;
    // Defensive copy so a listener that unsubscribes during dispatch
    // doesn't mutate the iteration order.
    for (const fn of [...set]) {
      try {
        fn(msg);
      } catch (err) {
        console.error('[realtime] listener threw:', err);
      }
    }
  });

  socket.addEventListener('error', (e) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    _lastError = (e as any)?.message ?? 'WebSocket error';
  });

  socket.addEventListener('close', () => {
    _connected = false;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    socket = null;
    if (closingOnPurpose) {
      closingOnPurpose = false;
      return;
    }
    scheduleReconnect();
  });
}

function sendSubscribe() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify({
      type: 'subscribe',
      collections: [...subscribedCollections],
    }),
  );
}

/**
 * Subscribe a listener to a collection. Returns a teardown function the
 * caller should run from onDestroy() (or whichever lifecycle hook). The
 * underlying WS subscription is reference-counted: the last unsubscribe
 * triggers an `unsubscribe` message to the server so we don't waste
 * bandwidth on events nothing in the UI is listening to.
 */
function onCollection(collection: string, listener: CollectionListener): () => void {
  if (!listeners.has(collection)) listeners.set(collection, new Set());
  listeners.get(collection)!.add(listener);

  const isNew = !subscribedCollections.has(collection);
  subscribedCollections.add(collection);
  if (isNew) {
    // Open the WS lazily — first subscriber triggers the connection.
    if (!socket) void connect();
    else sendSubscribe();
  }

  return () => {
    const set = listeners.get(collection);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      listeners.delete(collection);
      subscribedCollections.delete(collection);
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'unsubscribe', collections: [collection] }));
      }
    }
  };
}

/**
 * Subscribe to a system-level event. Unlike onCollection, no subscribe
 * message is sent to the server — these events are broadcast to all
 * connected clients automatically. Used for global notifications like
 * "studio:reloaded" (compile-time extension was just installed).
 */
function onSystem(eventType: string, listener: SystemListener): () => void {
  if (!systemListeners.has(eventType)) systemListeners.set(eventType, new Set());
  systemListeners.get(eventType)!.add(listener);
  // Open the socket lazily so the first system subscription wakes it.
  if (!socket) void connect();
  return () => {
    const set = systemListeners.get(eventType);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) systemListeners.delete(eventType);
  };
}

/** Force-close the socket — used at sign-out so the next user opens fresh. */
function disconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (socket) {
    closingOnPurpose = true;
    try {
      socket.close();
    } catch {
      /* ignore */
    }
    socket = null;
  }
  subscribedCollections.clear();
  listeners.clear();
  systemListeners.clear();
  _connected = false;
  _lastError = null;
}

export const realtime = {
  get connected() {
    return _connected;
  },
  get lastError() {
    return _lastError;
  },
  onCollection,
  onSystem,
  disconnect,
};
