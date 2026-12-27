# Deploying Zveltio on Kubernetes

This guide walks through installing the engine on K8s via the official Helm chart in [`charts/zveltio`](../../charts/zveltio).

The chart ships **only the engine**. Postgres, Valkey, and S3-compatible storage are external by default — most production deployments use managed services for these (Cloud SQL / RDS / Aiven / Supabase Postgres, ElastiCache / Memorystore / Aiven Valkey, S3 / R2 / MinIO). For dev / staging, in-cluster Postgres + Valkey are available behind feature flags.

## Quick start (single-node, dev)

```bash
# 1. Add the chart locally
cd charts/zveltio

# 2. Generate the required secrets
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)   # 64 hex chars; anything else is refused
MAIL_ENCRYPTION_KEY=$(openssl rand -hex 32)   # same shape; base64 is refused at boot

# 3. Install
helm install zveltio . \
  --namespace zveltio --create-namespace \
  --set postgresql.enabled=true \
  --set postgresql.auth.password="$(openssl rand -hex 16)" \
  --set redis.enabled=true \
  --set engine.config.betterAuthSecret="$BETTER_AUTH_SECRET" \
  --set engine.config.betterAuthUrl="http://localhost:3000" \
  --set engine.config.encryptionKey="$ENCRYPTION_KEY" \
  --set engine.config.mailEncryptionKey="$MAIL_ENCRYPTION_KEY"

# 4. Wait for the engine to be ready
kubectl rollout status deploy/zveltio-engine -n zveltio --timeout=120s

# 5. Open the admin UI
kubectl port-forward svc/zveltio-engine 3000:3000 -n zveltio
#   then: http://localhost:3000/admin

# 6. Create the first super-admin; the password is read from standard input
read -rs PASSWORD
printf '%s' "$PASSWORD" | kubectl exec -i deploy/zveltio-engine -n zveltio -- \
  zveltio create-god --email you@example.com
```

## Production

For production, set values via a `values-prod.yaml` file:

```yaml
# values-prod.yaml
engine:
  replicaCount: 3
  image:
    tag: "3.0.0-beta.150"  # pin a release (no leading "v")
  resources:
    limits:   { cpu: 4000m, memory: 2Gi }
    requests: { cpu: 500m, memory: 512Mi }
  existingSecret: zveltio-prod-env   # see "Secret management" below
  config:
    # databaseUrl, encryptionKey, etc. live in the existingSecret;
    # only non-sensitive overrides go here.
    betterAuthUrl: https://zveltio.example.com
    valkeyUrl: ""  # leave empty if filled by existingSecret
    s3:
      endpoint: https://s3.example.com
      bucket: zveltio-uploads
      region: auto

ingress:
  enabled: true
  className: nginx
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
    nginx.ingress.kubernetes.io/proxy-body-size: "55m"  # max_request_upload_size_mb + 5
    nginx.ingress.kubernetes.io/proxy-read-timeout: "120"
  hosts:
    - host: zveltio.example.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: zveltio-tls
      hosts: [zveltio.example.com]

autoscaling:
  enabled: true
  minReplicas: 3
  maxReplicas: 20
  targetCPUUtilizationPercentage: 75

podDisruptionBudget:
  enabled: true
  minAvailable: 2

persistence:
  enabled: true
  # More than one pod needs a claim every node can mount (EFS, Filestore, Azure
  # Files, CephFS). With S3 for uploads, `enabled: false` works too.
  accessMode: ReadWriteMany
  storageClass: efs-sc
  size: 50Gi

migrationJob:
  enabled: true  # blue/green deploys benefit from explicit pre-deploy migrate

networkPolicy:
  ingressFrom:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: ingress-nginx
  # Where the managed Postgres and Valkey live. Unset, the engine pod may open
  # TCP 5432 / 6379 to any address. NetworkPolicy takes no host names: give CIDRs.
  databaseTo:
    - ipBlock: { cidr: 10.20.0.0/24 }
  cacheTo:
    - ipBlock: { cidr: 10.20.1.0/24 }
```

The engine pod keeps TCP 443 to any address (extension registry, webhooks,
OAuth providers, object stores). The extension runner is a sidecar in the same
pod and shares this policy; what keeps an extension off the network is the
runner's seccomp socket ban, which refuses every socket family.

Then:

```bash
helm upgrade --install zveltio ./charts/zveltio \
  -n zveltio --create-namespace \
  -f values-prod.yaml
```

## The database role

Point `DATABASE_URL` at a plain role, not at `postgres`.

Postgres does not apply row-level security to a `SUPERUSER` or `BYPASSRLS`
role — not even with `FORCE ROW LEVEL SECURITY`. Every tenant-isolation policy
in the schema is inert against such a connection, so a multi-tenant install
running as `postgres` has no database-level isolation between tenants at all.
The engine refuses to start in production when it detects this and has no way
to compensate.

Two of the things a fresh install needs genuinely do require a superuser, so
they are done once, up front, by a script that ships with the engine:

```bash
PGHOST=… PGUSER=postgres PGPASSWORD=… \
  ./scripts/bootstrap-db-role.sh zveltio zveltio_app '<engine password>'
```

That creates the database, creates `zveltio_app` as `NOSUPERUSER NOBYPASSRLS`,
installs the `vector` and `postgis` extensions (neither is a "trusted"
extension, so only a superuser can create them), and pre-creates the
`zveltio_rls` role that tenant transactions switch into. Afterwards the engine
never needs superuser again — migrations, extension installs, and DDL all run
as the owning role.

At boot the engine reports which of three states it is in:

| Log line | Meaning |
|---|---|
| `🔒 Tenant RLS enforced via the zveltio_rls role` | Tenant requests run as `zveltio_rls`; RLS applies. |
| `🔒 Tenant RLS enforced natively` | The connection is already a plain role; RLS binds it directly. |
| `❌ [tenant-rls] … isolation is NOT enforced` | No enforcement role **and** the connection bypasses RLS. Fatal in production. |

There is no override: run the engine as a plain role, or let migration 030 create
`zveltio_rls` (`ZVELTIO_ALLOW_UNENFORCED_RLS` was removed by ADR 0058).

## Secret management

The chart's `engine.config.*` fields can hold secrets inline — fine for local dev. For production, set `engine.existingSecret: <name>` to reuse a Secret managed externally. The chart reads `envFrom: secretRef` so every key in the Secret becomes an engine env var.

Expected keys in the existing Secret:

| Key | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | `postgres://...` — **must not be a superuser**, see below |
| `NATIVE_DATABASE_URL` | when behind PgBouncer | Bypasses pooler for LISTEN/NOTIFY |
| `VALKEY_URL` | **yes** | `redis://...` — the engine refuses to start in production without it; see below |
| `BETTER_AUTH_SECRET` | yes | 32+ random chars |
| `BETTER_AUTH_URL` | yes | Public base URL |
| `FIELD_ENCRYPTION_KEY` | yes | AES-256-GCM field key, 64 hex characters (`ENCRYPTION_KEY` is not read). Rotation: `FIELD_ENCRYPTION_KEYS`, see [security](security.md) |
| `MAIL_ENCRYPTION_KEY` | optional | Only reads mail 1.x `aes256gcm:` values, or for an extension sealing with `keyring: 'mail'` |
| `METRICS_TOKEN` | recommended | Bearer for `/metrics` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | optional | OpenTelemetry collector |
| `S3_*` | when using S3 storage | endpoint / bucket / region / keys |
| `REGISTRY_PUBLIC_KEYS_JSON` | when verifying signed extensions | See `docs/extensions/developer-guide.md` |

**External Secrets Operator** + Vault / AWS Secrets Manager / GCP Secret Manager is the recommended pattern. Sealed-secrets works too if you prefer GitOps.

## Valkey is required

Not for speed. Without a shared cache, `invalidateUserPermCache` sends its `DEL`
to nothing: a demoted god or a revoked grant reaches only the replica that made
the change, and every other one serves the old answer until its own in-process
entry expires. Nothing reports that, which is what makes it worse than an
outright failure.

The engine refuses to start in production when `VALKEY_URL` is unset. An operator
who runs a single replica can set `ZVELTIO_SINGLE_INSTANCE=1` instead. During a
rolling update the old pod keeps serving for 15 seconds after the new one starts, then
answers 503 to everything except the health endpoints until it is stopped. For more
than one replica, run Valkey.

This is about CONFIGURATION, not uptime. Valkey being configured and temporarily
unreachable still degrades rather than crashing, exactly as
`OPERATIONS-DEGRADATION.md` describes; that contract is unchanged.

## Realtime + horizontal scaling

The engine supports two cross-instance realtime backends (S5-03):

- **Valkey PUB/SUB** (preferred for ≥3 replicas) — set `engine.config.valkeyUrl` or `redis.enabled: true`.
- **Postgres LISTEN/NOTIFY** (default fallback) — works with any deployment that has `DATABASE_URL`, no extra services needed.

The bus picks one automatically based on env. Both filter self-echo via a per-pod origin id so WS clients on the originating replica don't receive duplicate events.

## Schema migrations

Two patterns, controlled by `engine.config.migrationsAuto` and `migrationJob.enabled`:

| Setting | Behavior |
|---|---|
| `migrationsAuto: "true"` (default) + `migrationJob.enabled: false` | Engine pod applies pending migrations on startup under a transaction-scoped advisory lock. Replicas wait for it; only one applies. |
| `migrationsAuto: "false"` + `migrationJob.enabled: true` | Helm runs a post-install/pre-upgrade Job (the image's `migrate` command); on an upgrade it applies migrations before any new engine pod starts. Blue/green-friendly. |
| Both true | Job runs first, engines find nothing to migrate. Redundant but safe. |
| Both false | You manage migrations manually with `zveltio migrate`. CI / explicit-control deploys only. |

## Persistence

The engine writes downloaded extension archives, unpacked extension code, and (when S3 is not configured) uploads under `/data` in the container. The chart creates a PVC by default (`persistence.enabled: true`).

For stateless pods, store uploads and backups in S3 and set `persistence.enabled: false`: each new pod downloads the enabled extensions from the registry.

With the default `ReadWriteOnce` claim the chart uses the `Recreate` strategy, because two pods cannot hold the claim on different nodes: an upgrade stops the old pod first, and the engine is away while the new one boots. With `ReadWriteMany`, or without a claim, upgrades roll.

`ZVELTIO_INSTANCES` is set to `engine.replicaCount`, or `autoscaling.maxReplicas`, so the pods together stay inside the database's connection limit.

## Probes

The chart sets all three probes (`engine.startupProbe`, `engine.livenessProbe`, `engine.readinessProbe` in `values.yaml`):

| Endpoint | Auth | Probe | Answers |
|---|---|---|---|
| `GET /health` | none | startup, liveness | 200 while the process answers. Asks nothing else, so a database outage does not restart the pods. |
| `GET /api/health/ready` | none | readiness | 200 when the database answers and its migrations are applied, else 503: the pod gets no traffic until it is back. |
| `GET /api/health` | none | none: load balancers and uptime checks | 200, or 503 when the database does not answer. |
| `GET /api/health/deep` | auth | none: dashboards and alarms | Every subsystem and extension check, and `advisor`: not ok while the [Advisor](operations.md#the-advisor) has something critical open. |

The first boot applies every migration and loads the extensions before it answers. The startup probe gives it five minutes; raise `engine.startupProbe.failureThreshold` for a slow database.

`/api/health` deliberately returns minimal info (no engine version,
no schema version) per the security-sprint policy. Use
`/api/version` (auth-gated) for richer details, and
`/api/health/deep` (also auth-gated) for production alarms on
downstream-dependency failures.

## Observability

- Prometheus scrape target: `GET /metrics` with `Authorization: Bearer $METRICS_TOKEN`.
- OpenTelemetry: set `OTEL_EXPORTER_OTLP_ENDPOINT` to your collector.
- Logs: stdout. Use Loki, CloudWatch, or your platform's default.

## Uninstall

```bash
helm uninstall zveltio -n zveltio
```

The chart's PVCs (engine data + Postgres data when enabled) are NOT deleted by `helm uninstall` — they're retained to prevent accidental data loss. Delete them explicitly:

```bash
kubectl delete pvc -l app.kubernetes.io/instance=zveltio -n zveltio
```

## Chart development

Lint locally before submitting a chart PR:

```bash
helm lint ./charts/zveltio
helm template test ./charts/zveltio --debug | kubectl apply --dry-run=client -f -
```

Render with a values override to check specific scenarios:

```bash
# Production-style with HPA + ingress
helm template zveltio ./charts/zveltio -f values-prod.yaml

# Dev-style with in-cluster Postgres
helm template zveltio ./charts/zveltio --set postgresql.enabled=true
```
