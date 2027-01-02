# Scaling Zveltio Horizontally (High Availability)

Zveltio is designed with a cloud-native, stateless architecture, allowing it to easily scale horizontally to meet enterprise-grade traffic and high-availability (HA) requirements. 

## Architectural Overview

The default Zveltio deployment includes all the necessary components for horizontal scaling out-of-the-box:

1. **Application State (Stateless Engine):** The Zveltio engine holds no localized state. You can spin up as many instances of the engine as you need.
2. **Database & Connection Pooling:** PostgreSQL (with pgvector) handles all relational data. Crucially, Zveltio includes **PgDog** by default — a multi-threaded connection pooler with native SCRAM-SHA-256 support — allowing hundreds of engine instances to connect without overwhelming the database with connection limits.
3. **Session, Caching & Realtime:** **Valkey** acts as the central session store, caching layer, and Pub/Sub message broker. It is **required** — not a scaling nicety. Permission invalidation is published through it, so a fleet without one has each replica serving its own stale answer after a revoke, with nothing reporting the divergence. The engine refuses to start in production when `VALKEY_URL` is unset. When a database event occurs on Engine A, it broadcasts via Valkey so Engine B and C can sync their connected WebSocket clients in realtime.
4. **File Storage:** Files are kept on the engine's own disk by default (`STORAGE_DRIVER=local`). Replicas on one host share it through the Compose volume; replicas on several hosts need an S3-compatible store (`STORAGE_DRIVER=s3`; the Compose file has SeaweedFS under the `storage` profile).
5. **Extensions:** An extension enabled, disabled or uninstalled on one replica is announced on the realtime bus, and every other replica loads or unloads its own copy to match — no restart. The extensions directory does not have to be shared: a replica that lacks the bundle of an enabled marketplace extension — told of the enable while running, or booting (restart, scale-out) onto an empty `EXTENSIONS_DIR` — downloads the version on record from the registry and checks it the way an install does (the digest pinned at install, the registry's declared SHA-256, the Ed25519 signature) before loading it. If the download or a check fails, or the registry now serves a different version, that replica logs why, records it as the extension's load error, and does not load it; a bundle that fails a check is never extracted, and a boot carries on with the other extensions. Extensions already on disk (shipped with the image, `ZVELTIO_EXTENSIONS_PATH`) are never fetched. A shared volume (the Helm chart's `persistence`) is still worth having as an optimisation: it saves each replica the download and keeps booting when the registry is unreachable.

---

## Scaling with Docker Compose (Multi-node / Replicas)

With the proxy of [deployment.md](deployment.md#ssltls-setup) in front, more
replicas are one more change in `docker-compose.override.yml`:

```yaml
services:
  engine:
    # One name and one host port fit one container: the proxy reaches the
    # replicas over the Compose network.
    container_name: !reset null
    ports: !reset []
    environment:
      # The pool of each replica; all of them together stay within the pooler's
      # default_pool_size (60).
      DB_POOL_MAX: '20'
    deploy:
      replicas: 3
```

On the Compose network the name `engine` answers with the address of every
replica. Caddy looks it up for each connection, so it follows the number of
replicas. nginx reads it when it starts: reload it after scaling. Its server
block is the one in [deployment.md](deployment.md#your-own-nginx), run as a
container on `zveltio_internal` with `proxy_pass http://engine:3000`.

A client may reach any replica on any request: sessions are in the database and
Valkey, and realtime events reach every replica.

---

## Splitting API and worker (`ZVELTIO_ROLE`)

By default every replica does everything (`ZVELTIO_ROLE=all`): it serves HTTP and also consumes jobs and runs the schedulers. To scale the two separately, run replicas with a role:

| Role | Serves the API, Studio, realtime | Consumes jobs, runs schedulers | Enqueues jobs |
|------|----------------------------------|--------------------------------|---------------|
| `all` (default) | yes | yes | yes |
| `api` | yes | no | yes |
| `worker` | no: `/health` and `/api/health/*` only, so an orchestrator can probe it | yes | n/a |

An unknown value refuses boot. Every process migrates the database under the advisory lock, so start order does not matter. The boot log names the role and `GET /health` returns it.

What a worker consumes: the schema-change queues (collection, field, index and schema-apply jobs), webhook deliveries, data-triggered flows, extension jobs (`jobs[]`) and their `jobs[].schedule` ticks. What it runs: the flow scheduler (cron flows), backup schedules, the nightly garbage collector and trash purge, the audit anchor, and the legacy extension cron runner.

What the split is worth, measured on 2027-01-01 with 3.0.0-beta.158 on servers of 2 vCPU, 500 clients reading at once and a queue of jobs that each burn a core for two seconds:

| | Requests each second (one record / list) | p95 (one record / list) |
|---|---|---|
| One replica does everything, no jobs | 1370 / 1672 | 392 / 303 ms |
| One replica does everything, jobs running | 1088 / 1175 | 576 / 901 ms |
| An `api` replica, the jobs on a `worker` | 1477 / 1659 | 363 / 311 ms |

No request failed in any of them. The database was on a server of its own, and lists came mostly from the result cache.

Caveats:

- **No worker, no progress.** `POST /api/admin/schema/apply` answers 202 with a `job_id` and the work is a job; a fleet of `api` replicas with no `worker` leaves that job (and every other one: webhook deliveries, flow runs, extension jobs) queued until a worker starts. Run at least one `worker`.
- **Schedulers are safe across replicas, except one.** The flow scheduler, extension job schedules and the backup and anchor schedulers take a lock or `SKIP LOCKED`, so several `worker` replicas do not run a tick twice. The legacy `schedules()` of an extension (v1, kept by ADR 0048) has no such lock: with N workers (or N `all` replicas) it runs N times. No first-party extension uses it; give an extension that does a single worker, or move it to `jobs[].schedule`.
- **Extension routes and actions** are served by `api` replicas only; a `worker` mounts no route.
- The queue is the database: an `api` replica enqueues, and any `worker` on the same database takes the job.
