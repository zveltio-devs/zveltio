import type { MiddlewareHandler } from 'hono';
import {
  context,
  isSpanContextValid,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { loggablePath, loggableUrl, resolveClientIp } from '../lib/security/index.js';

// No-op when OTel is not configured — zero overhead in production without OTEL_EXPORTER_OTLP_ENDPOINT
const isEnabled = () => !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

/**
 * HTTP server span middleware.
 * - Extracts W3C trace context (traceparent / tracestate) from incoming request headers
 * - Creates a SERVER span for the full request lifecycle
 * - Sets http.* attributes and final status code
 * - Injects trace context into response headers so downstream services can correlate
 */
export function tracingMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    if (!isEnabled()) return next();

    // Extract W3C trace context from incoming headers
    const carrier: Record<string, string> = {};
    c.req.raw.headers.forEach((v, k) => {
      carrier[k] = v;
    });
    const parentCtx = propagation.extract(context.active(), carrier);

    const tracer = trace.getTracer('zveltio-engine');
    // Spans leave the process: no credential from the path or the query.
    const route = loggablePath(c);
    const spanName = `${c.req.method} ${route}`;

    return new Promise<void>((resolve, reject) => {
      tracer.startActiveSpan(
        spanName,
        {
          kind: SpanKind.SERVER,
          attributes: {
            'http.method': c.req.method,
            'http.url': loggableUrl(c),
            'http.route': route,
            'http.user_agent': c.req.header('user-agent') ?? '',
            'net.peer.ip': resolveClientIp(c),
          },
        },
        parentCtx,
        async (span) => {
          // A minted id has no trace of its own: the span's is the request's.
          const { traceId } = span.spanContext();
          if (isSpanContextValid(span.spanContext())) c.set('requestId', traceId);
          // Inject current trace context into response so browsers/SDKs can read it
          const responseCarrier: Record<string, string> = {};
          propagation.inject(context.active(), responseCarrier);
          if (responseCarrier['traceparent']) {
            c.res.headers.set('traceparent', responseCarrier['traceparent']);
          }

          try {
            await next();
            const status = c.res.status;
            span.setAttribute('http.status_code', status);
            span.setStatus({ code: status >= 500 ? SpanStatusCode.ERROR : SpanStatusCode.OK });
            span.end();
            resolve();
          } catch (err) {
            span.recordException(err as Error);
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: err instanceof Error ? err.message : String(err),
            });
            span.end();
            reject(err);
          }
        },
      );
    });
  };
}
