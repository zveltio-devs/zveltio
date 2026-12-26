import { trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { observeOutgoingCalls } from '../edge-functions/safe-fetch.js';

// ── Prometheus-style labeled counters and histograms ──────────────────────────

interface LabeledCounter {
  inc(labels: Record<string, string>): void;
  toPrometheusLines(name: string, help: string): string[];
}

export function labeledCounter(): LabeledCounter {
  const data = new Map<string, number>();

  const keyOf = (labels: Record<string, string>) =>
    Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}="${v.replace(/"/g, '\\"')}"`)
      .join(',');

  return {
    inc(labels) {
      const key = keyOf(labels);
      data.set(key, (data.get(key) ?? 0) + 1);
    },
    toPrometheusLines(name, help) {
      if (data.size === 0) return [];
      const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} counter`];
      for (const [labels, value] of data.entries()) {
        lines.push(`${name}{${labels}} ${value}`);
      }
      return lines;
    },
  };
}

interface LabeledHistogram {
  observe(labels: Record<string, string>, valueMs: number): void;
  toPrometheusLines(name: string, help: string): string[];
}

export function labeledHistogram(
  buckets: number[] = [10, 50, 100, 250, 500, 1000, 2500, 5000],
): LabeledHistogram {
  type BucketData = { sum: number; count: number; buckets: Map<number, number> };
  const data = new Map<string, BucketData>();

  const keyOf = (labels: Record<string, string>) =>
    Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}="${v.replace(/"/g, '\\"')}"`)
      .join(',');

  return {
    observe(labels, valueMs) {
      const key = keyOf(labels);
      if (!data.has(key)) {
        data.set(key, { sum: 0, count: 0, buckets: new Map(buckets.map((b) => [b, 0])) });
      }
      const entry = data.get(key)!;
      entry.sum += valueMs;
      entry.count++;
      for (const b of buckets) {
        if (valueMs <= b) entry.buckets.set(b, (entry.buckets.get(b) ?? 0) + 1);
      }
    },
    toPrometheusLines(name, help) {
      if (data.size === 0) return [];
      const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
      for (const [labels, entry] of data.entries()) {
        const labelStr = labels ? `{${labels},` : '{';
        for (const [b, count] of entry.buckets.entries()) {
          lines.push(`${name}_bucket${labelStr}le="${b}"} ${count}`);
        }
        lines.push(`${name}_bucket${labelStr}le="+Inf"} ${entry.count}`);
        lines.push(`${name}_sum{${labels}} ${entry.sum.toFixed(3)}`);
        lines.push(`${name}_count{${labels}} ${entry.count}`);
      }
      return lines;
    },
  };
}

// ── Core HTTP + cache + webhook metrics (power the overview/webhooks dashboards)
// These were queried by the shipped Grafana dashboards but never emitted, so the
// dashboards read "No data". Instrumented at the request middleware, the query
// cache, and the webhook delivery path.

/** HTTP request counter — labels: method, status. */
export const httpRequests = labeledCounter();

/** HTTP request duration histogram (seconds) — label: method. */
export const httpRequestDuration = labeledHistogram([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
]);

/** Query-cache hit / miss counters (no labels). */
export const cacheHits = labeledCounter();
export const cacheMisses = labeledCounter();

/** Webhook delivery counter — label: status (success|failed). */
export const webhookDeliveries = labeledCounter();

/** Webhook delivery duration histogram (seconds). */
export const webhookDeliveryDuration = labeledHistogram([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]);

/** Webhook retry counter (no labels). */
export const webhookRetries = labeledCounter();

/** Flow runs that ended — label: status (success|failed). */
export const flowRuns = labeledCounter();

/** Schema jobs (`ddl.*` queues), one per try — labels: type, status (success|failed). */
export const schemaJobs = labeledCounter();

/**
 * All application Prometheus metric lines for /metrics. Point-in-time gauges
 * (db pool, webhook queue) are appended by the /metrics handler, which has the
 * pool + db in scope.
 */
export function getDomainMetricsLines(): string[] {
  return [
    ...httpRequests.toPrometheusLines(
      'http_requests_total',
      'Total HTTP requests by method and status',
    ),
    ...httpRequestDuration.toPrometheusLines(
      'http_request_duration_seconds',
      'HTTP request duration in seconds',
    ),
    ...cacheHits.toPrometheusLines('cache_hits_total', 'Query-cache hits'),
    ...cacheMisses.toPrometheusLines('cache_misses_total', 'Query-cache misses'),
    ...webhookDeliveries.toPrometheusLines(
      'webhook_deliveries_total',
      'Webhook deliveries by status (skipped: the webhook role cannot read the record)',
    ),
    ...webhookDeliveryDuration.toPrometheusLines(
      'webhook_delivery_duration_seconds',
      'Webhook delivery duration in seconds',
    ),
    ...webhookRetries.toPrometheusLines('webhook_retries_total', 'Webhook delivery retries'),
    ...flowRuns.toPrometheusLines('flow_runs_total', 'Flow runs that ended, by status'),
    ...schemaJobs.toPrometheusLines(
      'schema_jobs_total',
      'Schema jobs tried, by type and status (a retry counts again)',
    ),
  ];
}

/**
 * A single point-in-time gauge line for /metrics. Bounded helper so the handler
 * doesn't hand-format Prometheus text.
 */
export function gaugeLine(name: string, help: string, value: number): string[] {
  if (!Number.isFinite(value)) return [];
  return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`];
}

const TRACER_NAME = 'zveltio-engine';

/**
 * Returns a tracer. If OpenTelemetry is not configured, returns a no-op tracer.
 * Activate tracing by setting OTEL_EXPORTER_OTLP_ENDPOINT env var.
 */
export function getTracer() {
  return trace.getTracer(TRACER_NAME);
}

/**
 * Wraps an async operation in an OpenTelemetry span.
 */
export async function traced<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, { kind: SpanKind.INTERNAL, attributes }, async (span) => {
    try {
      const result = await fn();
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * One span for a call the engine makes to another server. It names the host and
 * never the address: a webhook's or a source's path and query can be its
 * credential, and a failure's message can quote them.
 */
export function tracedCall(
  method: string,
  url: string,
  call: () => Promise<Response>,
): Promise<Response> {
  const host = URL.canParse(url) ? new URL(url).hostname : 'invalid';
  const attributes = { 'http.request.method': method, 'server.address': host };
  return getTracer().startActiveSpan(
    `${method} ${host}`,
    { kind: SpanKind.CLIENT, attributes },
    async (span) => {
      try {
        const res = await call();
        span.setAttribute('http.response.status_code', res.status);
        if (res.status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
        return res;
      } catch (err) {
        span.setAttribute('error.type', err instanceof Error ? err.name : 'unknown');
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

let sdk: { shutdown(): Promise<void> } | null = null;

/**
 * Start tracing. No-op if OTEL_EXPORTER_OTLP_ENDPOINT is not set.
 * Call once at bootstrap before processing any requests.
 *
 * The exporter reads its address and headers from the standard variables itself:
 * passed as `url`, the endpoint was used as written, without the `/v1/traces` it is
 * a base for. The SDK brings the W3C traceparent and baggage propagators.
 */
export async function initTelemetry(): Promise<void> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;

  try {
    const { NodeSDK } = await import('@opentelemetry/sdk-node');
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');
    const started = new NodeSDK({
      traceExporter: new OTLPTraceExporter(),
      serviceName: process.env.OTEL_SERVICE_NAME || 'zveltio-engine',
    });
    started.start();
    sdk = started;
    observeOutgoingCalls(tracedCall);
    console.log(`✅ OpenTelemetry initialized → ${process.env.OTEL_EXPORTER_OTLP_ENDPOINT}`);
  } catch (err) {
    console.warn('⚠️ OpenTelemetry init failed (non-fatal):', err);
  }
}

/** Send the spans not sent yet and stop. */
export async function stopTelemetry(): Promise<void> {
  observeOutgoingCalls(null);
  await sdk?.shutdown();
  sdk = null;
}

/**
 * Wraps a Kysely execute() call with a database span.
 * Usage: await tracedQuery('users.list', () => db.selectFrom('users').selectAll().execute())
 */
export async function tracedQuery<T>(operationName: string, fn: () => Promise<T>): Promise<T> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return fn();
  return traced(
    `db.query ${operationName}`,
    { 'db.system': 'postgresql', 'db.operation': operationName },
    fn,
  );
}
