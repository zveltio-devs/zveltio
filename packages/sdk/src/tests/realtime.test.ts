import { describe, it, expect, afterEach, jest, spyOn } from 'bun:test';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ZveltioRealtime } from '../realtime.js';
import { watchSchema } from '../schema-watcher.js';

const RealWebSocket = globalThis.WebSocket;
afterEach(() => {
  globalThis.WebSocket = RealWebSocket;
});

/** Records the constructor arguments instead of dialling out. */
function captureSockets(): unknown[][] {
  const calls: unknown[][] = [];
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    constructor(...args: unknown[]) {
      calls.push(args);
    }
    close() {}
    send() {}
  } as unknown as typeof WebSocket;
  return calls;
}

describe('ZveltioRealtime upgrade headers', () => {
  // `/api/ws` accepts an API key in `X-API-Key`; a server-side client had no
  // way to send one, so it could read a collection over REST and never
  // subscribe to it.
  it('passes headers to the socket when given', () => {
    const calls = captureSockets();
    const rt = new ZveltioRealtime('https://engine.test', { headers: { 'X-API-Key': 'zvk_x' } });
    rt.connect();
    expect(calls[0]).toEqual(['wss://engine.test/api/ws', { headers: { 'X-API-Key': 'zvk_x' } }]);
    rt.disconnect();
  });

  it('uses the one-argument constructor without them', () => {
    const calls = captureSockets();
    const rt = new ZveltioRealtime('http://engine.test');
    rt.connect();
    expect(calls[0]).toEqual(['ws://engine.test/api/ws']);
    rt.disconnect();
  });

  it('names the tenant in the URL, asked at each connection', () => {
    const calls = captureSockets();
    let tenant: string | null = null;
    const rt = new ZveltioRealtime('http://engine.test', { tenant: () => tenant });
    rt.connect();
    tenant = 'a&b';
    rt.connect();
    expect(calls).toEqual([['ws://engine.test/api/ws'], ['ws://engine.test/api/ws?tenant=a%26b']]);
    rt.disconnect();
  });

  // A browser reads the second argument as subprotocols and throws a
  // SyntaxError on an object. There the socket opens on the session cookie.
  it('opens without headers where the constructor refuses them (a browser)', () => {
    const calls: unknown[][] = [];
    globalThis.WebSocket = class {
      static CONNECTING = 0;
      static OPEN = 1;
      readyState = 0;
      constructor(...args: unknown[]) {
        if (args.length > 1 && typeof args[1] === 'object' && !Array.isArray(args[1]))
          throw new SyntaxError('An invalid or illegal string was specified');
        calls.push(args);
      }
      close() {}
      send() {}
    } as unknown as typeof WebSocket;
    const rt = new ZveltioRealtime('https://engine.test', { headers: { 'X-API-Key': 'zvk_x' } });
    rt.connect();
    expect(calls).toEqual([['wss://engine.test/api/ws']]);
    rt.disconnect();
  });
});

interface FakeSocket {
  args: unknown[];
  readyState: number;
  sent: string[];
  onopen?: () => void;
  onclose?: (e: { code: number }) => void;
}

/** Fake sockets that record themselves, so a test can open or close one. */
function fakeSockets() {
  const made: FakeSocket[] = [];
  globalThis.WebSocket = class {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    sent: string[] = [];
    args: unknown[];
    onopen?: () => void;
    onclose?: (e: { code: number }) => void;
    constructor(...args: unknown[]) {
      this.args = args;
      made.push(this);
    }
    close() {}
    send(p: string) {
      this.sent.push(p);
    }
  } as unknown as typeof WebSocket;
  return made;
}

/** Close a fake socket as the runtime does: CLOSED first, then the event. */
function closeWith(ws: FakeSocket, code: number) {
  ws.readyState = 3;
  ws.onclose?.({ code });
}

/** Drive a fake socket to OPEN, as the engine accepting the upgrade would. */
function accept(ws: FakeSocket) {
  ws.readyState = 1;
  ws.onopen?.();
}

describe('a socket the engine closed for revoked credentials', () => {
  // The engine closes with 4001 when the session or key is revoked, and every
  // reconnect is then refused with 401 — retrying only hammered the engine.
  afterEach(() => jest.useRealTimers());

  it('ZveltioRealtime stops reconnecting on 4001 and says so', () => {
    jest.useFakeTimers();
    const made = fakeSockets();
    const rt = new ZveltioRealtime('http://engine.test');
    let told = 0;
    rt.onUnauthorized(() => told++);
    rt.connect();
    closeWith(made[0]!, 4001);
    jest.advanceTimersByTime(60_000);
    expect(made).toHaveLength(1);
    expect(told).toBe(1);
    rt.disconnect();
  });

  it('ZveltioRealtime still reconnects on any other close', () => {
    jest.useFakeTimers();
    const made = fakeSockets();
    const rt = new ZveltioRealtime('http://engine.test');
    let told = 0;
    rt.onUnauthorized(() => told++);
    rt.connect();
    closeWith(made[0]!, 1006);
    jest.advanceTimersByTime(1_000);
    expect(made).toHaveLength(2);
    expect(told).toBe(0);
    rt.disconnect();
  });
});

describe('a connection that stays away', () => {
  afterEach(() => jest.useRealTimers());

  // It gave up for good after ten tries, about four minutes.
  it('is tried again however long it takes, until disconnect()', () => {
    jest.useFakeTimers();
    const made = fakeSockets();
    const rt = new ZveltioRealtime('http://engine.test');
    rt.subscribe('posts', () => {});
    rt.connect();
    for (let i = 0; i < 10; i++) {
      closeWith(made.at(-1)!, 1006);
      jest.advanceTimersByTime(30_000);
    }
    expect(made).toHaveLength(11);
    // A refused session looks the same, so past ten tries it asks rarely.
    for (let i = 0; i < 30; i++) {
      closeWith(made.at(-1)!, 1006);
      jest.advanceTimersByTime(4 * 60_000);
      expect(made).toHaveLength(11 + i);
      jest.advanceTimersByTime(60_000);
    }
    expect(made).toHaveLength(41);
    accept(made.at(-1)!);
    expect(made.at(-1)!.sent).toEqual([
      JSON.stringify({ type: 'subscribe', collections: ['posts'] }),
    ]);
    rt.disconnect();
    closeWith(made.at(-1)!, 1000);
    jest.advanceTimersByTime(600_000);
    expect(made).toHaveLength(41);
  });

  it('a socket closed late does not open a second connection beside the new one', () => {
    jest.useFakeTimers();
    const made = fakeSockets();
    const rt = new ZveltioRealtime('http://engine.test');
    rt.connect();
    rt.disconnect();
    rt.connect();
    closeWith(made[0]!, 1000);
    jest.advanceTimersByTime(60_000);
    expect(made).toHaveLength(2);
    rt.disconnect();
  });
});

describe('connect() called again', () => {
  it('replaces the connection, so an event arrives once', () => {
    const made = fakeSockets() as Array<
      FakeSocket & { onmessage?: (e: { data: string }) => void; close(): void }
    >;
    const rt = new ZveltioRealtime('http://engine.test/');
    let closed = 0;
    let events = 0;
    rt.subscribe('posts', () => events++);
    rt.connect();
    accept(made[0]!);
    made[0]!.close = () => closed++;
    rt.connect();
    accept(made[1]!);
    expect(made[1]!.args[0]).toBe('ws://engine.test/api/ws');
    expect(closed).toBe(1);
    const data = JSON.stringify({ type: 'event', collection: 'posts', event: 'insert', id: '1' });
    for (const ws of made) ws.onmessage?.({ data });
    expect(events).toBe(1);
    rt.disconnect();
  });
});

describe('presence on a record', () => {
  it('asks once per record, tells every callback, and asks again on a new connection', () => {
    const made = fakeSockets() as Array<FakeSocket & { onmessage?: (e: { data: string }) => void }>;
    const rt = new ZveltioRealtime('http://engine.test');
    const channel = 'record:orders:o1';
    const ana = { id: 'u1', name: 'Ana' };
    const heard: unknown[][] = [[], []];
    const leave = rt.presence('orders', 'o1', (u) => heard[0]!.push(u));
    rt.connect();
    const ws = () => made.at(-1)!;
    const from = (msg: object) => ws().onmessage?.({ data: JSON.stringify({ channel, ...msg }) });
    accept(ws());
    from({ type: 'subscribed' });
    from({ type: 'presence', users: [ana] });
    from({ type: 'presence', channel: 'record:orders:o2', users: [] });
    // Later than the list: told what is known, without asking the engine again.
    const leaveToo = rt.presence('orders', 'o1', (u) => heard[1]!.push(u));
    expect(ws().sent).toEqual([JSON.stringify({ type: 'subscribe', channel })]);
    expect(heard).toEqual([[[ana]], [[ana]]]);

    from({ type: 'unsubscribed' });
    from({ type: 'unsubscribed', reason: 'forbidden' });
    from({ type: 'error', message: 'No read permission' });
    expect(heard[0]).toEqual([[ana], null, null]);

    rt.connect();
    accept(ws());
    expect(made).toHaveLength(2);
    expect(ws().sent).toEqual([JSON.stringify({ type: 'subscribe', channel })]);
    leave();
    leave();
    expect(ws().sent).toHaveLength(1);
    leaveToo();
    expect(ws().sent[1]).toBe(JSON.stringify({ type: 'unsubscribe', channel }));
    rt.disconnect();
  });
});

describe('watchSchema', () => {
  // A change made while the engine restarted was never written.
  it('writes the types again when the connection returns', async () => {
    let sockets = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (new URL(req.url).pathname === '/api/collections') {
          const collections = sockets > 0 ? [{ name: 'orders', fields: [] }] : [];
          return Response.json({ collections });
        }
        return srv.upgrade(req) ? undefined : new Response('no upgrade', { status: 426 });
      },
      websocket: {
        message(ws) {
          if (++sockets === 1) ws.close(1001);
        },
      },
    });
    const out = `${tmpdir()}/zveltio-watch-again-${Date.now()}.d.ts`;
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const seen: string[][] = [];
    const stop = await watchSchema(`http://127.0.0.1:${server.port}/`, out, {
      reconnectDelay: 10,
      onUpdate: (all) => seen.push(all.map((c) => c.name)),
    });
    try {
      for (let i = 0; i < 200 && seen.length < 2; i++) await Bun.sleep(10);
      expect(seen).toEqual([[], ['orders']]);
      expect(await Bun.file(out).text()).toContain('orders: Orders;');
    } finally {
      stop();
      log.mockRestore();
      server.stop(true);
      await rm(out, { force: true });
    }
  });

  // It dialled the socket with no credentials, so the engine refused every
  // upgrade (401) and the watcher reconnected every few seconds, forever.
  it('sends its API key with the upgrade', async () => {
    let upgradeKey: string | null | undefined;
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/api/collections') return Response.json({ collections: [] });
        if (url.pathname === '/api/ws') {
          upgradeKey = req.headers.get('x-api-key');
          if (upgradeKey !== 'zvk_watch') return new Response('Unauthorized', { status: 401 });
          return srv.upgrade(req) ? undefined : new Response('no upgrade', { status: 426 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: { message() {} },
    });
    const out = `${tmpdir()}/zveltio-watch-${Date.now()}.d.ts`;
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const stop = await watchSchema(`http://127.0.0.1:${server.port}`, out, { apiKey: 'zvk_watch' });
    try {
      for (let i = 0; i < 100 && upgradeKey === undefined; i++) await Bun.sleep(10);
      expect(upgradeKey).toBe('zvk_watch');
      for (
        let i = 0;
        i < 100 && !log.mock.calls.some((c) => String(c[0]).includes('connected'));
        i++
      ) {
        await Bun.sleep(10);
      }
      expect(log.mock.calls.some((c) => String(c[0]).includes('Schema watcher connected'))).toBe(
        true,
      );
    } finally {
      stop();
      log.mockRestore();
      server.stop(true);
      await rm(out, { force: true });
    }
  });

  // The engine publishes schema changes on `$schema` as `schema:changed`, to a
  // schema admin's session only — so the watcher must be able to send one.
  it('regenerates on a schema:changed event, and reports a refused subscribe', async () => {
    let upgradeCookie = null as string | null;
    const subscribed: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/api/collections') return Response.json({ collections: [] });
        if (url.pathname === '/api/ws') {
          upgradeCookie = req.headers.get('cookie');
          return srv.upgrade(req) ? undefined : new Response('no upgrade', { status: 426 });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          subscribed.push(msg);
          if (msg.channel !== '$schema') return;
          ws.send(JSON.stringify({ type: 'subscribed', channel: '$schema' }));
          ws.send(
            JSON.stringify({ type: 'schema:changed', collection: 'orders', action: 'alter' }),
          );
          ws.send(JSON.stringify({ type: 'error', message: 'No read permission for "$schema"' }));
        },
      },
    });
    const out = `${tmpdir()}/zveltio-watch-evt-${Date.now()}.d.ts`;
    const log = spyOn(console, 'log').mockImplementation(() => {});
    let updates = 0;
    const errors: string[] = [];
    const stop = await watchSchema(`http://127.0.0.1:${server.port}`, out, {
      headers: { cookie: 'session=abc' },
      onUpdate: () => updates++,
      onError: (e) => errors.push(e.message),
    });
    try {
      for (let i = 0; i < 200 && (updates < 2 || errors.length === 0); i++) await Bun.sleep(10);
      expect(upgradeCookie).toBe('session=abc');
      expect(subscribed).toEqual([{ type: 'subscribe', channel: '$schema' }]);
      expect(updates).toBe(2); // the initial generation, then the event
      expect(errors).toEqual(['Schema watcher: No read permission for "$schema"']);
    } finally {
      stop();
      log.mockRestore();
      server.stop(true);
      await rm(out, { force: true });
    }
  });
});
