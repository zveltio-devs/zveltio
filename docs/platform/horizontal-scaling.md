# Scaling Zveltio Horizontally (High Availability)

Zveltio is designed with a cloud-native, stateless architecture, allowing it to easily scale horizontally to meet enterprise-grade traffic and high-availability (HA) requirements. 

## Architectural Overview

The default Zveltio deployment includes all the necessary components for horizontal scaling out-of-the-box:

1. **Application State (Stateless Engine):** The Zveltio engine holds no localized state. You can spin up as many instances of the engine as you need.
2. **Database & Connection Pooling:** PostgreSQL (with pgvector) handles all relational data. Crucially, Zveltio includes **PgDog** by default — a multi-threaded connection pooler with native SCRAM-SHA-256 support — allowing hundreds of engine instances to connect without overwhelming the database with connection limits.
3. **Session, Caching & Realtime:** **Valkey** acts as the central session store, caching layer, and Pub/Sub message broker. It is **required** — not a scaling nicety. Permission invalidation is published through it, so a fleet without one has each replica serving its own stale answer after a revoke, with nothing reporting the divergence. The engine refuses to start in production when `VALKEY_URL` is unset. When a database event occurs on Engine A, it broadcasts via Valkey so Engine B and C can sync their connected WebSocket clients in realtime.
4. **File Storage:** Zveltio uses **SeaweedFS** (S3-compatible) to ensure all scaled engine instances serve and store the exact same assets, bypassing localized disk constraints.
5. **Extensions:** An extension enabled, disabled or uninstalled on one replica is announced on the realtime bus, and every other replica loads or unloads its own copy to match — no restart. The extensions directory does not have to be shared: a replica that lacks the bundle of an enabled marketplace extension — told of the enable while running, or booting (restart, scale-out) onto an empty `EXTENSIONS_DIR` — downloads the version on record from the registry and checks it the way an install does (the digest pinned at install, the registry's declared SHA-256, the Ed25519 signature) before loading it. If the download or a check fails, or the registry now serves a different version, that replica logs why, records it as the extension's load error, and does not load it; a bundle that fails a check is never extracted, and a boot carries on with the other extensions. Extensions already on disk (shipped with the image, `ZVELTIO_EXTENSIONS_PATH`) are never fetched. A shared volume (the Helm chart's `persistence`) is still worth having as an optimisation: it saves each replica the download and keeps booting when the registry is unreachable.

---

## Scaling with Docker Compose (Multi-node / Replicas)

Because the state is already externalized to Valkey and SeaweedFS in your default `docker-compose.yml`, scaling the engine horizontally is as simple as adding a load balancer and increasing the replica count.

### 1. Add a Load Balancer (e.g., Nginx or Traefik)
Create an `nginx.conf` to balance traffic across your engine replicas and handle WebSocket upgrades:

```nginx
events { worker_connections 1024; }

http {
    upstream zveltio_engine {
        # Docker's internal DNS will automatically round-robin traffic 
        # across all replicas of the 'engine' service.
        server engine:3000;
    }

    server {
        listen 80;

        # Standard REST API & Admin Panel traffic
        location / {
            proxy_pass http://zveltio_engine;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
        }

        # WebSocket support for Realtime Sync
        location /api/ws {
            proxy_pass http://zveltio_engine;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection "Upgrade";
            proxy_set_header Host $host;
            proxy_read_timeout 86400; 
        }
    }
}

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

Caveats:

- **No worker, no progress.** `POST /api/admin/schema/apply` answers 202 with a `job_id` and the work is a job; a fleet of `api` replicas with no `worker` leaves that job (and every other one: webhook deliveries, flow runs, extension jobs) queued until a worker starts. Run at least one `worker`.
- **Schedulers are safe across replicas, except one.** The flow scheduler, extension job schedules and the backup and anchor schedulers take a lock or `SKIP LOCKED`, so several `worker` replicas do not run a tick twice. The legacy `schedules()` of an extension (v1, kept by ADR 0048) has no such lock: with N workers (or N `all` replicas) it runs N times. No first-party extension uses it; give an extension that does a single worker, or move it to `jobs[].schedule`.
- **Extension routes and actions** are served by `api` replicas only; a `worker` mounts no route.
- The queue is the database: an `api` replica enqueues, and any `worker` on the same database takes the job.
