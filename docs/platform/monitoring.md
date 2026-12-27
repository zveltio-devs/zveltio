# Monitoring

Prometheus and Grafana observability setup for Zveltio.

## Overview

Zveltio exposes metrics in Prometheus format and ships with pre-configured Grafana dashboards. Both are included in the default `docker-compose.yml` stack.

| Service | URL | Default credentials |
|---------|-----|---------------------|
| Prometheus | `http://localhost:9090`, with `docker-compose.dev.yml` only | None |
| Grafana | `http://localhost:3001` | `admin` and your `GRAFANA_ADMIN_PASSWORD` |
| Metrics endpoint | `http://localhost:3000/metrics` | Refused without `METRICS_TOKEN` |

> **Security:** `/metrics` answers 401 until the engine has a `METRICS_TOKEN` and the request carries it (`Authorization: Bearer <token>`). On a trusted private network, `METRICS_ALLOW_UNAUTHENTICATED=1` opens it instead.

## Prometheus

Metrics are exposed at the `/metrics` endpoint on the engine:

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:3000/metrics
```

Prometheus is configured in `prometheus.yml` to scrape the engine every 15 seconds. In the Docker Compose stack it reads the same `METRICS_TOKEN` as the engine, as a secret, so there is nothing else to set.

## Available Metrics

| Metric | Type | Description |
|--------|------|-------------|
| `http_requests_total` | Counter | HTTP requests by `method` and `status`, without health checks and scrapes |
| `http_request_duration_seconds` | Histogram | HTTP request time by `method` |
| `cache_hits_total`, `cache_misses_total` | Counter | Record lists answered from Valkey, and those that were not there |
| `webhook_deliveries_total` | Counter | Webhook deliveries by `status`: `success`, `failed`, `skipped` (the webhook's role cannot read the record) |
| `webhook_delivery_duration_seconds` | Histogram | Webhook delivery time |
| `webhook_retries_total` | Counter | Webhook deliveries put back to be tried again |
| `flow_runs_total` | Counter | Flow runs that ended, by `status`: `success`, `failed` |
| `schema_jobs_total` | Counter | Schema jobs by `type` (`create_collection`, `add_field`, `alter_field`, `remove_field`, `drop_collection`, `build_index`, `apply_schema`) and `status`. A job tried again counts again |
| `webhook_queue_pending` | Gauge | Webhook deliveries waiting to run |
| `webhook_subscriptions_active` | Gauge | Webhooks switched on |
| `database_connections_active` | Gauge | Connections of the engine's database role that are at work, on every replica |
| `zveltio_requests_total` | Counter | Every HTTP request, health checks and scrapes included |
| `zveltio_uptime_seconds` | Gauge | Time since the engine started |
| `zveltio_extensions_active` | Gauge | Extensions switched on |
| `zveltio_memory_heap_used_bytes`, `zveltio_memory_heap_total_bytes`, `zveltio_memory_heap_usage_percent` | Gauge | Heap |
| `zveltio_memory_rss_bytes` | Gauge | Memory of the process |
| `zveltio_memory_peak_heap_used_bytes`, `zveltio_memory_peak_rss_bytes` | Gauge | The highest value seen at a scrape |

A counter or histogram appears with its first event, so a new engine shows fewer. Each replica counts its own. For a metric per path, use the [slow query log](#slow-query-log) or [tracing](#opentelemetry-advanced): a path label would make a series of every record id.

## Grafana

Access Grafana at `http://localhost:3001` (user `admin`, password `GRAFANA_ADMIN_PASSWORD`). The port is open on the server itself only: from elsewhere, use an SSH tunnel (`ssh -L 3001:localhost:3001 <server>`) or a reverse proxy with TLS.

### Pre-configured Dashboards

| Dashboard | Description |
|-----------|-------------|
| **Zveltio Overview** | Request rate, latency, error rate, cache hit rate, database connections |
| **Webhooks** | Deliveries, success rate, retries, latency, queue |

Dashboards are provisioned automatically from `grafana/dashboards/` — no manual import needed.

### Adding Custom Dashboards

Place a JSON dashboard file in `grafana/dashboards/` and restart Grafana:

```bash
docker compose restart grafana
```

## Slow Query Log

Zveltio automatically logs all requests exceeding the slow query threshold to the `zv_slow_queries` database table and to console (in development).

**Configuration:** the `slow_query_threshold_ms` instance setting (default 200 ms; see [Live tuning settings](configuration.md#live-tuning-settings)):
```bash
curl -X PUT -H "Cookie: ..." -H "Content-Type: application/json" \
  -d '{"value": 500}' "http://localhost:3000/api/settings/slow_query_threshold_ms"
```

**View recent slow queries via API (admin only):**
```bash
curl -H "Cookie: ..." "http://localhost:3000/api/admin/slow-queries?limit=50&min_ms=500"
```

```json
{
  "slow_queries": [
    {
      "method": "GET",
      "path": "/api/data/orders",
      "query_params": { "filter": "{...}", "limit": "500" },
      "duration_ms": 1243,
      "status_code": 200,
      "created_at": "2026-01-01T12:00:00Z"
    }
  ]
}
```

**Query the database directly:**
```sql
-- Top 10 slowest paths (last 24h)
SELECT path, AVG(duration_ms) as avg_ms, MAX(duration_ms) as max_ms, COUNT(*) as hits
FROM zv_slow_queries
WHERE created_at > NOW() - INTERVAL '24 hours'
GROUP BY path
ORDER BY avg_ms DESC
LIMIT 10;
```

## EXPLAIN ANALYZE

For query plan inspection during development and staging, use the built-in explain endpoint (blocked in production):

```bash
curl -X POST http://localhost:3000/api/admin/explain \
  -H "Cookie: ..." \
  -H "Content-Type: application/json" \
  -d '{"collection": "orders", "sort": "created_at", "order": "desc", "limit": 20}'
```

Returns the full PostgreSQL query plan in JSON format.

## OpenTelemetry (Advanced)

For distributed tracing, Zveltio supports OpenTelemetry export. Configure the following environment variables:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://your-collector:4318
OTEL_SERVICE_NAME=zveltio-engine
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.1
```

The endpoint is the collector's base address: the engine sends to `/v1/traces` under it, as JSON over HTTP (port 4318, not the gRPC port 4317). The other standard variables apply too, for example `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer …`.

A trace has one span per request to `/api` and `/ext`, and inside it one per record query. Flow steps and extension schedules have spans of their own. So has each call the engine makes to an address someone configured: a webhook delivery, a flow's HTTP step, a virtual collection's source. So have a push notification sent to Google or Apple and a backup uploaded to S3. Such a span is named by its method and host, and carries the status; the path is left out, since it can be a credential. A request that carries `traceparent` continues that trace, and the answer carries one back. Credentials in paths and query strings are removed. When the engine stops, it sends what is left, for at most three seconds.

Compatible with Jaeger, Tempo, Datadog, and any OTLP-compatible backend.

### From an error to its trace

Every answer of `/api` and `/ext` carries `X-Request-Id`, and an error repeats it as `traceId` (`error.traceId` in the SDK).
The same id is on the request's line in Studio **Request Logs**, where searching for it also shows the functions the request
ran and what they failed with, and it is the id of the trace. A function gets it as `request.headers['x-request-id']`.
A request that sends a W3C `traceparent` keeps its own id. The request log leaves out `/api/auth`, `/api/health` and
`/api/metrics`, and keeps only a share of the successes when `request_log_sample_rate` is below 1; errors are always kept.

## Alerting

To set up alerts in Grafana, navigate to **Alerting → Alert Rules** and create rules based on Prometheus metrics. Recommended alerts:

- Error rate > 5% over 5 minutes
- p99 request latency > 2 seconds
- Database connection pool utilization > 80%
- DDL job failures (any)
- Disk space &lt; 20% on storage volume
