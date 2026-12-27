# 🚀 Zveltio Deployment Guide

Complete guide for deploying Zveltio to production.

---

## Table of Contents

- [Overview](#overview)
- [Production Requirements](#production-requirements)
- [Docker Deployment](#docker-deployment)
- [Environment Configuration](#environment-configuration)
- [PaaS: Fly.io, Railway, Render](#paas-flyio-railway-render)
- [SSL/TLS Setup](#ssltls-setup)
- [Monitoring](#monitoring)
- [Backup Strategies](#backup-strategies)
- [Scaling](#scaling)

---

## Overview

Zveltio can be deployed using Docker Compose for most use cases. For enterprise deployments, Kubernetes or other orchestration platforms can be used.

### Architecture

```
Internet
   ↓
Caddy, or your own proxy (HTTPS)
   ↓
┌─────────────────────────────────┐
│  Docker Compose Services:       │
│  • Engine (API, Studio /admin)  │
│  • PostgreSQL + PgDog           │
│  • Valkey (Cache)               │
│  • SeaweedFS (optional storage) │
└─────────────────────────────────┘
```

---

## Production Requirements

### Software

| Software       | Version   |
| -------------- | --------- |
| PostgreSQL     | 18        |
| Docker         | >= 24.0.0 |
| Docker Compose | >= 2.20.0 |
| Git            | >= 2.40.0 |

### Hardware

The measured sizes, and what each extension adds, are in
[installation.md](installation.md#system-requirements).

---

## Docker Deployment

### Step 1: Clone and Configure

```bash
# Clone repository
git clone https://github.com/zveltio-devs/zveltio.git
cd zveltio

# Create .env, the file Docker Compose reads, with new secrets
cp .env.example .env
for name in POSTGRES_PASSWORD VALKEY_PASSWORD S3_ACCESS_KEY S3_SECRET_KEY METRICS_TOKEN \
            GRAFANA_ADMIN_PASSWORD BETTER_AUTH_SECRET FIELD_ENCRYPTION_KEY; do
  sed -i.bak "s|^$name=\$|$name=$(openssl rand -hex 32)|" .env && rm .env.bak
done
```

### Step 2: Configure Environment

Edit `.env`:

```env
# The address the browser uses; Studio is served there too, under /admin
BETTER_AUTH_URL=https://zveltio.yourdomain.com
# Every origin a browser calls from: the one above, and your own front ends
CORS_ORIGINS=https://zveltio.yourdomain.com,https://app.yourdomain.com
# The engine sits behind the HTTPS proxy of "SSL/TLS Setup": read the client's
# address from it. Leave it out if the engine's port is open to the internet.
TRUSTED_PROXY=true
```

`docker-compose.yml` builds `DATABASE_URL` and `VALKEY_URL` from the passwords.
A comment goes on its own line, never behind a value: Compose reads
`NAME=   # note` as the value `# note`.

### Step 3: Production Docker Compose

The included `docker-compose.yml` is production-ready. Key configurations:

- Health checks for all services
- Restart policies
- Network isolation
- Volume persistence

### Step 4: Start Services

```bash
# Start all services
docker compose up -d

# Check status
docker compose ps
```

### Step 5: Initialize Database

```bash
# The engine ran the migrations when it started. Create the first administrator;
# the password is read from standard input.
printf '%s' "$PASSWORD" | docker compose run -T --rm engine create-god --email you@example.com
```

---

## PaaS: Fly.io, Railway, Render

`fly.toml`, `railway.json` and `render.yaml` build the Dockerfile's default
target (`standalone`): one container with the engine and the extension runner.
That image sets `ZVELTIO_SINGLE_INSTANCE=1`, so it boots without Valkey and the
newest instance serves; each file asks for one instance. Add Valkey and set
`VALKEY_URL` to run several — the mode then turns itself off.

| | Set before the first deploy |
|---|---|
| Fly.io | `fly secrets set DATABASE_URL=... BETTER_AUTH_SECRET=...`; change `BETTER_AUTH_URL` in `fly.toml` to your app's URL; deploy with `fly deploy --ha=false` (Fly otherwise starts two machines). |
| Railway | `railway.json` cannot carry variables. In the service's Variables: `DATABASE_URL` (a PostgreSQL 18 service), `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}`. |
| Render | The Blueprint generates `BETTER_AUTH_SECRET`, wires `DATABASE_URL` to a PostgreSQL 18 database and asks for `BETTER_AUTH_URL`. The free database plan expires after 30 days. |

The platform's own edge is the proxy in front. `fly.toml` says so to the engine
(`TRUSTED_PROXY`, `TRUSTED_PROXY_HOPS=2`). On Railway and Render, set
`TRUSTED_PROXY=true` and find the number of hops with
[this check](security-model.md#running-behind-a-proxy); until then all visitors
share one address, and with it the limits.

PostgreSQL 18 or newer is required on every platform. What these platforms do
not give the runner — a network or memory limit per extension — is listed in
[operations.md](operations.md).

None of these platforms has been verified live with the extension jail
(Landlock and seccomp, ADR 0062). The jail fails closed: where the kernel or
the platform's seccomp profile does not allow it, an extension's jailed process
does not run, so its jobs wait and `GET /api/admin/extensions/health` names the
cause in `runner_jobs_wait` (`ext-runner check-landlock` says the same before
deploying). The risk on such a platform is extensions that do not run, never
extensions running unconfined; please report the platform if you hit it.

## How long a request may take

The engine closes a connection that has sent no response bytes for **120
seconds** (`idleTimeout` on `Bun.serve`). Most requests answer in
milliseconds. Schema work whose time grows with the table does not run inside
the request: creating a collection, retyping a field (a table rewrite, about 10
seconds per million rows) and `POST /api/admin/schema/apply` answer `202` with
a job to poll at `GET /api/collections/jobs/:job_id`
([collections.md](../engine/collections.md#long-schema-changes-are-jobs)).

What still works inside the request and can come near the bound on a large
table: adding a field with a volatile default (a rewrite, about 14 seconds per
million rows), and making a field required, unique or indexed (a scan). A
request cut at the bound loses its answer, not its work: the change goes on and
commits, so check the schema before you retry it.

A reverse proxy in front of the engine needs a read timeout at least as long
(nginx `proxy_read_timeout 120s;` — its default is 60 s).

---

## SSL/TLS Setup

`docker-compose.yml` serves plain HTTP on port 3000 and has no proxy. Put one in
front of it: a session cookie is `Secure` in production, so sign-in needs HTTPS.

### Caddy, with a Let's Encrypt certificate

Save this as `docker-compose.override.yml`, which Compose reads on its own, with
your domain. Its DNS record must point at this server, and ports 80 and 443 must
be reachable. Caddy asks for the certificate and renews it.

```yaml
services:
  engine:
    # Only Caddy reaches the engine.
    ports: !reset []
  caddy:
    image: caddy:2
    restart: unless-stopped
    command: caddy reverse-proxy --from zveltio.yourdomain.com --to engine:3000
    ports:
      - '80:80'
      - '443:443'
    volumes:
      # The certificates: without it every new container asks for new ones.
      - caddy_data:/data
    networks:
      - zveltio_internal

volumes:
  caddy_data:
```

```bash
docker compose up -d
```

Set `BETTER_AUTH_URL`, `CORS_ORIGINS` and `TRUSTED_PROXY=true` as in Step 2. The
native install does all of this by itself
([installation.md](installation.md#https-and-what-sits-in-front-of-the-engine-native-mode)).

### Your own nginx

nginx refuses a body over 1 MB, closes a silent connection after 60 seconds and
does not pass a WebSocket on unless it is told to:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    listen 443 ssl;
    server_name zveltio.yourdomain.com;
    ssl_certificate     /etc/letsencrypt/live/zveltio.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/zveltio.yourdomain.com/privkey.pem;

    # At least the instance's upload limits (Studio → Settings → Limits).
    client_max_body_size 55m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        # Replaced: nothing a client sent reaches the engine.
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 120s;
    }

    # The realtime socket stays open.
    location /api/ws {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
    }
}
```

---

## Monitoring

### Prometheus

Metrics are available at `/metrics`:

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:3000/metrics
```

### Grafana

Access Grafana at http://localhost:3001 (user `admin`, password `GRAFANA_ADMIN_PASSWORD`). The port is open on the server itself only: from elsewhere, use an SSH tunnel (`ssh -L 3001:localhost:3001 <server>`) or a reverse proxy with TLS.

**Pre-configured dashboards:**

- Zveltio Overview
- Webhooks

### Health Checks

```bash
# Check engine health
curl http://localhost:3000/health

# Check all services
docker compose ps
```

---

## Backup Strategies

### Database Backup

```bash
# Create backup script
#!/bin/bash
DATE=$(date +%Y%m%d_%H%M%S)
docker compose exec -T db pg_dump -U zveltio zveltio > backup_$DATE.sql

# Compress
gzip backup_$DATE.sql

# Upload to storage
aws s3 cp backup_$DATE.sql.gz s3://your-backup-bucket/
```

### Schedule Backups

```bash
# Daily at 2 AM
0 2 * * * /path/to/backup.sh
```

### Restore from Backup

```bash
# Stop what holds connections to the database
docker compose stop engine pooler

# The dump creates every table, so it goes into an empty database. The old one is
# kept aside until the restored one is checked.
docker compose exec db psql -U zveltio -d postgres -c 'ALTER DATABASE zveltio RENAME TO zveltio_old'
docker compose exec db createdb -U zveltio zveltio
gunzip -c backup_20260304_020000.sql.gz |
  docker compose exec -T db psql -v ON_ERROR_STOP=1 -U zveltio -d zveltio

# Start services
docker compose start pooler engine
```

---

## Scaling

Several engines behind one proxy: [horizontal-scaling.md](horizontal-scaling.md).

---

## Security Hardening

### Firewall

```bash
# Allow only necessary ports
ufw allow 22/tcp   # SSH
ufw allow 80/tcp   # HTTP
ufw allow 443/tcp  # HTTPS
ufw enable
```

### Secrets Management

Never commit secrets to Git:

```bash
# Use .env.production in .gitignore
echo ".env.production" >> .gitignore

# Use Docker secrets or external secret manager
# (AWS Secrets Manager, HashiCorp Vault, etc.)
```

### Regular Updates

```bash
# Pull latest changes
git pull origin main

# Rebuild images
docker compose build

# Restart services
docker compose up -d
```

---

## Troubleshooting

### Service Won't Start

```bash
# Check logs
docker compose logs engine

# Check resource usage
docker stats
```

### Database Connection Issues

```bash
# Verify PgDog connection
docker compose exec engine sh -c 'echo $DATABASE_URL'

# Test connection
docker compose exec db psql -U zveltio -d zveltio -c "SELECT 1"
```

### Performance Issues

1. Check database query performance
2. Monitor Valkey cache hit rate
3. Review Prometheus metrics
4. Check disk I/O
