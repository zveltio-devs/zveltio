#!/usr/bin/env bash
# Generează toate variantele de docker-compose pentru o versiune dată
# Usage: ./scripts/generate-compose.sh 2.0.1 ./output/

set -euo pipefail

VERSION="${1:?Usage: $0 <version> <output_dir>}"
OUTPUT_DIR="${2:?Usage: $0 <version> <output_dir>}"
REGISTRY="ghcr.io/zveltio-devs/zveltio-engine"
IMAGE="${REGISTRY}:${VERSION}"

mkdir -p "$OUTPUT_DIR"

# ── The extension runner (RFC extension-runner, steps 4 and 9) ─
# Third-party (worker-isolated) extensions run only here in production: the
# engine refuses to load one when it cannot reach this runner, never runs it in
# its own process. One definition, written into every compose that runs the
# engine. The runner holds nothing worth stealing: none of the engine's
# environment or volumes (only the extensions, read-only), no network at all,
# and no database connection — `db:query` crosses to the engine over the socket.
# It starts as root with only CAP_SETUID/SETGID/KILL and runs every extension
# under a uid of its own, from ZVELTIO_EXT_RUNNER_UID_BASE up, so one extension
# cannot read another's process or replace the runner's socket.
# Egress: `network_mode: none` denies every address. To let extensions reach an
# API, replace it with a network that routes only there — the allowance is for
# every extension in the runner, not per extension as on bare metal. Edge
# functions run here too once the engine sets ZVELTIO_EDGE_TRANSPORT: runner.
EXT_RUNNER_SERVICE="  ext-runner:
    image: ${IMAGE}
    container_name: zveltio-ext-runner
    restart: unless-stopped
    command: ['ext-runner']
    user: '0:0'
    environment:
      NODE_ENV: production
      ZVELTIO_ENGINE_UID: '100'
      ZVELTIO_EXT_RUNNER_SOCKET: /run/zveltio-ext/runner.sock
      ZVELTIO_EXT_RUNNER_UID_BASE: '200000'
    volumes:
      - engine_extensions:/data/extensions:ro
      - ext_runner_socket:/run/zveltio-ext
    network_mode: none
    cap_drop: [ALL]
    # KILL: ending an extension's process, which runs under another uid.
    cap_add: [SETUID, SETGID, KILL]
    security_opt: ['no-new-privileges:true']
    read_only: true
    tmpfs: ['/tmp']
    mem_limit: 1g
    pids_limit: 256
    # Every extension together: one core at most, a quarter of the engine's
    # share when both want it (the chart's 1000m limit, 50m request). Within
    # it each process runs at nice 10 (ADR 0062, F20).
    cpus: 1.0
    cpu_shares: 256
    healthcheck:
      test: ['CMD', 'test', '-S', '/run/zveltio-ext/runner.sock']
      interval: 2s
      timeout: 2s
      retries: 15"
# What the engine adds to reach it: the transport, the socket, and the
# extensions it shares (read-only on the runner's side).
ENGINE_RUNNER_ENV="      ZVELTIO_EXT_TRANSPORT: runner
      ZVELTIO_EXT_RUNNER_SOCKET: /run/zveltio-ext/runner.sock"
ENGINE_RUNNER_VOLUMES="    volumes:
      - engine_extensions:/data/extensions
      - ext_runner_socket:/run/zveltio-ext"
ENGINE_RUNNER_DEPENDS="      ext-runner:
        condition: service_healthy"
RUNNER_VOLUMES="  engine_extensions:
  ext_runner_socket:"

# ── docker-compose.yml (Full Stack) ───────────────────────────
cat > "${OUTPUT_DIR}/docker-compose.yml" << EOF
# Zveltio ${VERSION} — Full Stack
# Includes: Engine, Studio, Client, PostgreSQL, PgDog, Valkey, SeaweedFS
# Generated: $(date -u +%Y-%m-%dT%H:%M:%SZ)
#
# Quick start:
#   curl -fsSL https://github.com/zveltio-devs/zveltio/releases/download/v${VERSION}/env.example -o .env
#   # Edit .env with your credentials
#   docker compose up -d


services:
  postgres:
    image: pgvector/pgvector:pg18
    container_name: zveltio-postgres
    restart: unless-stopped
    environment:
      # PostgreSQL 18 images keep data under /var/lib/postgresql/18/docker and
      # refuse to start while a volume is mounted on .../data. PGDATA keeps the
      # data where this volume has always been mounted.
      PGDATA: /var/lib/postgresql/data
      POSTGRES_USER: \${POSTGRES_USER:-zveltio}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}
      POSTGRES_DB: \${POSTGRES_DB:-zveltio}
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${POSTGRES_USER:-zveltio}"]
      interval: 10s
      timeout: 5s
      retries: 5
    networks:
      - zveltio

  pgdog-init:
    image: alpine:3.19
    container_name: zveltio-pgdog-init
    environment:
      DB_HOST: postgres
      DB_PORT: "5432"
      DB_NAME: \${POSTGRES_DB:-zveltio}
      DB_USER: \${POSTGRES_USER:-zveltio}
      DB_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - pgdog_config:/pgdog
    command:
      - /bin/sh
      - -c
      - |
        printf '[general]\\nhost = "0.0.0.0"\\nport = 6432\\ndefault_pool_size = 60\\nmin_pool_size = 5\\npooler_mode = "session"\\nauth_type = "scram"\\n\\n[[databases]]\\nname = "%s"\\nhost = "%s"\\nport = %s\\n' \\
          "\$\$DB_NAME" "\$\$DB_HOST" "\$\$DB_PORT" > /pgdog/pgdog.toml
        printf '[[users]]\\nname = "%s"\\ndatabase = "%s"\\npassword = "%s"\\n' \\
          "\$\$DB_USER" "\$\$DB_NAME" "\$\$DB_PASSWORD" > /pgdog/users.toml
    restart: "no"
    networks:
      - zveltio

  pgdog:
    image: ghcr.io/pgdogdev/pgdog:v0.1.33
    container_name: zveltio-pgdog
    restart: unless-stopped
    depends_on:
      postgres:
        condition: service_healthy
      pgdog-init:
        condition: service_completed_successfully
    volumes:
      - pgdog_config:/pgdog
    networks:
      - zveltio

  valkey:
    image: valkey/valkey:8-alpine
    container_name: zveltio-valkey
    restart: unless-stopped
    # Password-protected even though this instance is only reachable on the
    # internal compose network — a compromised sibling container should not
    # inherit read/write on sessions and rate-limit state.
    command: valkey-server --requirepass \${VALKEY_PASSWORD:?VALKEY_PASSWORD must be set in .env — generate one with openssl rand -hex 32} --save 60 1 --loglevel warning
    volumes:
      - valkey_data:/data
    healthcheck:
      test: ["CMD", "valkey-cli", "-a", "\${VALKEY_PASSWORD}", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5
    networks:
      - zveltio

  seaweedfs-master:
    image: chrislusf/seaweedfs:4.59
    container_name: zveltio-seaweedfs-master
    restart: unless-stopped
    command: master -mdir=/data -defaultReplication=000
    volumes:
      - seaweedfs_master:/data
    networks:
      - zveltio

  seaweedfs-volume:
    image: chrislusf/seaweedfs:4.59
    container_name: zveltio-seaweedfs-volume
    restart: unless-stopped
    command: volume -dir=/data -max=10 -mserver=seaweedfs-master:9333 -port=8080
    volumes:
      - seaweedfs_volume:/data
    depends_on:
      - seaweedfs-master
    networks:
      - zveltio

  # Renders the SeaweedFS S3 identity file from the environment. It cannot be
  # shipped as a static file with \${VARS} inside: SeaweedFS does not expand
  # environment variables in its JSON config, so a placeholder file grants
  # access to nobody and operators "fix" it by pasting real keys into a
  # versioned file. Compose expands the values below into S3_CONFIG_JSON; the
  # doubled \$\$ keeps the shell from touching it.
  seaweedfs-init:
    image: alpine:3.20
    container_name: zveltio-seaweedfs-init
    environment:
      S3_CONFIG_JSON: '{"identities":[{"name":"zveltio-engine","credentials":[{"accessKey":"\${S3_ACCESS_KEY:?Set S3_ACCESS_KEY in .env}","secretKey":"\${S3_SECRET_KEY:?Set S3_SECRET_KEY in .env}"}],"actions":["Read:zveltio","Write:zveltio","List:zveltio","Tagging:zveltio","Admin:zveltio"]}]}'
    command: ["sh", "-c", "printf '%s' \"\$\$S3_CONFIG_JSON\" > /config/s3-config.json"]
    volumes:
      - seaweedfs_config:/config

  seaweedfs-filer:
    image: chrislusf/seaweedfs:4.59
    container_name: zveltio-seaweedfs-filer
    restart: unless-stopped
    # -s3.config is what turns on authentication. Without it the filer serves
    # anonymous read/write/delete on the S3 port — which was published on
    # 0.0.0.0. Bound to loopback for the same reason as Valkey above.
    command: filer -master=seaweedfs-master:9333 -s3 -s3.config=/config/s3-config.json
    ports:
      - "127.0.0.1:\${S3_PORT:-8333}:8333"
    volumes:
      # The names and places of every stored file. Without a volume of its own a
      # `docker compose down` lost them, and the files with them.
      - seaweedfs_filer:/data
      - seaweedfs_config:/config:ro
    depends_on:
      seaweedfs-volume:
        condition: service_started
      seaweedfs-init:
        condition: service_completed_successfully
    networks:
      - zveltio

  engine:
    image: ${IMAGE}
    container_name: zveltio-engine
    restart: unless-stopped
    ports:
      - "\${PORT:-3000}:3000"
    # Everything else the operator puts in .env (SMTP_*, OAuth, payment keys)
    # reaches the engine. Without this only the keys listed below did, so
    # password-reset mail could not be configured without editing this file.
    # Keys under environment: still win over the file.
    env_file:
      - path: .env
        required: false
    environment:
      # Pinned: the installer's .env says STORAGE_DRIVER=local for NATIVE mode,
      # and through env_file that would move uploads onto the container's own
      # disk, lost on every recreate. Docker stores in S3 (SeaweedFS here).
      STORAGE_DRIVER: s3
      DATABASE_URL: postgres://\${POSTGRES_USER:-zveltio}:\${POSTGRES_PASSWORD}@pgdog:6432/\${POSTGRES_DB:-zveltio}
      VALKEY_URL: redis://:\${VALKEY_PASSWORD}@valkey:6379
      S3_ENDPOINT: http://seaweedfs-filer:8333
      S3_ACCESS_KEY: \${S3_ACCESS_KEY:-zveltio}
      S3_SECRET_KEY: \${S3_SECRET_KEY:?Set S3_SECRET_KEY in .env}
      S3_BUCKET: \${S3_BUCKET:-zveltio}
      PORT: 3000
      NODE_ENV: production
      BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET:?Set BETTER_AUTH_SECRET in .env}
      BETTER_AUTH_SECRETS: \${BETTER_AUTH_SECRETS:-}
      # Production refuses to boot without it (lib/startup-guards.ts): it is the
      # origin written into password-reset and verification mail.
      BETTER_AUTH_URL: \${BETTER_AUTH_URL:?Set BETTER_AUTH_URL in .env to the URL browsers use to reach this instance}
      CORS_ORIGINS: \${CORS_ORIGINS:-}
      MAIL_ENCRYPTION_KEY: \${MAIL_ENCRYPTION_KEY:-}
      # Webhook signing secrets and every encrypted field are refused without it.
      FIELD_ENCRYPTION_KEY: \${FIELD_ENCRYPTION_KEY:-}
      ZVELTIO_VERSION: ${VERSION}
      ZVELTIO_EXTENSIONS: \${ZVELTIO_EXTENSIONS:-ai,workflow/approvals,workflow/checklists,content/pages,data/export,data/import,i18n/translations,crm,communications/mail}
${ENGINE_RUNNER_ENV}
${ENGINE_RUNNER_VOLUMES}
    depends_on:
      postgres:
        condition: service_healthy
      valkey:
        condition: service_healthy
      pgdog:
        condition: service_started
      seaweedfs-filer:
        condition: service_started
${ENGINE_RUNNER_DEPENDS}
    healthcheck:
      test: ["CMD-SHELL", "curl -f http://localhost:3000/health || exit 1"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 40s
    networks:
      - zveltio

${EXT_RUNNER_SERVICE}

volumes:
  postgres_data:
  valkey_data:
  seaweedfs_master:
  seaweedfs_volume:
  seaweedfs_filer:
  seaweedfs_config:
  pgdog_config:
${RUNNER_VOLUMES}

networks:
  zveltio:
    name: zveltio-network
EOF

# ── docker-compose.infra.yml (Infrastructure Only) ────────────
cat > "${OUTPUT_DIR}/docker-compose.infra.yml" << EOF
# Zveltio ${VERSION} — Infrastructure Only
# Use this when running the engine natively with Bun
# Generated: $(date -u +%Y-%m-%dT%H:%M:%SZ)
#
# Quick start:
#   docker compose -f docker-compose.infra.yml up -d
#   zveltio start


services:
  postgres:
    image: pgvector/pgvector:pg18
    container_name: zveltio-postgres
    restart: unless-stopped
    environment:
      # PostgreSQL 18 images keep data under /var/lib/postgresql/18/docker and
      # refuse to start while a volume is mounted on .../data. PGDATA keeps the
      # data where this volume has always been mounted.
      PGDATA: /var/lib/postgresql/data
      POSTGRES_USER: \${POSTGRES_USER:-zveltio}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}
      POSTGRES_DB: \${POSTGRES_DB:-zveltio}
    volumes:
      - postgres_data:/var/lib/postgresql/data
    # Loopback only. infra mode runs the engine natively on this host, so the
    # port has to be published — but publishing it on 0.0.0.0 put the database
    # itself on the public internet, protected by nothing but the password.
    ports:
      - "127.0.0.1:\${POSTGRES_PORT:-5432}:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${POSTGRES_USER:-zveltio}"]
      interval: 10s
      timeout: 5s
      retries: 5

  valkey:
    image: valkey/valkey:8-alpine
    container_name: zveltio-valkey
    restart: unless-stopped
    # --requirepass is mandatory, and the port binds to loopback only. Without
    # both, a native install published an unauthenticated Valkey on 0.0.0.0 —
    # anyone who could reach the host could read sessions and rate-limit state.
    # The engine runs on the host in native mode, so the port must stay
    # published; 127.0.0.1 keeps it reachable there and nowhere else.
    command: valkey-server --requirepass \${VALKEY_PASSWORD:?VALKEY_PASSWORD must be set in .env — generate one with openssl rand -hex 32} --save 60 1 --loglevel warning
    volumes:
      - valkey_data:/data
    ports:
      - "127.0.0.1:\${VALKEY_PORT:-6379}:6379"
    healthcheck:
      test: ["CMD", "valkey-cli", "-a", "\${VALKEY_PASSWORD}", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

  seaweedfs-master:
    image: chrislusf/seaweedfs:4.59
    container_name: zveltio-seaweedfs-master
    restart: unless-stopped
    command: master -mdir=/data -defaultReplication=000
    volumes:
      - seaweedfs_master:/data

  seaweedfs-volume:
    image: chrislusf/seaweedfs:4.59
    container_name: zveltio-seaweedfs-volume
    restart: unless-stopped
    command: volume -dir=/data -max=10 -mserver=seaweedfs-master:9333 -port=8080
    volumes:
      - seaweedfs_volume:/data
    depends_on:
      - seaweedfs-master

  # Renders the SeaweedFS S3 identity file from the environment. It cannot be
  # shipped as a static file with \${VARS} inside: SeaweedFS does not expand
  # environment variables in its JSON config, so a placeholder file grants
  # access to nobody and operators "fix" it by pasting real keys into a
  # versioned file. Compose expands the values below into S3_CONFIG_JSON; the
  # doubled \$\$ keeps the shell from touching it.
  seaweedfs-init:
    image: alpine:3.20
    container_name: zveltio-seaweedfs-init
    environment:
      S3_CONFIG_JSON: '{"identities":[{"name":"zveltio-engine","credentials":[{"accessKey":"\${S3_ACCESS_KEY:?Set S3_ACCESS_KEY in .env}","secretKey":"\${S3_SECRET_KEY:?Set S3_SECRET_KEY in .env}"}],"actions":["Read:zveltio","Write:zveltio","List:zveltio","Tagging:zveltio","Admin:zveltio"]}]}'
    command: ["sh", "-c", "printf '%s' \"\$\$S3_CONFIG_JSON\" > /config/s3-config.json"]
    volumes:
      - seaweedfs_config:/config

  seaweedfs-filer:
    image: chrislusf/seaweedfs:4.59
    container_name: zveltio-seaweedfs-filer
    restart: unless-stopped
    # -s3.config is what turns on authentication. Without it the filer serves
    # anonymous read/write/delete on the S3 port — which was published on
    # 0.0.0.0. Bound to loopback for the same reason as Valkey above.
    command: filer -master=seaweedfs-master:9333 -s3 -s3.config=/config/s3-config.json
    ports:
      - "127.0.0.1:\${S3_PORT:-8333}:8333"
    volumes:
      # The names and places of every stored file. Without a volume of its own a
      # `docker compose down` lost them, and the files with them.
      - seaweedfs_filer:/data
      - seaweedfs_config:/config:ro
    depends_on:
      seaweedfs-volume:
        condition: service_started
      seaweedfs-init:
        condition: service_completed_successfully

volumes:
  postgres_data:
  valkey_data:
  seaweedfs_master:
  seaweedfs_volume:
  seaweedfs_filer:
  seaweedfs_config:
EOF

# ── docker-compose.engine.yml (Engine Only) ───────────────────
cat > "${OUTPUT_DIR}/docker-compose.engine.yml" << EOF
# Zveltio ${VERSION} — Engine Only
# Use this when you have your own PostgreSQL, Redis, and S3
# Generated: $(date -u +%Y-%m-%dT%H:%M:%SZ)
#
# Prerequisites: set DATABASE_URL, VALKEY_URL, S3_ENDPOINT in .env


services:
  engine:
    image: ${IMAGE}
    container_name: zveltio-engine
    restart: unless-stopped
    ports:
      - "\${PORT:-3000}:3000"
    # Everything else the operator puts in .env (SMTP_*, OAuth, payment keys)
    # reaches the engine. Without this only the keys listed below did, so
    # password-reset mail could not be configured without editing this file.
    # Keys under environment: still win over the file.
    env_file:
      - path: .env
        required: false
    environment:
      # Pinned: the installer's .env says STORAGE_DRIVER=local for NATIVE mode,
      # and through env_file that would move uploads onto the container's own
      # disk, lost on every recreate. Docker stores in S3 (SeaweedFS here).
      STORAGE_DRIVER: s3
      DATABASE_URL: \${DATABASE_URL:?Set DATABASE_URL in .env}
      VALKEY_URL: \${VALKEY_URL:?Set VALKEY_URL in .env}
      S3_ENDPOINT: \${S3_ENDPOINT:?Set S3_ENDPOINT in .env}
      S3_ACCESS_KEY: \${S3_ACCESS_KEY}
      S3_SECRET_KEY: \${S3_SECRET_KEY}
      S3_BUCKET: \${S3_BUCKET:-zveltio}
      PORT: 3000
      NODE_ENV: production
      BETTER_AUTH_SECRET: \${BETTER_AUTH_SECRET:?Set BETTER_AUTH_SECRET in .env}
      BETTER_AUTH_SECRETS: \${BETTER_AUTH_SECRETS:-}
      # Production refuses to boot without it (lib/startup-guards.ts): it is the
      # origin written into password-reset and verification mail.
      BETTER_AUTH_URL: \${BETTER_AUTH_URL:?Set BETTER_AUTH_URL in .env to the URL browsers use to reach this instance}
      CORS_ORIGINS: \${CORS_ORIGINS:-}
      MAIL_ENCRYPTION_KEY: \${MAIL_ENCRYPTION_KEY:-}
      # Webhook signing secrets and every encrypted field are refused without it.
      FIELD_ENCRYPTION_KEY: \${FIELD_ENCRYPTION_KEY:-}
      ZVELTIO_VERSION: ${VERSION}
      ZVELTIO_EXTENSIONS: \${ZVELTIO_EXTENSIONS:-ai,workflow/approvals,workflow/checklists,content/pages,data/export,data/import,i18n/translations,crm,communications/mail}
${ENGINE_RUNNER_ENV}
${ENGINE_RUNNER_VOLUMES}
    healthcheck:
      test: ["CMD-SHELL", "curl -f http://localhost:3000/health || exit 1"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 40s
    depends_on:
${ENGINE_RUNNER_DEPENDS}

${EXT_RUNNER_SERVICE}

volumes:
${RUNNER_VOLUMES}
EOF

echo "✅ Generated compose files in ${OUTPUT_DIR}"
