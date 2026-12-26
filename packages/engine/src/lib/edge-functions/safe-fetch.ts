/**
 * safeFetch — SSRF-proof wrapper for fetch().
 *
 * Blocks: loopback, link-local, RFC1918 private ranges, cloud metadata,
 * Docker/k8s internals. Validation is delegated to the shared url-validator
 * module, and the connection is then made to the address that validation
 * approved — see `pinnedRequest` below for why the second half matters.
 *
 * Everything the platform sends outbound goes through here: webhook deliveries,
 * flow HTTP nodes, virtual collection sources, Web Push. Those URLs are supplied
 * by tenant admins, which is precisely the threat model.
 */

// Not the barrel: the edge egress bridge imports this module, and the compose
// probe runs it from source with no node_modules (the barrel pulls hono, kysely).
import { isIP } from 'node:net';
import {
  assertNonMetadataResolved,
  assertPublicUrl,
  validatePublicUrl,
} from '../security/url-validator.js';
export { validatePublicUrl, assertPublicUrl, assertNonMetadataResolved };

/**
 * Headers a caller-configured outbound request may not set: the ones that
 * steer how the request is routed or proxied (host, forwarding, URL-rewrite,
 * proxy credentials) and the browser credential headers. Everything else is
 * the author's own business with its own receiver — an API key it types is not
 * one of the engine's. One list for every caller: the flow webhook step and the
 * webhook deliveries kept two that disagreed (x-api-key passed one, not the
 * other; x-forwarded-host the reverse).
 */
const BLOCKED_OUTBOUND_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'host',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-original-url',
  'x-rewrite-url',
  'proxy-authorization',
  'www-authenticate',
]);

/** Also every `x-zveltio-*`: those are the engine's own (a delivery's signature), never the author's. */
export function isBlockedOutboundHeader(name: string): boolean {
  const n = name.toLowerCase();
  return BLOCKED_OUTBOUND_HEADERS.has(n) || n.startsWith('x-zveltio-');
}

/**
 * Whether an egress proxy is in play.
 *
 * Bun's fetch honours these and the `proxy` init option — measured: with
 * `HTTPS_PROXY` pointed at a dead port, a request fails instead of succeeding.
 * When a proxy opens the connection, the URL it is handed must stay the URL the
 * caller meant; rewriting it underneath is an interaction this code does not
 * claim to have tested, so it does not do it.
 */
function proxyConfigured(init?: RequestInit): boolean {
  if (init && 'proxy' in init && (init as { proxy?: unknown }).proxy) return true;
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy,
  );
}

/**
 * Point the request at `address` while keeping it addressed to the host.
 *
 * `assertPublicUrl` resolves the name and checks every address it answers.
 * Handing the NAME to `fetch` then resolves it a second time, and only the first
 * resolution was inspected — so a name under someone else's control can answer
 * public to the check and private to the connection. The check is real and the
 * request still lands inside.
 *
 * Requesting the IP with an explicit `Host` header and a TLS `serverName`
 * removes the second resolution: the connection goes where we decided, and the
 * certificate is still presented and verified for the name. Verified against
 * real hosts before this was written — example.com, github.com and
 * cloudflare.com all answer normally this way, CDN fronting included.
 *
 * `address` is null when there is nothing to pin: an IP literal was never a
 * name. A name that did not resolve never gets here (`safeFetch` refuses it).
 */
function pinnedRequest(
  url: string,
  init: RequestInit,
  address: string | null,
  proxied: (init: RequestInit) => boolean = proxyConfigured,
): { url: string; init: RequestInit } {
  if (!address || proxied(init)) return { url, init };

  const parsed = new URL(url);
  const pinned = new URL(url);
  pinned.hostname = address.includes(':') ? `[${address}]` : address;

  const headers = new Headers(init.headers);
  // `host` carries the port when there is one: a vhost is chosen by authority,
  // not by hostname alone.
  headers.set('host', parsed.host);

  const pinnedInit: RequestInit = { ...init, headers };
  if (parsed.protocol === 'https:') {
    // Without serverName the certificate is checked against the IP and every
    // request fails; with it this is an ordinary verified TLS connection, to a
    // host we chose rather than one the resolver chose twice.
    (pinnedInit as { tls?: Record<string, unknown> }).tls = {
      ...((init as { tls?: Record<string, unknown> }).tls ?? {}),
      serverName: parsed.hostname,
    };
  }
  return { url: pinned.toString(), init: pinnedInit };
}

/** Exposed so a test can assert the request shape without opening a socket. */
export const pinnedRequestForTests = pinnedRequest;

/**
 * A `safeFetch` that opens its connections with `baseFetch()`.
 *
 * For a caller that wraps or replaces `globalThis.fetch` and must not call
 * itself through it. Resolved per request, not captured, so a test that swaps
 * `globalThis.fetch` still sees its stub.
 */
export function createSafeFetch(
  baseFetch: () => typeof fetch,
  /**
   * Throws to refuse a URL, called on every hop before anything is resolved —
   * so a redirect is held to it too, and a refused host is not even looked up.
   * The edge egress bridge passes the function's allowlist here.
   */
  allowUrl?: (url: URL) => void,
  /**
   * Pin even when a proxy is configured (the job runner, ADR 0022): the
   * proxy then connects to the address checked here, never to one it resolves.
   */
  pinThroughProxy = false,
  /**
   * Checks the URL's addresses and answers the one to pin, per hop. The public
   * guard by default; the job runner passes the metadata-only guard for an
   * authority an operator marked private (ADR 0026 decision 5).
   */
  guard: (url: string) => Promise<string | null> = assertPublicUrl,
) {
  const proxied = (init: RequestInit) => !pinThroughProxy && proxyConfigured(init);
  return async function safeFetch(
    input: string | URL | Request,
    init?: RequestInit,
    _hops = 0,
  ): Promise<Response> {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    allowUrl?.(new URL(url));

    // DNS-aware: also rejects hostnames that RESOLVE into private space, which a
    // literal-text blocklist cannot see. Returns the address to connect to.
    const address = await guard(url);

    if (_hops > 5) throw new Error('[safeFetch] Too many redirects.');

    // A `Request` carries its own headers and body, and pinning has to rewrite the
    // URL — so it is unpacked here rather than passed through.
    const baseInit: RequestInit =
      input instanceof Request
        ? {
            method: input.method,
            headers: input.headers,
            body: input.body,
            ...(init ?? {}),
          }
        : (init ?? {});

    // A name that did not resolve here is refused, not handed to fetch by name:
    // fetch would resolve it again, unchecked, and a name under someone else's
    // control can fail the first lookup and answer a private address to the
    // second. With a proxy the proxy resolves, so there is nothing to pin.
    if (!address && !isIP(new URL(url).hostname.replace(/^\[|\]$/g, '')) && !proxied(baseInit)) {
      throw new Error(`[safeFetch] ${new URL(url).hostname} did not resolve; refused unpinned.`);
    }

    // Prevent redirect-based SSRF: intercept redirects and re-validate the Location URL.
    const target = pinnedRequest(url, { ...baseInit, redirect: 'manual' }, address, proxied);
    const response = await baseFetch()(target.url, target.init);
    if (REDIRECT_STATUSES.has(response.status)) {
      // The caller's own redirect mode, which the forced 'manual' above hides:
      // 'manual' wants the 3xx itself, 'error' wants fetch's failure.
      const mode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
      if (mode === 'manual') return response;
      if (mode === 'error')
        throw new TypeError('[safeFetch] Redirect refused: redirect is "error".');
      const location = response.headers.get('location');
      if (!location) throw new Error('[safeFetch] Redirect with no Location header.');
      // Re-validate redirect target to block chains like public.example.com → 169.254.169.254
      const next = new URL(location, url);
      const nextInit = redirectInit(baseInit, response.status, next.origin !== new URL(url).origin);
      return safeFetch(next.toString(), nextInit, _hops + 1);
    }

    // The pinned request went to an address; the caller asked for `url`, and a
    // followed redirect shows as one, as plain fetch reports them.
    return Object.defineProperties(response, {
      url: { value: url },
      redirected: { value: _hops > 0 },
    });
  };
}

const guardedFetch = createSafeFetch(() => fetch);

type CallObserver = (
  method: string,
  url: string,
  call: () => Promise<Response>,
) => Promise<Response>;
let observer: CallObserver | null = null;

/**
 * Run every `safeFetch` call through `observe`; null stops it. Handed in by
 * tracing: this module runs from source with no node_modules, so it cannot
 * import OpenTelemetry.
 */
export function observeOutgoingCalls(observe: CallObserver | null): void {
  observer = observe;
}

export const safeFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  if (!observer) return guardedFetch(input, init);
  const request = input instanceof Request ? input : null;
  return observer(
    (init?.method ?? request?.method ?? 'GET').toUpperCase(),
    request?.url ?? String(input),
    () => guardedFetch(input, init),
  );
};

// The statuses fetch itself follows. A 304 answers a conditional request and
// a 300 has no single target — neither is a hop.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The headers a redirect to another origin keeps. */
const CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
  'range',
  'user-agent',
  'x-zveltio-signature',
]);

/**
 * The request for the next hop, as fetch's own redirect handling would build
 * it (Fetch standard, "HTTP-redirect fetch"). Following redirects by hand means
 * owning these rules too; without them every hop resent the caller's
 * credentials to whatever origin the Location named — a webhook's or a
 * virtual collection's `Authorization` handed to a third party by one open
 * redirect on the configured host.
 */
function redirectInit(init: RequestInit, status: number, crossOrigin: boolean): RequestInit {
  const headers = new Headers(init.headers);
  const next: RequestInit = { ...init, headers };
  const method = (init.method ?? 'GET').toUpperCase();
  if (
    ((status === 301 || status === 302) && method === 'POST') ||
    (status === 303 && method !== 'GET' && method !== 'HEAD')
  ) {
    next.method = 'GET';
    next.body = null;
    for (const h of [
      'content-type',
      'content-length',
      'content-encoding',
      'content-language',
      'content-location',
    ]) {
      headers.delete(h);
    }
  }
  if (crossOrigin) {
    // Any header may be a configured credential, whatever its name, so only
    // those that describe the request go on, and a webhook's signature: it
    // vouches for this body and opens nothing.
    for (const h of [...headers.keys()]) {
      if (!CROSS_ORIGIN_HEADERS.has(h)) headers.delete(h);
    }
  }
  return next;
}
