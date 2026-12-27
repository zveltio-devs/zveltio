/**
 * The engine closes a socket with this code when the session or API key it
 * opened with is no longer valid (signed out, revoked, expired, user
 * deactivated). Reconnecting is refused with 401, so clients stop instead.
 */
export const WS_UNAUTHORIZED = 4001;

/**
 * A WebSocket that sends `headers` with the upgrade where the runtime can (the
 * Bun/undici `{ headers }` second argument). A browser's constructor reads that
 * argument as subprotocols and throws on an object, so there the socket opens
 * without them and authenticates by the session cookie.
 */
export function openWebSocket(url: string, headers?: Record<string, string>): WebSocket {
  if (headers && Object.keys(headers).length > 0) {
    try {
      return new WebSocket(url, { headers } as unknown as string[]);
    } catch {
      // A browser: no header can be set on a WebSocket.
    }
  }
  return new WebSocket(url);
}

/**
 * A record event, as the engine sends it on `/api/ws`.
 *
 * `id` is always there. `data` is the record as this subscriber may read it,
 * and the engine alone decides whether to send it: a client cannot ask for it
 * and must not rely on it. Without `data`, read the record through the data
 * API — a 404 means it is gone, or not this subscriber's to see.
 */
export interface RealtimeRecordEvent<T = Record<string, unknown>> {
  type: 'event';
  collection: string;
  event: 'insert' | 'update' | 'delete';
  id: string;
  data?: T;
  timestamp: number;
}

// biome-ignore lint/suspicious/noExplicitAny: a subscriber names its own record type
type RecordListener = (event: RealtimeRecordEvent<any>) => void;

/** Someone who has a record open. */
export interface PresentUser {
  id: string;
  name: string;
}

/** Everyone who has the record open, you included; null when you may not read it. */
type PresenceListener = (users: PresentUser[] | null) => void;

export class ZveltioRealtime {
  private ws: WebSocket | null = null;
  private listeners: Map<string, Set<RecordListener>> = new Map();
  /** By channel, `record:<collection>:<id>`; `users` is undefined until the engine answers. */
  private present = new Map<
    string,
    { users?: PresentUser[] | null; listeners: Set<PresenceListener> }
  >();
  private baseUrl: string;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private headers: Record<string, string> | undefined;
  private tenant: () => string | null;
  private unauthorizedCallbacks = new Set<() => void>();

  /**
   * @param options.headers Sent with the upgrade — e.g. `{ 'X-API-Key': key }`
   *   for a server-side client. Bun and Node (undici) accept them; a browser
   *   cannot set headers on a WebSocket and authenticates by session cookie.
   * @param options.tenant The slug of the tenant to follow, asked at each
   *   connection and sent as `?tenant=`, which a browser can do.
   */
  constructor(
    baseUrl: string,
    options: { headers?: Record<string, string>; tenant?: () => string | null } = {},
  ) {
    // Convert http(s) to ws(s)
    this.baseUrl = baseUrl.replace(/^http/, 'ws').replace(/\/$/, '');
    this.headers = options.headers;
    this.tenant = options.tenant ?? (() => null);
  }

  /** Open the connection, in place of the one there is: never a second beside it. */
  connect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const tenant = this.tenant();
    const wsUrl = `${this.baseUrl}/api/ws${tenant ? `?tenant=${encodeURIComponent(tenant)}` : ''}`;
    const old = this.ws;
    const ws = openWebSocket(wsUrl, this.headers);
    this.ws = ws;
    old?.close();

    ws.onopen = () => {
      if (this.ws !== ws) return ws.close();
      this.reconnectAttempts = 0;
      // Re-subscribe to all existing collections using the server's expected protocol
      const collections = [...this.listeners.keys()];
      if (collections.length > 0) {
        ws.send(JSON.stringify({ type: 'subscribe', collections }));
      }
      for (const channel of this.present.keys()) {
        ws.send(JSON.stringify({ type: 'subscribe', channel }));
      }
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      try {
        const msg = JSON.parse(event.data);
        const present = this.present.get(msg.channel);
        // An `unsubscribed` without a reason only answers this client's own leave.
        const refused = msg.type === 'error' || (msg.type === 'unsubscribed' && msg.reason);
        if (present && (msg.type === 'presence' || refused)) {
          const users: PresentUser[] | null = msg.type === 'presence' ? msg.users : null;
          present.users = users;
          present.listeners.forEach((fn) => {
            try {
              fn(users);
            } catch {
              /* ignore callback errors */
            }
          });
        }
        // Record events only: other frames that name a collection (a schema
        // change) are not `RealtimeRecordEvent`s.
        if (msg.type !== 'event') return;
        const subs = this.listeners.get(msg.collection);
        if (subs) {
          subs.forEach((fn) => {
            try {
              fn(msg);
            } catch {
              /* ignore callback errors */
            }
          });
        }
      } catch {
        /* invalid JSON — ignore */
      }
    };

    ws.onclose = (event) => {
      // Closed by `disconnect()`, whose event arrives later, or replaced since.
      if (this.ws !== ws) return;
      if (event?.code === WS_UNAUTHORIZED) {
        // No retry: every attempt would be refused. `connect()` again once the
        // app holds a valid session or key.
        this.unauthorizedCallbacks.forEach((cb) => cb());
        return;
      }
      this.attemptReconnect();
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private attemptReconnect(): void {
    // 1s, 2s, 4s, ... 30s; after ten tries every five minutes. It never stops, as
    // an engine or a network can be away for long; it slows down, as an upgrade
    // refused for a dead session (401) looks like any other drop.
    const delay =
      this.reconnectAttempts < 10
        ? Math.min(1000 * 2 ** this.reconnectAttempts, 30_000)
        : 5 * 60_000;
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  subscribe<T = Record<string, unknown>>(
    collection: string,
    callback: (event: RealtimeRecordEvent<T>) => void,
  ): () => void {
    if (!this.listeners.has(collection)) this.listeners.set(collection, new Set());
    this.listeners.get(collection)!.add(callback);

    // Send subscribe to server using correct protocol { type: 'subscribe', collections: [...] }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'subscribe', collections: [collection] }));
    }

    // Return unsubscribe function
    return () => {
      this.listeners.get(collection)?.delete(callback);
      if (this.listeners.get(collection)?.size === 0) {
        this.listeners.delete(collection);
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'unsubscribe', collections: [collection] }));
        }
      }
    };
  }

  /**
   * Say that this person has the record open, and hear who else does. The
   * callback gets the whole list each time; null means the record may not be
   * read, or no longer. The returned function leaves. Signed-in users only: an
   * API key gets null.
   */
  presence(
    collection: string,
    id: string,
    callback: (users: PresentUser[] | null) => void,
  ): () => void {
    const channel = `record:${collection}:${id}`;
    const send = (type: 'subscribe' | 'unsubscribe') => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type, channel }));
    };
    const present = this.present.get(channel) ?? { listeners: new Set<PresenceListener>() };
    // Its own function, so one callback given twice is two listeners.
    const listener: PresenceListener = (users) => callback(users);
    present.listeners.add(listener);
    if (!this.present.has(channel)) {
      this.present.set(channel, present);
      send('subscribe');
    } else if (present.users !== undefined) callback(present.users);
    return () => {
      if (!present.listeners.delete(listener) || present.listeners.size > 0) return;
      if (this.present.get(channel) !== present) return;
      this.present.delete(channel);
      send('unsubscribe');
    };
  }

  /** Called when the engine ends the socket because its credentials were revoked. */
  onUnauthorized(callback: () => void): () => void {
    this.unauthorizedCallbacks.add(callback);
    return () => this.unauthorizedCallbacks.delete(callback);
  }

  disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.listeners.clear();
    this.present.clear();
  }
}
