/**
 * One id for a request: the W3C trace id, the caller's when it sent a
 * `traceparent`. It is the `X-Request-Id` of the answer, the `traceId` of an
 * error, `request_id` in the request log and in a function's runs, and the id of
 * the trace when tracing is on.
 */
import type { Context, MiddlewareHandler } from 'hono';

declare module 'hono' {
  interface ContextVariableMap {
    requestId: string;
  }
}

export const REQUEST_ID_HEADER = 'X-Request-Id';
const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;
const NONE = '0'.repeat(32);

/** The id of this request. Minted when no middleware named it: an error before them, a test. */
export function requestId(c: Context): string {
  const known = c.get('requestId');
  if (known) return known;
  const sent = TRACEPARENT.exec(c.req.header('traceparent') ?? '')?.[1];
  const id = sent && sent !== NONE ? sent : crypto.randomUUID().replaceAll('-', '');
  c.set('requestId', id);
  return id;
}

export function requestIdHeader(): MiddlewareHandler {
  return async (c, next) => {
    requestId(c);
    await next();
    // Read again: with tracing on, the id is the span's.
    c.header(REQUEST_ID_HEADER, requestId(c));
  };
}
