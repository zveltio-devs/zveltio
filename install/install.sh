#!/usr/bin/env bash
# =============================================================================
# Zveltio — One-command Installer
# =============================================================================
# Native install: Bun + systemd + PostgreSQL 18 + Valkey + SeaweedFS.
# Docker installs go through the release installer instead:
#   curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode docker
# (it uses the published image and compose file). This script's own Docker
# mode downloaded the source docker-compose.yml, which builds from a source
# tree that /opt/zveltio does not have, so it never worked.
#
# Usage:
#   curl -fsSL https://get.zveltio.com/install.sh | bash   (delegates here)
#   bash install/install.sh
#
# Override defaults:
#   ZVELTIO_PORT=4000 ZVELTIO_VERSION=v2.0.0 bash install/install.sh
#
# TLS (ADR 0070): ZVELTIO_TLS=caddy (default) puts Caddy in front with HTTPS.
# ZVELTIO_DOMAIN names the site: a public name gets a Let's Encrypt
# certificate; an internal one (.internal, .lan, .local, .home.arpa, .test)
# or none at all (the server's IP) gets Caddy's own. Asked for when it is not
# set and a terminal is there. ZVELTIO_TLS=none leaves the engine on http and
# TLS to whatever the operator puts in front (their proxy, a tunnel).
#
# Supported OS: Ubuntu 24.04+, Debian 12+
# =============================================================================

set -euo pipefail

# ── Colors ────────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; CYAN='\033[0;36m'; BOLD='\033[1m'; RESET='\033[0m'

info()    { echo -e "${CYAN}[INFO]${RESET}  $*"; }
success() { echo -e "${GREEN}[OK]${RESET}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${RESET}  $*"; }
error()   { echo -e "${RED}[ERROR]${RESET} $*" >&2; }
header()  { echo -e "\n${BOLD}${BLUE}==> $*${RESET}"; }

# ── Config (override via env) ─────────────────────────────────────────────────
ZVELTIO_PORT="${ZVELTIO_PORT:-3000}"
ZVELTIO_VERSION="${ZVELTIO_VERSION:-latest}"
ZVELTIO_DIR="${ZVELTIO_DIR:-/opt/zveltio}"
ZVELTIO_USER="${ZVELTIO_USER:-zveltio}"

# ── Guards ────────────────────────────────────────────────────────────────────
header "Zveltio — Installer"

if [[ $EUID -ne 0 ]]; then
  error "Run as root: sudo bash install/install.sh"
  exit 1
fi

# cloud-init and systemd units run without HOME, and Bun's installer stops there.
export HOME="${HOME:-/root}"

# Downloads go to a directory only root can write. Fixed names in /tmp could be
# swapped by another local user between the download and its use as root.
DOWNLOADS="$(mktemp -d)"
trap 'rm -rf "$DOWNLOADS"' EXIT

# Detect OS
if [[ -f /etc/os-release ]]; then
  . /etc/os-release
  OS_ID="${ID:-}"
  OS_VERSION="${VERSION_ID:-}"
else
  error "Cannot detect OS. Supported: Ubuntu 24.04+, Debian 12+."
  exit 1
fi

case "$OS_ID" in
  ubuntu|debian) ;;
  *)
    error "Unsupported OS: ${OS_ID}. Supported: Ubuntu 24.04+, Debian 12+."
    exit 1
    ;;
esac

info "Detected OS: ${OS_ID} ${OS_VERSION}"

# ── polkit 0.106 or newer ─────────────────────────────────────────────────────
# The engine starts each extension as a systemd unit of its own, by a polkit rule
# that names those units. Ubuntu 22.04 and Debian 11 have polkit
# 0.105, which reads no such rule: every extension failed to start. Its older
# rules cannot name a unit, and would let the engine start any, as root.
OLD_POLKIT=""
case "${OS_ID}" in
  ubuntu) [[ "${OS_VERSION%%.*}" -ge 24 ]] || OLD_POLKIT=1 ;;
  debian) [[ -z "$OS_VERSION" || "${OS_VERSION%%.*}" -ge 12 ]] || OLD_POLKIT=1 ;;
esac
if [[ -n "$OLD_POLKIT" ]]; then
  if [[ -f "${ZVELTIO_DIR}/.version" ]]; then
    warn "No extension can start on ${OS_ID} ${OS_VERSION}: its polkit is too old."
    warn "Move to Ubuntu 24.04 or Debian 12 (docs/platform/disaster-recovery.md, Scenario B2)."
  else
    error "${OS_ID} ${OS_VERSION} is not supported: its polkit is too old, and no extension could start."
    error "Use Ubuntu 24.04 or Debian 12, or install with Docker:"
    error "  curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode docker"
    exit 1
  fi
fi

# ── Native mode needs systemd ─────────────────────────────────────────────────
# The engine runs as a systemd service. WSL without `systemd=true` in
# /etc/wsl.conf, and containers without systemd, cannot host it.
if [[ "${INSTALL_MODE:-native}" != "native" ]] || ! [[ -d /run/systemd/system ]] || ! command -v systemctl &>/dev/null; then
  error "This installer is native only and needs systemd."
  error "On WSL: enable systemd via /etc/wsl.conf (systemd=true), then re-run."
  error "For Docker: curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode docker"
  exit 1
fi

# ── Generate secrets ──────────────────────────────────────────────────────────
gen_secret() { openssl rand -hex 32; }

POSTGRES_PASSWORD=$(gen_secret)
VALKEY_PASSWORD=$(gen_secret)
BETTER_AUTH_SECRET=$(gen_secret)
# Per-field AES-256-GCM key — encrypts collection fields marked
# `encrypted: true`, plus LDAP bindPassword / SAML privateKey / webhook
# signing secrets at rest. Without it those fall back to plaintext (with
# a loud boot warning). Generate fresh per install — rotating later
# invalidates existing ciphertext.
FIELD_ENCRYPTION_KEY=$(gen_secret)
MAIL_ENCRYPTION_KEY=$(gen_secret)
S3_ACCESS_KEY=$(gen_secret | cut -c1-20)
S3_SECRET_KEY=$(gen_secret)
S3_ENDPOINT=http://127.0.0.1:8333
S3_REGION=us-east-1
S3_BUCKET=zveltio
S3_PUBLIC_URL=http://localhost:8333
# /metrics answers 403 to every scraper without it (.env.example: REQUIRED).
METRICS_TOKEN=$(gen_secret)
# pg_dump as the engine's own role refuses this database (FORCE ROW LEVEL
# SECURITY binds the owner), so backups connect as a read-only role of theirs.
BACKUP_DB_USER="${ZVELTIO_USER}_backup"
BACKUP_DB_PASSWORD=$(gen_secret)

# ── Update-safety: preserve an existing install's secrets ─────────────────────
# Re-running the installer to UPDATE must never rotate secrets. Regenerating the
# encryption keys makes all encrypted data (encrypted fields, mail creds, LDAP
# bindPassword, SAML privateKey, webhook secrets) undecryptable; regenerating the
# DB/Valkey passwords or auth secret breaks the running services and every
# session. So if ${ZVELTIO_DIR}/.env already exists, keep whatever it already set.
# The fixed list below is what the new .env rewrites; every other key of the old
# one (BETTER_AUTH_SECRETS, FIELD_ENCRYPTION_KEYS, MAIL_ENCRYPTION_KEYS, *_FILE,
# anything the operator added) is carried over as it was when .env is written.
_OLD_ENV=""
if [[ -f "${ZVELTIO_DIR}/.env" ]]; then
  _OLD_ENV="$(cat "${ZVELTIO_DIR}/.env")"
  # `|| true`: a key the old .env lacks is not an error. Under pipefail the
  # failed grep stopped every rerun of the installer right here, silently.
  _keep_env() { grep -E "^$1=" "${ZVELTIO_DIR}/.env" | head -1 | cut -d= -f2- || true; }
  for _k in POSTGRES_PASSWORD VALKEY_PASSWORD BETTER_AUTH_SECRET \
            FIELD_ENCRYPTION_KEY MAIL_ENCRYPTION_KEY \
            S3_ACCESS_KEY S3_SECRET_KEY METRICS_TOKEN \
            BACKUP_DB_USER BACKUP_DB_PASSWORD \
            S3_ENDPOINT S3_REGION S3_BUCKET S3_PUBLIC_URL; do
    _v="$(_keep_env "$_k")"
    _f="$(_keep_env "${_k}_FILE")"
    [[ -z "$_v" && -n "$_f" && -r "$_f" ]] && _v="$(cat "$_f")"
    [[ -n "$_v" ]] && printf -v "$_k" '%s' "$_v"
  done
  # These two are written only inside an address, so they are read back from it.
  # An address on another server, or a password that is encoded there, is not
  # what this installer wrote.
  _keep_url_password() { sed -nE "s#^$1=[a-z]+://[A-Za-z0-9_]*:([A-Za-z0-9]+)@127\\.0\\.0\\.1:.*#\\1#p" "${ZVELTIO_DIR}/.env" | head -1; }
  _v="$(_keep_url_password VALKEY_URL)"; [[ -n "$_v" ]] && VALKEY_PASSWORD="$_v"
  _v="$(_keep_url_password DATABASE_URL)"; [[ -n "$_v" ]] && POSTGRES_PASSWORD="$_v"
  info "Existing ${ZVELTIO_DIR}/.env detected — preserving its secrets (no key rotation on update)."
  # Where the files are, too: a rerun that went back to the local driver, or to
  # SeaweedFS on this server, no longer found files kept in a bucket elsewhere.
  : "${STORAGE_DRIVER:=$(_keep_env STORAGE_DRIVER)}"
  # A rerun keeps the front-end choice made before, unless one is given now.
  : "${ZVELTIO_TLS:=$(_keep_env ZVELTIO_TLS)}"
  _OLD_DOMAIN="$(_keep_env ZVELTIO_DOMAIN)"
  # Set but empty means "the IP" and must survive the rerun too.
  if [[ -z "${ZVELTIO_DOMAIN+x}" ]] && grep -q '^ZVELTIO_DOMAIN=' "${ZVELTIO_DIR}/.env"; then
    ZVELTIO_DOMAIN="$_OLD_DOMAIN"
  fi
fi

# ── Front end: who terminates TLS (ADR 0070) ──────────────────────────────────
ZVELTIO_TLS="${ZVELTIO_TLS:-caddy}"
if [[ "$ZVELTIO_TLS" == "caddy" && -z "${ZVELTIO_DOMAIN+x}" ]] && { true </dev/tty; } 2>/dev/null; then
  echo -n "  Domain for HTTPS (e.g. app.example.com or zveltio.internal; empty = this server's IP): "
  read -r ZVELTIO_DOMAIN </dev/tty
fi
ZVELTIO_DOMAIN="${ZVELTIO_DOMAIN:-}"
case "$ZVELTIO_TLS" in
  caddy|none) ;;
  *) error "ZVELTIO_TLS must be caddy or none (got '${ZVELTIO_TLS}')."; exit 1 ;;
esac
if [[ -n "$ZVELTIO_DOMAIN" && ! "$ZVELTIO_DOMAIN" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ ]]; then
  error "ZVELTIO_DOMAIN must be a bare host name, like zveltio.example.com."
  exit 1
fi
SERVER_IP=$(hostname -I | awk '{print $1}')
# A passkey is bound to the name it was made on (WebAuthn relying party).
if [[ -n "${_OLD_DOMAIN+x}" && "${_OLD_DOMAIN:-}" != "$ZVELTIO_DOMAIN" ]]; then
  warn "The site name changes from '${_OLD_DOMAIN:-the IP}' to '${ZVELTIO_DOMAIN:-the IP}'."
  warn "Passkeys made on the old name stop working; users add them again. Data, accounts, API keys and authenticator apps stay."
fi
if [[ "$ZVELTIO_TLS" == "caddy" ]]; then
  # Caddy is the only door: the engine listens on loopback and trusts the
  # forwarded client address Caddy sets.
  PUBLIC_URL="https://${ZVELTIO_DOMAIN:-$SERVER_IP}"
  ENGINE_HOST=127.0.0.1
  TRUSTED_PROXY_VALUE=true
else
  PUBLIC_URL="http://localhost:${ZVELTIO_PORT}"
  ENGINE_HOST=0.0.0.0
  TRUSTED_PROXY_VALUE=false
fi

# ── System dependencies (common) ──────────────────────────────────────────────
header "Installing system dependencies"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl wget gnupg2 lsb-release ca-certificates \
  apt-transport-https software-properties-common unzip git openssl sudo
success "System dependencies ready"

# ── RAM detection (used by both modes for tuning) ─────────────────────────────
TOTAL_RAM_MB=$(free -m | awk '/^Mem:/{print $2}')
# PostgreSQL: 12.5% RAM for shared_buffers, 37.5% for effective_cache
PG_SHARED_BUFFERS=$(( TOTAL_RAM_MB / 8 ))
PG_EFFECTIVE_CACHE=$(( TOTAL_RAM_MB * 3 / 8 ))
# Cap at sane maximums
(( PG_SHARED_BUFFERS > 2048 )) && PG_SHARED_BUFFERS=2048
(( PG_EFFECTIVE_CACHE > 6144 )) && PG_EFFECTIVE_CACHE=6144

info "RAM: ${TOTAL_RAM_MB}MB → PostgreSQL shared_buffers=${PG_SHARED_BUFFERS}MB, effective_cache=${PG_EFFECTIVE_CACHE}MB"

# =============================================================================
# NATIVE MODE (Bun + systemd)
# =============================================================================
install_native_mode() {
  # Check if already installed
  if systemctl is-active --quiet zveltio 2>/dev/null; then
    if [[ "$ZVELTIO_TLS" == "caddy" && -n "${_OLD_DOMAIN+x}" && "$_OLD_DOMAIN" != "$ZVELTIO_DOMAIN" ]]; then
      change_site_name
      exit 0
    fi
    warn "Zveltio is already running. Use 'bash ${ZVELTIO_DIR}/update.sh' to update."
    exit 0
  fi

  apt-get install -y -qq build-essential

  # ── PostgreSQL 18 + pgvector ────────────────────────────────────────────────
  header "Installing PostgreSQL 18 + pgvector"

  # PostgreSQL 18 specifically: a host with only another major's psql (the
  # conf path below and the engine both need 18) used to skip this step.
  if ! dpkg -s postgresql-18 &>/dev/null; then
    install -d /usr/share/postgresql-common/pgdg
    curl -fsSL 'https://www.postgresql.org/media/keys/ACCC4CF8.asc' \
      | gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] \
      https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list
    apt-get update -qq
    apt-get install -y -qq postgresql-18 postgresql-18-pgvector
    systemctl enable postgresql
    systemctl start postgresql
    success "PostgreSQL 18 installed"
  else
    info "PostgreSQL already installed: $(psql --version)"
  fi

  # PostGIS — required by the geospatial/postgis extension. Installed here
  # because this is the ONLY moment we have the rights to do it: postgis is not
  # a "trusted" PG extension, so CREATE EXTENSION needs superuser, and the
  # engine's runtime role is deliberately non-superuser (it cannot self-heal at
  # enable time). Best-effort: a missing package (exotic distro / older repo)
  # must not brick the whole install — geospatial is optional; every other
  # feature works without it. Docker installs use the pgvector image (no postgis
  # binaries); managed Postgres exposes postgis via the provider console.
  if apt-get install -y -qq postgresql-18-postgis-3 2>/dev/null; then
    success "PostGIS installed"
  else
    warn "PostGIS package unavailable — the geospatial/postgis extension will need it installed manually"
  fi

  # Validate credentials contain only safe characters (hex from gen_secret, or
  # alphanumeric if user-supplied) to prevent SQL injection via env overrides.
  if [[ ! "$POSTGRES_PASSWORD" =~ ^[a-zA-Z0-9_.-]+$ ]]; then
    error "POSTGRES_PASSWORD contains unsafe characters. Use only alphanumeric, dot, dash, underscore."
    exit 1
  fi
  # One the operator chose in an earlier .env goes into SQL too.
  if [[ ! "$BACKUP_DB_USER" =~ ^[a-z][a-z0-9_]*$ ]]; then
    error "BACKUP_DB_USER must start with a letter and contain only lowercase letters, digits, underscores."
    exit 1
  fi
  if [[ ! "$ZVELTIO_USER" =~ ^[a-z][a-z0-9_]*$ ]]; then
    error "ZVELTIO_USER must start with a letter and contain only lowercase letters, digits, underscores."
    exit 1
  fi

  # The engine role and database are made by the release's
  # bootstrap-db-role.sh, run after the binary download below (it needs the
  # verified checksums file).

  cat > /etc/postgresql/18/main/conf.d/zveltio.conf << EOF
shared_buffers = ${PG_SHARED_BUFFERS}MB
effective_cache_size = ${PG_EFFECTIVE_CACHE}MB
maintenance_work_mem = 64MB
work_mem = 4MB
max_connections = 200
wal_level = logical
max_replication_slots = 4
max_wal_senders = 4
checkpoint_completion_target = 0.9
random_page_cost = 1.1
EOF

  systemctl restart postgresql
  success "PostgreSQL configured (shared_buffers=${PG_SHARED_BUFFERS}MB)"

  # ── Valkey ──────────────────────────────────────────────────────────────────
  header "Installing Valkey"

  # Set before the branch: on a rerun Valkey is already there, and under
  # `set -u` the check further down failed with "unbound variable".
  local VALKEY_PKG_MANAGED=false
  dpkg -s valkey-server &>/dev/null && VALKEY_PKG_MANAGED=true
  if ! command -v valkey-server &>/dev/null; then
    # Only where the distribution has no package (Ubuntu 22.04), so nothing else updates it:
    # keep it on the newest patch. 8.0.2 had CVE-2025-49844 (fixed in 8.0.6).
    local VALKEY_VER="8.0.14"
    local VALKEY_INSTALLED=false

    # 1. Package manager — fastest path, works on most distros (valkey.io/topics/installation/)
    case "${OS_ID:-}" in
      ubuntu|debian|raspbian|devuan|linuxmint)
        if apt-get install -y -qq valkey 2>/dev/null; then
          VALKEY_INSTALLED=true; VALKEY_PKG_MANAGED=true; success "Valkey installed via apt"
        fi ;;
      fedora)
        if dnf install -y -q valkey 2>/dev/null; then
          VALKEY_INSTALLED=true; VALKEY_PKG_MANAGED=true; success "Valkey installed via dnf"
        fi ;;
      centos|rhel|rocky|almalinux)
        dnf install -y -q epel-release 2>/dev/null || yum install -y -q epel-release 2>/dev/null || true
        if dnf install -y -q valkey 2>/dev/null || yum install -y -q valkey 2>/dev/null; then
          VALKEY_INSTALLED=true; VALKEY_PKG_MANAGED=true; success "Valkey installed via yum/dnf"
        fi ;;
      arch|manjaro)
        if pacman -Sy --noconfirm valkey 2>/dev/null; then
          VALKEY_INSTALLED=true; VALKEY_PKG_MANAGED=true; success "Valkey installed via pacman"
        fi ;;
      alpine)
        if apk add -q valkey 2>/dev/null; then
          VALKEY_INSTALLED=true; VALKEY_PKG_MANAGED=true; success "Valkey installed via apk"
        fi ;;
    esac

    # 2. Pre-built binary — fallback for older distros where package not yet available
    if [[ "$VALKEY_INSTALLED" == "false" ]]; then
      warn "Valkey not in package repos — trying pre-built binary..."
      local ARCH
      ARCH=$(dpkg --print-architecture 2>/dev/null || uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')

      if [[ "$ARCH" == "amd64" || "$ARCH" == "arm64" ]]; then
        local DISTRO_CODENAME
        DISTRO_CODENAME=$(lsb_release -cs 2>/dev/null || echo "")
        local URLS=()
        [[ -n "$DISTRO_CODENAME" ]] && \
          URLS+=("https://github.com/valkey-io/valkey/releases/download/${VALKEY_VER}/valkey-${VALKEY_VER}-${DISTRO_CODENAME}-${ARCH}.tar.gz")
        URLS+=("https://github.com/valkey-io/valkey/releases/download/${VALKEY_VER}/valkey-${VALKEY_VER}-noble-${ARCH}.tar.gz")
        URLS+=("https://github.com/valkey-io/valkey/releases/download/${VALKEY_VER}/valkey-${VALKEY_VER}-bookworm-${ARCH}.tar.gz")
        URLS+=("https://github.com/valkey-io/valkey/releases/download/${VALKEY_VER}/valkey-${VALKEY_VER}-jammy-${ARCH}.tar.gz")

        for url in "${URLS[@]}"; do
          info "Trying ${url##*/}..."
          if wget -q "$url" -O "${DOWNLOADS}/valkey.tar.gz" 2>/dev/null; then
            local VALKEY_DIR
            VALKEY_DIR=$(tar -tzf "${DOWNLOADS}/valkey.tar.gz" 2>/dev/null | head -1 | cut -d/ -f1)
            tar -xzf "${DOWNLOADS}/valkey.tar.gz" -C "$DOWNLOADS"
            if [[ -f "${DOWNLOADS}/${VALKEY_DIR}/bin/valkey-server" ]]; then
              mv "${DOWNLOADS}/${VALKEY_DIR}/bin/valkey-server" /usr/local/bin/
              mv "${DOWNLOADS}/${VALKEY_DIR}/bin/valkey-cli" /usr/local/bin/
              VALKEY_INSTALLED=true
            elif [[ -f "${DOWNLOADS}/${VALKEY_DIR}/valkey-server" ]]; then
              mv "${DOWNLOADS}/${VALKEY_DIR}/valkey-server" /usr/local/bin/
              mv "${DOWNLOADS}/${VALKEY_DIR}/valkey-cli" /usr/local/bin/
              VALKEY_INSTALLED=true
            fi
            rm -rf "${DOWNLOADS}"/valkey* "${DOWNLOADS}/${VALKEY_DIR}" 2>/dev/null || true
            if [[ "$VALKEY_INSTALLED" == "true" ]]; then
              success "Valkey ${VALKEY_VER} binary installed"; break
            fi
          fi
        done
      fi
    fi

    # 3. Build from source — last resort
    if [[ "$VALKEY_INSTALLED" == "false" ]]; then
      warn "Building Valkey from source (this takes a few minutes)..."
      apt-get install -y -qq build-essential 2>/dev/null || \
        dnf install -y -q gcc make 2>/dev/null || \
        yum install -y -q gcc make 2>/dev/null || \
        pacman -Sy --noconfirm base-devel 2>/dev/null || true
      wget -q "https://github.com/valkey-io/valkey/archive/refs/tags/${VALKEY_VER}.tar.gz" \
        -O "${DOWNLOADS}/valkey-src.tar.gz"
      tar -xzf "${DOWNLOADS}/valkey-src.tar.gz" -C "$DOWNLOADS"
      make -C "${DOWNLOADS}/valkey-${VALKEY_VER}" -j"$(nproc)" install
      rm -rf "${DOWNLOADS}/valkey-src.tar.gz" "${DOWNLOADS}/valkey-${VALKEY_VER}"
      success "Valkey ${VALKEY_VER} built from source"
    fi
  else
    info "Valkey already installed"
  fi

  local VALKEY_MAX_MEM=$(( TOTAL_RAM_MB / 4 ))
  (( VALKEY_MAX_MEM > 1024 )) && VALKEY_MAX_MEM=1024

  id -u valkey &>/dev/null || useradd -r -s /bin/false valkey
  mkdir -p /var/lib/valkey /var/log/valkey /etc/valkey
  chown valkey:valkey /var/lib/valkey /var/log/valkey

  cat > /etc/valkey/valkey.conf << EOF
bind 127.0.0.1
port 6379
requirepass ${VALKEY_PASSWORD}
appendonly yes
appendfsync everysec
dir /var/lib/valkey
logfile /var/log/valkey/valkey.log
maxmemory ${VALKEY_MAX_MEM}mb
maxmemory-policy allkeys-lru
EOF

  if [[ "$VALKEY_PKG_MANAGED" == "true" ]]; then
    # Package manager already installed the service unit. valkey.service is an
    # alias to valkey-server.service on Debian/Ubuntu — enable the real unit.
    local VALKEY_SVC="valkey-server"
    systemctl is-enabled valkey-server &>/dev/null || VALKEY_SVC="valkey"
    systemctl daemon-reload
    systemctl enable "$VALKEY_SVC"
    systemctl restart "$VALKEY_SVC"
  else
    cat > /etc/systemd/system/valkey.service << 'UNIT'
[Unit]
Description=Valkey In-Memory Data Store
After=network.target

[Service]
User=valkey
Group=valkey
ExecStart=/usr/local/bin/valkey-server /etc/valkey/valkey.conf
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT

    systemctl daemon-reload
    systemctl enable valkey
    # Not `start`: one already running would keep the settings it started with.
    systemctl restart valkey
  fi
  success "Valkey running (maxmemory=${VALKEY_MAX_MEM}MB)"

  # ── SeaweedFS (opt-in; the default is the zero-dependency local driver) ──────
  if [[ "${STORAGE_DRIVER:-local}" == "s3" && "$S3_ENDPOINT" == "http://127.0.0.1:8333" ]]; then
  header "Installing SeaweedFS"

  local SWFS_VER="4.59"
  if [[ "$(weed version 2>/dev/null || true)" != *" ${SWFS_VER} "* ]]; then
    local SWFS_ARCH
    SWFS_ARCH=$(uname -m)
    local SWFS_FILE
    case "$SWFS_ARCH" in
      x86_64)  SWFS_FILE="linux_amd64.tar.gz" ;;
      aarch64) SWFS_FILE="linux_arm64.tar.gz" ;;
      *)
        error "Unsupported architecture for SeaweedFS: ${SWFS_ARCH}"
        exit 1
        ;;
    esac

    if ! wget -q "https://github.com/seaweedfs/seaweedfs/releases/download/${SWFS_VER}/${SWFS_FILE}" \
      -O "${DOWNLOADS}/seaweedfs.tar.gz"; then
      error "Failed to download SeaweedFS ${SWFS_VER}. Check your internet connection or try a different version."
      exit 1
    fi
    tar -xzf "${DOWNLOADS}/seaweedfs.tar.gz" -C /usr/local/bin weed
    chmod +x /usr/local/bin/weed
    rm "${DOWNLOADS}/seaweedfs.tar.gz"
    success "SeaweedFS installed"
  else
    info "SeaweedFS ${SWFS_VER} already installed"
  fi

  id -u seaweedfs &>/dev/null || useradd -r -s /bin/false seaweedfs
  mkdir -p /var/lib/seaweedfs /etc/seaweedfs
  chown -R seaweedfs:seaweedfs /var/lib/seaweedfs
  # The only key the S3 port accepts, and only for the engine's bucket. Without
  # this file SeaweedFS serves whoever reaches the port.
  (umask 077; cat > /etc/seaweedfs/s3-config.json << CONF
{"identities":[{"name":"zveltio-engine","credentials":[{"accessKey":"${S3_ACCESS_KEY}","secretKey":"${S3_SECRET_KEY}"}],"actions":["Read:zveltio","Write:zveltio","List:zveltio","Tagging:zveltio","Admin:zveltio"]}]}
CONF
  )
  chown -R seaweedfs:seaweedfs /etc/seaweedfs

  cat > /etc/systemd/system/seaweedfs.service << 'UNIT'
[Unit]
Description=SeaweedFS Object Storage
After=network.target

[Service]
User=seaweedfs
WorkingDirectory=/var/lib/seaweedfs
ExecStart=/usr/local/bin/weed server -s3 -filer \
  -dir=/var/lib/seaweedfs \
  -ip=127.0.0.1 \
  -ip.bind=127.0.0.1 \
  -s3.config=/etc/seaweedfs/s3-config.json \
  -s3.port=8333 \
  -filer.port=8888
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

  systemctl daemon-reload
  systemctl enable seaweedfs
  systemctl restart seaweedfs
  success "SeaweedFS running"
  elif [[ "${STORAGE_DRIVER:-local}" == "s3" ]]; then
    info "Object storage: ${S3_ENDPOINT} (from the existing .env)."
  else
    info "Object storage: local driver (files under ${ZVELTIO_DIR}/storage). SeaweedFS skipped — set STORAGE_DRIVER=s3 to enable it."
  fi

  # ── Bun ──────────────────────────────────────────────────────────────────────
  header "Installing Bun"

  # Install system-wide so the `zveltio` user (running the systemd service) can
  # exec it. Previously we installed into root's $HOME/.bun and symlinked, but
  # /root is mode 700 by default — the unprivileged service user cannot read
  # through it, so `bun install` calls from the engine fail at runtime with
  # "Executable not found in $PATH". Pinning `BUN_INSTALL` to a system path
  # avoids this entirely.
  if ! command -v bun &>/dev/null || ! [[ "$(readlink -f "$(command -v bun)")" =~ ^/usr/local/ ]]; then
    info "Installing Bun to /usr/local/share/bun (system-wide)…"
    # The version the release was built and tested with (package.json
    # `packageManager`), not whatever Bun published last.
    curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local/share/bun bash -s bun-v1.4.4

    if [[ ! -x /usr/local/share/bun/bin/bun ]]; then
      error "Bun install failed — /usr/local/share/bun/bin/bun missing."
      exit 1
    fi

    ln -sf /usr/local/share/bun/bin/bun /usr/local/bin/bun
    chmod 755 /usr/local/share/bun /usr/local/share/bun/bin
    chmod 755 /usr/local/share/bun/bin/bun

    if ! sudo -u nobody /usr/local/bin/bun --version &>/dev/null; then
      error "Bun is installed but unreadable by unprivileged users. Check permissions on /usr/local/share/bun."
      exit 1
    fi

    success "Bun installed: $(bun --version)"
  else
    info "Bun already installed at system path: $(bun --version)"
  fi

  # ── Zveltio binary ───────────────────────────────────────────────────────────
  header "Installing Zveltio ${ZVELTIO_VERSION}"

  mkdir -p "${ZVELTIO_DIR}"

  local RESOLVED_VERSION="$ZVELTIO_VERSION"
  if [[ "$RESOLVED_VERSION" == "latest" ]]; then
    # /releases/latest only returns stable releases — use /releases to catch
    # pre-release versions (alpha/beta/rc) when no stable exists yet.
    # Filter to only v<semver> tags — changeset package tags (@scope/pkg@x.y.z)
    # would otherwise appear first and produce broken download URLs.
    RESOLVED_VERSION=$(curl -fsSL \
      "https://api.github.com/repos/zveltio-devs/zveltio/releases" \
      | grep '"tag_name"' \
      | grep -o '"v[0-9][^"]*"' \
      | head -1 \
      | tr -d '"' || echo "")
  fi

  if [[ -z "$RESOLVED_VERSION" ]]; then
    error "Could not determine Zveltio version. Check your internet connection."
    exit 1
  fi

  # Release tags carry a `v`; scripts/install.sh (get.zveltio.com) passes the
  # bare version. Used as-is, every download below was a 404 and the native
  # install stopped at "No pre-built binary found".
  RESOLVED_VERSION="v${RESOLVED_VERSION#v}"

  info "Installing version: ${RESOLVED_VERSION}"
  # ZVELTIO_RELEASE_BASE points at a mirror of the release assets (the CI
  # native-install lane serves the PR's own build this way). Checksums come from
  # the same place, so it is only as trustworthy as that mirror.
  local RELEASE_BASE="${ZVELTIO_RELEASE_BASE:-https://github.com/zveltio-devs/zveltio/releases/download/${RESOLVED_VERSION}}"

  local BINARY_INSTALLED=false
  local ARCH_SLUG
  ARCH_SLUG=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')

  # Check AVX2 support via cpuinfo — more reliable than testing the binary,
  # which can fail for unrelated reasons (permissions, missing libs, etc.)
  local USE_BASELINE=false
  if [[ "$ARCH_SLUG" == "x64" ]] && ! grep -q 'avx2' /proc/cpuinfo 2>/dev/null; then
    USE_BASELINE=true
    warn "CPU does not support AVX2 — will use baseline binary"
  fi

  local BINARY_NAME="zveltio-linux-${ARCH_SLUG}"
  [[ "$USE_BASELINE" == "true" ]] && BINARY_NAME="zveltio-linux-${ARCH_SLUG}-baseline"

  local BINARY_URL="${RELEASE_BASE}/${BINARY_NAME}"
  local CHECKSUMS_URL="${RELEASE_BASE}/checksums.sha256"
  info "Downloading binary from ${BINARY_URL}"
  if curl -fsSL --head "$BINARY_URL" &>/dev/null; then
    wget -q "$BINARY_URL" -O "${ZVELTIO_DIR}/zveltio.download"

    # Verify BEFORE making it executable, and fail closed.
    #
    # This script runs as root and the binary it fetches becomes the engine, so
    # an unverified download is a root-level supply-chain hole — anything able to
    # answer for the release host (a proxy, a poisoned mirror, a hijacked CDN
    # edge) chooses what runs. Every release publishes checksums.sha256; the
    # binary used to be chmod +x'd without ever consulting it.
    #
    # A missing or unreadable checksums file ABORTS. Treating it as "skip
    # verification" would hand the decision to whoever can make that one request
    # fail, which is exactly the party we are defending against.
    if ! wget -q "$CHECKSUMS_URL" -O "${ZVELTIO_DIR}/checksums.sha256"; then
      rm -f "${ZVELTIO_DIR}/zveltio.download"
      error "Could not download checksums.sha256 for ${RESOLVED_VERSION}."
      error "Refusing to install an unverified binary."
      exit 1
    fi
    local EXPECTED ACTUAL
    EXPECTED=$(grep -F "  ${BINARY_NAME}" "${ZVELTIO_DIR}/checksums.sha256" | head -1 | cut -d' ' -f1)
    if [[ -z "$EXPECTED" ]]; then
      rm -f "${ZVELTIO_DIR}/zveltio.download" "${ZVELTIO_DIR}/checksums.sha256"
      error "checksums.sha256 has no entry for ${BINARY_NAME}."
      error "Refusing to install an unverified binary."
      exit 1
    fi
    ACTUAL=$(sha256sum "${ZVELTIO_DIR}/zveltio.download" | cut -d' ' -f1)
    if [[ "$ACTUAL" != "$EXPECTED" ]]; then
      rm -f "${ZVELTIO_DIR}/zveltio.download" "${ZVELTIO_DIR}/checksums.sha256"
      error "Checksum mismatch for ${BINARY_NAME}!"
      error "  expected: ${EXPECTED}"
      error "  got:      ${ACTUAL}"
      exit 1
    fi

    # ── Database role + database ─────────────────────────────────────────────
    # The engine runs as a NOSUPERUSER NOBYPASSRLS owner, so the few steps that
    # need a superuser happen once, here, through the same script every other
    # install uses: the shared roles (zveltio_rls, zveltio_audit_purge, …) and their
    # grants, CREATEROLE, SET on the zveltio.* parameters, the database, its
    # TEMPORARY and public-schema grants, the extensions. A bare CREATE USER
    # left all of that out, and migration 062 failed with `permission denied to
    # set parameter "zveltio.current_tenant"` (beta.138). Verified against the
    # same checksums file as the binary, and fail closed the same way.
    local BOOTSTRAP_URL="${RELEASE_BASE}/bootstrap-db-role.sh"
    # Private directory: a fixed /tmp name would let any local user plant a
    # symlink that root then writes through.
    local BOOTSTRAP_DIR BOOTSTRAP
    BOOTSTRAP_DIR=$(mktemp -d)
    BOOTSTRAP="${BOOTSTRAP_DIR}/bootstrap-db-role.sh"
    if ! wget -q "$BOOTSTRAP_URL" -O "$BOOTSTRAP"; then
      rm -rf "$BOOTSTRAP_DIR"
      error "Could not download bootstrap-db-role.sh for ${RESOLVED_VERSION}."
      exit 1
    fi
    EXPECTED=$(grep -F "  bootstrap-db-role.sh" "${ZVELTIO_DIR}/checksums.sha256" | head -1 | cut -d' ' -f1)
    ACTUAL=$(sha256sum "$BOOTSTRAP" | cut -d' ' -f1)
    if [[ -z "$EXPECTED" || "$ACTUAL" != "$EXPECTED" ]]; then
      rm -rf "$BOOTSTRAP_DIR"
      error "bootstrap-db-role.sh does not match checksums.sha256 — refusing to run it."
      exit 1
    fi
    # Peer auth as the postgres OS user. The verified file goes in on stdin,
    # so nothing re-reads it by name; the password travels in the environment
    # (su -m keeps it), not on a command line.
    ZVELTIO_DB_PASSWORD="$POSTGRES_PASSWORD" \
    ZVELTIO_BACKUP_ROLE="$BACKUP_DB_USER" ZVELTIO_BACKUP_PASSWORD="$BACKUP_DB_PASSWORD" \
      su -m postgres -s /bin/bash \
      -c "cd /tmp && bash -s -- '${ZVELTIO_USER}' '${ZVELTIO_USER}'" < "$BOOTSTRAP"
    rm -rf "$BOOTSTRAP_DIR"
    success "Database ${ZVELTIO_USER} and role ${ZVELTIO_USER} bootstrapped (non-superuser)"

    mv "${ZVELTIO_DIR}/zveltio.download" "${ZVELTIO_DIR}/zveltio"
    chmod +x "${ZVELTIO_DIR}/zveltio"
    BINARY_INSTALLED=true
    success "Downloaded binary ${RESOLVED_VERSION} (${BINARY_NAME}), checksum verified"
  fi

  if [[ "$BINARY_INSTALLED" == "false" ]]; then
    error "No pre-built binary found for ${RESOLVED_VERSION} (${BINARY_NAME})."
    error "This is an alpha release — compiled binaries may not yet be available."
    error "Check releases at: https://github.com/zveltio-devs/zveltio/releases"
    exit 1
  fi

  # The front-end bundles are checked against the same checksums file as the
  # binary, and fail closed the same way: a bundle with no line is refused.
  verify_bundle() {
    local file="$1" asset="$2" expected
    expected=$(grep -F "  ${asset}" "${ZVELTIO_DIR}/checksums.sha256" | head -1 | cut -d' ' -f1)
    if [[ -z "$expected" || "$(sha256sum "$file" | cut -d' ' -f1)" != "$expected" ]]; then
      rm -f "$file" "${ZVELTIO_DIR}/checksums.sha256"
      error "${asset} does not match checksums.sha256 — refusing to install it."
      exit 1
    fi
  }

  # ── Studio UI (compiled) ─────────────────────────────────────────────────────
  local STUDIO_URL="${RELEASE_BASE}/studio.tar.gz"
  mkdir -p "${ZVELTIO_DIR}/studio-dist"
  if curl -fsSL --head "$STUDIO_URL" &>/dev/null; then
    info "Downloading Studio UI..."
    wget -q "$STUDIO_URL" -O "${DOWNLOADS}/zveltio-studio.tar.gz"
    verify_bundle "${DOWNLOADS}/zveltio-studio.tar.gz" studio.tar.gz
    tar -xzf "${DOWNLOADS}/zveltio-studio.tar.gz" -C "${ZVELTIO_DIR}/studio-dist"
    rm "${DOWNLOADS}/zveltio-studio.tar.gz"
    success "Studio UI extracted to ${ZVELTIO_DIR}/studio-dist"
  else
    warn "Studio UI not available for ${RESOLVED_VERSION} — /admin will show setup instructions."
  fi

  # ── Public web host (compiled) ───────────────────────────────────────────────
  # The client host serves the public site + authenticated non-admin portals at
  # `/` (ADR 0001). Without it the engine falls back to redirecting `/` → /admin.
  local CLIENT_URL="${RELEASE_BASE}/client.tar.gz"
  mkdir -p "${ZVELTIO_DIR}/client-dist"
  if curl -fsSL --head "$CLIENT_URL" &>/dev/null; then
    info "Downloading public web host..."
    wget -q "$CLIENT_URL" -O "${DOWNLOADS}/zveltio-client.tar.gz"
    verify_bundle "${DOWNLOADS}/zveltio-client.tar.gz" client.tar.gz
    tar -xzf "${DOWNLOADS}/zveltio-client.tar.gz" -C "${ZVELTIO_DIR}/client-dist"
    rm "${DOWNLOADS}/zveltio-client.tar.gz"
    success "Public web host extracted to ${ZVELTIO_DIR}/client-dist"
  else
    warn "Public web host not available for ${RESOLVED_VERSION} — / will redirect to /admin."
  fi

  # ── Studio source (for extension rebuild-at-install) ─────────────────────────
  #
  # Tarball layout (alpha.84+):
  #   studio/    — Studio SvelteKit source, package.json depends on
  #                "@zveltio/sdk": "file:../sdk" so bun install resolves
  #                offline without a workspace root.
  #   sdk/       — Pre-built SDK (dist/ + package.json + README).
  #
  # We extract into a wrapper directory so the `file:../sdk` reference
  # resolves to a sibling of `studio/`. The wrapper dir is at
  # ${ZVELTIO_DIR}/studio-bundle/, and `bun install` runs inside
  # ${ZVELTIO_DIR}/studio-bundle/studio/.
  local STUDIO_SRC_URL="${RELEASE_BASE}/studio-source.tar.gz"
  if curl -fsSL --head "$STUDIO_SRC_URL" &>/dev/null; then
    info "Downloading Studio source for extension integration..."
    rm -rf "${ZVELTIO_DIR}/studio-bundle"
    mkdir -p "${ZVELTIO_DIR}/studio-bundle"
    wget -q "$STUDIO_SRC_URL" -O "${DOWNLOADS}/zveltio-studio-src.tar.gz"
    verify_bundle "${DOWNLOADS}/zveltio-studio-src.tar.gz" studio-source.tar.gz
    tar -xzf "${DOWNLOADS}/zveltio-studio-src.tar.gz" -C "${ZVELTIO_DIR}/studio-bundle"
    rm "${DOWNLOADS}/zveltio-studio-src.tar.gz"

    # Back-compat symlink for any extension scripts that hard-code
    # ${ZVELTIO_DIR}/studio-src as the studio root.
    ln -snf "${ZVELTIO_DIR}/studio-bundle/studio" "${ZVELTIO_DIR}/studio-src"

    # Studio dependencies (Vite/Bun toolchain) are ONLY needed for in-process
    # extension rebuild, which is opt-in (STUDIO_REBUILD_ON_ENABLE=true). Every
    # bundled extension page already ships in the pre-built studio-dist, so a
    # default install serves all extension UIs with zero build toolchain. We
    # therefore skip the heavy `bun install` unless rebuild is opted in — and
    # even then studio-builder self-heals a missing node_modules on first build.
    # This keeps studio-source strictly off the critical install path.
    if [ -d "${ZVELTIO_DIR}/studio-bundle/studio" ]; then
      if [ "${STUDIO_REBUILD_ON_ENABLE:-false}" = "true" ]; then
        info "STUDIO_REBUILD_ON_ENABLE=true — installing Studio build deps..."
        (cd "${ZVELTIO_DIR}/studio-bundle/studio" && \
          (/usr/local/bin/bun install --frozen-lockfile 2>/dev/null || \
           bun install --frozen-lockfile 2>/dev/null || \
           /usr/local/bin/bun install 2>/dev/null || bun install)) || \
          warn "Studio dep install failed — first opt-in rebuild will retry via self-heal."
      fi
      success "Studio source staged at ${ZVELTIO_DIR}/studio-bundle/studio (rebuild is opt-in)."
    else
      warn "Studio source tarball had unexpected layout — opt-in extension rebuild unavailable."
    fi
  else
    info "Studio source not in this release — extension UIs served from the pre-built dist."
  fi
  rm -f "${ZVELTIO_DIR}/checksums.sha256"

  # ── .env ─────────────────────────────────────────────────────────────────────
  header "Writing configuration"

  # umask in a subshell: the file holds every secret and is never readable by
  # others, not even between its creation and a chmod.
  (
  umask 077
  cat > "${ZVELTIO_DIR}/.env" << EOF
PORT=${ZVELTIO_PORT}
HOST=${ENGINE_HOST}
NODE_ENV=production

# Front end (ADR 0070): caddy = Caddy terminates TLS for the public URL below;
# none = the operator's own proxy or tunnel does. Switching later: set
# BETTER_AUTH_URL and CORS_ORIGINS to the public https URL, TRUSTED_PROXY=true
# behind a proxy, HOST=127.0.0.1 when only the proxy should reach the engine.
ZVELTIO_TLS=${ZVELTIO_TLS}
ZVELTIO_DOMAIN=${ZVELTIO_DOMAIN}
TRUSTED_PROXY=${TRUSTED_PROXY_VALUE}

DATABASE_URL=postgresql://${ZVELTIO_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5432/${ZVELTIO_USER}
NATIVE_DATABASE_URL=postgresql://${ZVELTIO_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5432/${ZVELTIO_USER}
# The read-only role backups connect as (docs/platform/disaster-recovery.md §3.1).
BACKUP_DB_USER=${BACKUP_DB_USER}
BACKUP_DB_PASSWORD=${BACKUP_DB_PASSWORD}

BETTER_AUTH_SECRET=${BETTER_AUTH_SECRET}
BETTER_AUTH_URL=${PUBLIC_URL}
CORS_ORIGINS=${PUBLIC_URL}

VALKEY_URL=redis://:${VALKEY_PASSWORD}@127.0.0.1:6379

# Object storage. Default: local filesystem under the install dir (zero external
# deps). STORAGE_DRIVER=local wins over the S3_* block below, which is only
# consulted when STORAGE_DRIVER=s3 (SeaweedFS/AWS/R2/…).
STORAGE_DRIVER=${STORAGE_DRIVER:-local}
STORAGE_LOCAL_DIR=${ZVELTIO_DIR}/storage

S3_ENDPOINT=${S3_ENDPOINT}
S3_REGION=${S3_REGION}
S3_ACCESS_KEY=${S3_ACCESS_KEY}
S3_SECRET_KEY=${S3_SECRET_KEY}
S3_BUCKET=${S3_BUCKET}
S3_PUBLIC_URL=${S3_PUBLIC_URL}

FIELD_ENCRYPTION_KEY=${FIELD_ENCRYPTION_KEY}
MAIL_ENCRYPTION_KEY=${MAIL_ENCRYPTION_KEY}

# Bearer token Prometheus (or any scraper) sends to /metrics.
METRICS_TOKEN=${METRICS_TOKEN}

# Extensions directory — place extension packages here, then enable from Studio
EXTENSIONS_DIR=${ZVELTIO_DIR}/extensions
ZVELTIO_EXTENSIONS=

# Studio dist — the pre-built UI served at /admin (contains all bundled
# extension pages). This is the source of truth for first-party extension UIs.
STUDIO_DIST_PATH=${ZVELTIO_DIR}/studio-dist
# Client dist — the pre-built public web host served at / (public pages +
# authenticated non-admin portals). Absent → / redirects to /admin (ADR 0001).
CLIENT_DIST_PATH=${ZVELTIO_DIR}/client-dist
# Studio source dir — only used for OPT-IN in-process extension rebuild.
STUDIO_SRC_DIR=${ZVELTIO_DIR}/studio-src
# In-process Studio rebuild on enable/disable. OFF by default: bundled extension
# pages already ship in studio-dist, so enabling works with zero build toolchain.
# Set to true only if you ship genuinely custom (non-bundled) Studio pages.
STUDIO_REBUILD_ON_ENABLE=false
EOF
  )

  # Re-run as an update: keep every key of the old .env that the lines above do
  # not write. A rotation list dropped here leaves what its newer key wrote
  # unreadable (docs/platform/security.md).
  if [[ -n "${_OLD_ENV}" ]]; then
    while IFS= read -r _line; do
      [[ "$_line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] || continue
      _k="${BASH_REMATCH[1]}"
      grep -q "^${_k}=" "${ZVELTIO_DIR}/.env" || printf '%s\n' "$_line" >> "${ZVELTIO_DIR}/.env"
      # A secret kept in a file stays there: the engine refuses NAME beside NAME_FILE.
      [[ "$_k" == *_FILE && "$_line" != *= ]] && sed -i "/^${_k%_FILE}=/d" "${ZVELTIO_DIR}/.env"
    done <<< "${_OLD_ENV}"
  fi

  # ── Copy helper scripts ───────────────────────────────────────────────────────
  local SCRIPTS_BASE="https://raw.githubusercontent.com/zveltio-devs/zveltio/master/install"
  for script in update.sh uninstall.sh offsite-backup.sh; do
    curl -fsSL "${SCRIPTS_BASE}/${script}" -o "${ZVELTIO_DIR}/${script}" 2>/dev/null || \
      cp "$(dirname "$0")/${script}" "${ZVELTIO_DIR}/${script}" 2>/dev/null || true
    chmod +x "${ZVELTIO_DIR}/${script}" 2>/dev/null || true
  done

  # ── Install the system-wide CLI wrapper at /usr/local/bin/zveltio ─────────────
  # This lets the user run "zveltio migrate", "zveltio status", etc. from any
  # directory — the wrapper sources $ZVELTIO_DIR/.env and execs the real binary.
  info "Installing CLI wrapper at /usr/local/bin/zveltio"
  curl -fsSL "${SCRIPTS_BASE}/zveltio-wrapper.sh" -o /usr/local/bin/zveltio 2>/dev/null || \
    cp "$(dirname "$0")/zveltio-wrapper.sh" /usr/local/bin/zveltio 2>/dev/null || \
    cat > /usr/local/bin/zveltio << 'WRAPPER_EOF'
#!/usr/bin/env bash
set -euo pipefail
ZVELTIO_DIR="${ZVELTIO_DIR:-/opt/zveltio}"
if [[ ! -x "$ZVELTIO_DIR/zveltio" ]]; then
  echo "zveltio: binary not found at $ZVELTIO_DIR/zveltio" >&2
  exit 127
fi
if [[ -f "$ZVELTIO_DIR/.env" ]]; then
  set -a
  while IFS='=' read -r key val; do
    [[ -z "$key" || "$key" == \#* ]] && continue
    # Root runs this: never export a loader- or shell-affecting name (see install/zveltio-wrapper.sh).
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    case "$key" in LD_*|GLIBC_TUNABLES|GCONV_PATH|PATH|IFS|ENV|BASH_ENV|BASH_FUNC_*|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|NODE_OPTIONS|BUN_OPTIONS|HOME|XDG_CONFIG_HOME) continue ;; esac
    val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
    export "$key=$val"
  done < <(grep -vE '^\s*(#|$)' "$ZVELTIO_DIR/.env")
  set +a
fi
exec "$ZVELTIO_DIR/zveltio" "$@"
WRAPPER_EOF
  chmod 755 /usr/local/bin/zveltio
  success "Wrapper installed — try 'zveltio help' from any directory."

  # ── systemd service ───────────────────────────────────────────────────────────
  id -u "${ZVELTIO_USER}" &>/dev/null || \
    useradd -r -s /bin/false -d "${ZVELTIO_DIR}" "${ZVELTIO_USER}"
  # Ownership. The engine's uid writes its storage and its extensions, nothing
  # else here: root later runs the binary (`sudo zveltio …`, update.sh, the edge
  # runner unit), update.sh and kms-fetch.sh, and root's wrapper exports .env, so
  # a file of these the engine could rewrite was a way from its uid to root.
  # .env is root:zveltio 0640: the engine reads it and cannot change it.
  # update.sh applies the same ownership.
  mkdir -p "${ZVELTIO_DIR}/storage" "${ZVELTIO_DIR}/extensions"
  chown root:root "${ZVELTIO_DIR}"
  chmod 0755 "${ZVELTIO_DIR}"
  find "${ZVELTIO_DIR}" -mindepth 1 -maxdepth 1 ! -name storage ! -name extensions \
    -exec chown -hR root:root {} + -exec chmod -R go-w {} +
  chown "root:${ZVELTIO_USER}" "${ZVELTIO_DIR}/.env"
  chmod 0640 "${ZVELTIO_DIR}/.env"
  # Keys an older kms-fetch.sh left beside .env; it now writes /run/zveltio.
  rm -f "${ZVELTIO_DIR}/.env.kms"
  chown -R "${ZVELTIO_USER}:${ZVELTIO_USER}" "${ZVELTIO_DIR}/storage" "${ZVELTIO_DIR}/extensions"
  # Uploads are tenant data: no other local user — the extension runner's
  # included — reads them.
  chmod 700 "${ZVELTIO_DIR}/storage"
  # The engine resolves extension imports (kysely, hono) through
  # <cwd>/node_modules, a link into extensions/. ProtectSystem=strict leaves
  # this directory read-only to the engine, so root makes the link here; the
  # engine's own attempt failed with EROFS at every start.
  [[ -L "${ZVELTIO_DIR}/node_modules" || ! -e "${ZVELTIO_DIR}/node_modules" ]] && \
    ln -sfn "${ZVELTIO_DIR}/extensions/node_modules" "${ZVELTIO_DIR}/node_modules"
  # Bun's and npm's caches (extension dependencies): the account's home is the
  # install dir, which it no longer writes. The unit's CacheDirectory= is this.
  mkdir -p /var/cache/zveltio
  chown "${ZVELTIO_USER}:${ZVELTIO_USER}" /var/cache/zveltio
  chmod 0700 /var/cache/zveltio

  local EXEC_START
  if [[ -f "${ZVELTIO_DIR}/zveltio" ]]; then
    EXEC_START="${ZVELTIO_DIR}/zveltio start"
  else
    EXEC_START="/usr/local/bin/bun ${ZVELTIO_DIR}/index.js"
  fi

  # ── External KMS hook (opt-in) ──────────────────────────────────────────────
  # If the operator sets ZVELTIO_KEY_COMMAND in .env (e.g. a vault/aws-kms/sops
  # CLI that prints KEY=VALUE lines), this ExecStartPre fetches the secrets into
  # /run/zveltio/env.kms right before every start — so FIELD_ENCRYPTION_KEY & friends can
  # live in a KMS instead of on disk. Unset ⇒ complete no-op. Configured-but-
  # failing ⇒ the service refuses to start (never boot with missing keys).
  cat > "${ZVELTIO_DIR}/kms-fetch.sh" << 'KMSEOF'
#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
# The unit's RuntimeDirectory (0700, the engine's): not the install dir, which
# the engine cannot write.
KMS="${RUNTIME_DIRECTORY:-/run/zveltio}/env.kms"
# Read only the ZVELTIO_KEY_COMMAND line — we must not re-export the whole .env.
CMD="$( (grep -E '^ZVELTIO_KEY_COMMAND=' "${DIR}/.env" 2>/dev/null || true) | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')"
if [[ -z "${CMD}" ]]; then
  rm -f "${KMS}"
  exit 0
fi
OUT="$(bash -c "${CMD}")" || { echo "[kms-fetch] ZVELTIO_KEY_COMMAND failed — refusing to start without keys" >&2; exit 1; }
# Accept only KEY=VALUE lines; anything else means the command's output format
# is wrong and booting with partial keys would be worse than not booting.
if ! grep -qE '^[A-Z_][A-Z0-9_]*=' <<< "${OUT}"; then
  echo "[kms-fetch] ZVELTIO_KEY_COMMAND produced no KEY=VALUE lines — refusing to start" >&2
  exit 1
fi
umask 077
grep -E '^[A-Z_][A-Z0-9_]*=' <<< "${OUT}" > "${KMS}"
KMSEOF
  chown root:root "${ZVELTIO_DIR}/kms-fetch.sh"
  chmod 0755 "${ZVELTIO_DIR}/kms-fetch.sh"

  # ── Extension runners (RFC extension-runner, steps 3 and 3b) ─────────────────
  # One zveltio-ext-runner@ instance per extension, each under its own dynamic
  # uid: it cannot read the engine's .env, storage or process state, nor another
  # extension's runner. The engine keeps NoNewPrivileges and starts instances
  # over D-Bus, allowed by a polkit rule scoped to those units. Runners have no
  # network (IPAddressDeny=any): extension routes and actions have no egress, and
  # a job's egress goes through the engine, per consented authority (ADR 0022).
  # `setup` writes the template unit, the polkit rule and the engine drop-in that
  # selects ZVELTIO_EXT_TRANSPORT=runner (update.sh runs the same command).
  if [[ -f "${ZVELTIO_DIR}/zveltio" ]]; then
    command -v pkaction &>/dev/null || apt-get install -y -qq polkitd 2>/dev/null \
      || apt-get install -y -qq policykit-1
    "${ZVELTIO_DIR}/zveltio" ext-runner setup --engine-user "${ZVELTIO_USER}" --dir "${ZVELTIO_DIR}"
  else
    warn "No compiled binary — no extension runner: worker-isolated (third-party) extensions will not load."
  fi

  cat > /etc/systemd/system/zveltio.service << EOF
[Unit]
Description=Zveltio Business OS Engine
After=network.target postgresql.service valkey.service seaweedfs.service
Wants=postgresql.service valkey.service seaweedfs.service

[Service]
User=${ZVELTIO_USER}
WorkingDirectory=${ZVELTIO_DIR}
ExecStartPre=${ZVELTIO_DIR}/kms-fetch.sh
EnvironmentFile=${ZVELTIO_DIR}/.env
RuntimeDirectory=zveltio
RuntimeDirectoryMode=0700
EnvironmentFile=-/run/zveltio/env.kms
CacheDirectory=zveltio
CacheDirectoryMode=0700
Environment=XDG_CACHE_HOME=/var/cache/zveltio
Environment=npm_config_cache=/var/cache/zveltio/npm
ExecStart=${EXEC_START}
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=zveltio

# Security hardening
NoNewPrivileges=yes
ProtectSystem=strict
# Only what the engine writes: everything else here is root's (see above).
ReadWritePaths=${ZVELTIO_DIR}/storage ${ZVELTIO_DIR}/extensions
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable zveltio

  # ── Run migrations + create god user ─────────────────────────────────────────
  header "Running database migrations"
  if [[ -f "${ZVELTIO_DIR}/zveltio" ]]; then
    sudo -u "${ZVELTIO_USER}" bash -c "cd ${ZVELTIO_DIR} && env \$(grep -v '^\s*#' .env | grep -v '^\s*$' | xargs) ./zveltio migrate"
  else
    sudo -u "${ZVELTIO_USER}" bash -c "cd ${ZVELTIO_DIR} && env \$(grep -v '^\s*#' .env | grep -v '^\s*$' | xargs) bun index.js migrate"
  fi
  success "Migrations complete"

  # ── Extensions directory ──────────────────────────────────────────────────────
  # Create an empty extensions directory with a package.json so that when
  # extensions are installed from the marketplace their npm deps resolve correctly.
  # The engine stays slim: official + third-party extensions are delivered from the
  # registry on demand — only what the user installs lands on disk. (Air-gapped
  # installs can drop extension folders here manually; the engine prefers local
  # files when present.)
  header "Setting up extensions directory"
  mkdir -p "${ZVELTIO_DIR}/extensions"
  if [[ ! -f "${ZVELTIO_DIR}/extensions/package.json" ]]; then
    cat > "${ZVELTIO_DIR}/extensions/package.json" << 'EOF'
{
  "name": "zveltio-extensions",
  "private": true,
  "type": "module",
  "dependencies": {
    "@hono/zod-validator": "^0.4.0",
    "hono": "^4.4.0",
    "kysely": "^0.27.6",
    "zod": "^3.22.0"
  }
}
EOF
  fi
  # chown before bun install so the zveltio user can create node_modules/
  chown -R "${ZVELTIO_USER}:${ZVELTIO_USER}" "${ZVELTIO_DIR}/extensions"
  # Search only for others: the runners reach no extension's files (the engine
  # closes each entry before every spawn, F15).
  chmod 711 "${ZVELTIO_DIR}/extensions"

  if command -v bun &>/dev/null; then
    info "Installing extension npm dependencies..."
    if ! sudo -u "${ZVELTIO_USER}" env XDG_CACHE_HOME=/var/cache/zveltio bash -c "cd '${ZVELTIO_DIR}/extensions' && bun install"; then
      error "bun install failed for ${ZVELTIO_DIR}/extensions/. The zveltio service user cannot reach Bun — check that /usr/local/bin/bun resolves to a path readable by unprivileged users."
      exit 1
    fi
    success "Extension dependencies ready"
  else
    error "Bun was not installed correctly. Engine extensions will fail to load."
    exit 1
  fi

  header "Creating admin account"
  # A rerun on an instance that already has its administrator keeps it:
  # create-god refuses a second one, and that refusal stopped the installer
  # before Caddy. A first install that died earlier has none and asks.
  local EXISTING_GOD
  EXISTING_GOD=$(su postgres -s /bin/bash -c "cd /tmp && psql -d '${ZVELTIO_USER}' -tAc \"SELECT email FROM \\\"user\\\" WHERE role = 'god' LIMIT 1\"" 2>/dev/null || true)
  if [[ -n "$EXISTING_GOD" ]]; then
    info "Administrator already set (${EXISTING_GOD}); kept."
    GOD_EMAIL="$EXISTING_GOD"
  else
  # GOD_EMAIL + GOD_PASSWORD in the environment skip the prompts (unattended
  # installs, the CI native-install lane).
  local GOD_ASK=false
  if [[ -z "${GOD_EMAIL:-}" || -z "${GOD_PASSWORD:-}" ]]; then
    GOD_ASK=true
    echo -n "  Email: "
    read -r GOD_EMAIL </dev/tty
  fi
  local CREATE_GOD="./zveltio"
  [[ -f "${ZVELTIO_DIR}/zveltio" ]] || CREATE_GOD="bun index.js"
  while true; do
    if [[ "$GOD_ASK" == "true" ]]; then
      echo "  The password has at least 12 characters."
      echo -n "  Password: "
      read -rs GOD_PASSWORD </dev/tty
      echo ""
      echo -n "  Confirm password: "
      read -rs GOD_PASSWORD_CONFIRM </dev/tty
      echo ""
      if [[ "$GOD_PASSWORD" != "$GOD_PASSWORD_CONFIRM" ]]; then
        warn "Passwords do not match. Please try again."
        continue
      fi
    fi
    # Pass credentials via environment variables to avoid shell injection
    if sudo -u "${ZVELTIO_USER}" \
      GOD_EMAIL="$GOD_EMAIL" GOD_PASSWORD="$GOD_PASSWORD" CREATE_GOD="$CREATE_GOD" \
      bash -c 'cd '"${ZVELTIO_DIR}"' && env $(grep -v '^\s*#' .env | grep -v '^\s*$' | xargs) $CREATE_GOD create-god --email "$GOD_EMAIL" --password "$GOD_PASSWORD"'; then
      break
    fi
    # create-god said why: a common password, say. Nobody to ask: stop.
    [[ "$GOD_ASK" == "true" ]] || exit 1
    echo -n "  Email [${GOD_EMAIL}]: "
    read -r GOD_EMAIL_AGAIN </dev/tty
    [[ -z "$GOD_EMAIL_AGAIN" ]] || GOD_EMAIL="$GOD_EMAIL_AGAIN"
  done
  fi

  systemctl start zveltio
  # update.sh compares this with its target, and writes it after an update.
  echo "$RESOLVED_VERSION" > "${ZVELTIO_DIR}/.version"

  if [[ "$ZVELTIO_TLS" == "caddy" ]]; then install_caddy; fi

  # ── Firewall ──────────────────────────────────────────────────────────────────
  if command -v ufw &>/dev/null && ufw status | grep -q "Status: active"; then
    if [[ "$ZVELTIO_TLS" == "caddy" ]]; then
      ufw allow 80/tcp comment "Zveltio (Caddy)" &>/dev/null || true
      ufw allow 443/tcp comment "Zveltio (Caddy)" &>/dev/null || true
      success "Firewall rules added for ports 80 and 443"
    else
      ufw allow "${ZVELTIO_PORT}/tcp" comment "Zveltio" &>/dev/null || true
      success "Firewall rule added for port ${ZVELTIO_PORT}"
    fi
  fi

  # ── Summary ───────────────────────────────────────────────────────────────────
  local BASE_URL="$PUBLIC_URL"
  [[ "$ZVELTIO_TLS" == "none" ]] && BASE_URL="http://${SERVER_IP}:${ZVELTIO_PORT}"

  header "Installation complete! (native mode)"
  echo ""
  echo -e "${BOLD}Admin email:${RESET}     ${GOD_EMAIL}"
  echo -e "${BOLD}Zveltio Studio:${RESET}  ${BASE_URL}/admin"
  echo -e "${BOLD}API:${RESET}             ${BASE_URL}/api"
  echo ""
  if [[ "$ZVELTIO_TLS" == "caddy" ]] && grep -q 'tls internal' /etc/caddy/Caddyfile 2>/dev/null; then
    echo -e "${YELLOW}Internal certificate:${RESET} Caddy signs it with its own CA. The browser warns"
    echo "  until that CA is trusted on the device; its root is"
    echo "  /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt"
    [[ -z "$ZVELTIO_DOMAIN" ]] && echo "  On a bare IP passkeys do not work (WebAuthn refuses addresses); an authenticator app does."
    echo "  Moving to a public domain later: ZVELTIO_DOMAIN=app.example.com bash install.sh"
    echo ""
  elif [[ "$ZVELTIO_TLS" == "none" ]]; then
    echo -e "${YELLOW}Sign-in needs HTTPS.${RESET} The engine runs in production, so its session"
    echo "  cookie is Secure, and a browser drops it on plain http except on localhost."
    echo "  Put your TLS proxy in front (set BETTER_AUTH_URL, CORS_ORIGINS, TRUSTED_PROXY"
    echo "  in .env), or open Studio through an SSH tunnel:"
    echo "    ssh -L ${ZVELTIO_PORT}:127.0.0.1:${ZVELTIO_PORT} <this server>   then http://localhost:${ZVELTIO_PORT}/admin"
    echo ""
  fi
  echo -e "  All credentials are stored in: ${BOLD}${ZVELTIO_DIR}/.env${RESET}"
  echo -e "  ${YELLOW}Review with: cat ${ZVELTIO_DIR}/.env${RESET}"
  echo ""
  echo -e "${BOLD}Useful commands:${RESET}"
  echo -e "  View logs:    journalctl -u zveltio -f"
  echo -e "  Restart:      systemctl restart zveltio"
  echo -e "  Update:       bash ${ZVELTIO_DIR}/update.sh"
  echo -e "  Status:       systemctl status zveltio"
  echo -e "  Daily copy off this server, encrypted (not set up yet):"
  echo -e "                bash ${ZVELTIO_DIR}/offsite-backup.sh setup"
  echo ""
}

# ── Caddy: TLS in front of the engine (ADR 0070) ────────────────────────────
# Caddy owns its own config and the engine knows nothing of it, so an operator
# can drop it for their own proxy at any time. The Caddyfile is written only
# when there is none, when it is the package's welcome page, or when it is the
# one this script wrote (its first line); any other Caddyfile is the operator's
# and is left alone. update.sh never touches Caddy.
install_caddy() {
  header "Setting up Caddy (HTTPS)"

  # Something else on 443 (the operator's own proxy) is not ours to replace.
  if ss -Hltnp 'sport = :443' 2>/dev/null | grep -qv caddy; then
    error "Port 443 is already in use by another program:"
    ss -Hltnp 'sport = :443' >&2 || true
    error "Rerun with ZVELTIO_TLS=none and point your proxy at 127.0.0.1:${ZVELTIO_PORT}."
    exit 1
  fi

  if ! command -v caddy &>/dev/null; then
    curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq
    apt-get install -y -qq caddy
    success "Caddy installed"
  fi

  local MARK="# Zveltio front end, written by install.sh (ADR 0070)."
  local FILE=/etc/caddy/Caddyfile
  # A public name gets Let's Encrypt (Caddy's default). An IP, or a name no
  # public CA will sign, gets Caddy's own CA: said explicitly, so Caddy never
  # spends attempts asking Let's Encrypt for `zveltio.lan`.
  local SITE="https://${ZVELTIO_DOMAIN:-$SERVER_IP}" TLS_LINE=""
  if [[ -z "$ZVELTIO_DOMAIN" || "$ZVELTIO_DOMAIN" =~ ^[0-9.]+$ \
        || "$ZVELTIO_DOMAIN" =~ \.(internal|lan|local|localhost|home\.arpa|test)$ ]]; then
    TLS_LINE="	tls internal"
  fi
  if [[ ! -s "$FILE" ]] || head -1 "$FILE" | grep -qF "$MARK" \
     || { grep -q '^[^#]*/usr/share/caddy' "$FILE" && ! grep -q '^[^#]*reverse_proxy' "$FILE"; }; then
    cat > "$FILE" << CADDYFILE
${MARK}
# Yours to change or replace; nothing rewrites it once this first line is gone.
{
	skip_install_trust
}

${SITE} {
${TLS_LINE}
	# The interfaces' own files only: an answer that holds a secret is not compressed.
	@built path */_app/*
	encode @built zstd gzip
	reverse_proxy 127.0.0.1:${ZVELTIO_PORT}
}
CADDYFILE
    systemctl enable caddy &>/dev/null
    systemctl reload-or-restart caddy
    success "Caddy serves ${PUBLIC_URL}"
  else
    _CADDYFILE_IS_THEIRS=1
    warn "${FILE} is your own; it was left as it is. Add this site to it:"
    echo "  ${SITE} {${TLS_LINE:+ tls internal;} reverse_proxy 127.0.0.1:${ZVELTIO_PORT} }"
  fi
}

# A running instance gets a new name and nothing else: no new version, and every
# other line of .env stays, the operator's own and the older encryption keys too.
_set_env() {
  local FILE="${ZVELTIO_DIR}/.env"
  if grep -q "^$1=" "$FILE"; then sed -i "s#^$1=.*#$1=$2#" "$FILE"; else echo "$1=$2" >> "$FILE"; fi
}
change_site_name() {
  local OLD_URL CORS RP_ID
  OLD_URL="$(_keep_env BETTER_AUTH_URL)"
  RP_ID="$(_keep_env PASSKEY_RP_ID)"
  CORS=",$(_keep_env CORS_ORIGINS),"
  # First: it stops, with nothing changed yet, when port 443 is another program's.
  install_caddy
  if [[ -n "$OLD_URL" && "$CORS" == *",${OLD_URL},"* ]]; then
    CORS="${CORS/",${OLD_URL},"/",${PUBLIC_URL},"}"
  else
    CORS="${CORS%,},${PUBLIC_URL},"
  fi
  CORS="${CORS#"${CORS%%[!,]*}"}"
  _set_env ZVELTIO_TLS "$ZVELTIO_TLS"
  _set_env ZVELTIO_DOMAIN "$ZVELTIO_DOMAIN"
  _set_env HOST "$ENGINE_HOST"
  _set_env TRUSTED_PROXY "$TRUSTED_PROXY_VALUE"
  _set_env BETTER_AUTH_URL "$PUBLIC_URL"
  _set_env CORS_ORIGINS "${CORS%,}"
  # A browser makes a passkey only for the site's own name or a parent of it.
  if [[ -n "$RP_ID" && ".${ZVELTIO_DOMAIN,,}" != *".${RP_ID,,}" ]]; then
    _set_env PASSKEY_RP_ID "${ZVELTIO_DOMAIN,,}"
  fi
  systemctl restart zveltio
  if [[ -n "${_CADDYFILE_IS_THEIRS:-}" ]]; then
    warn "Zveltio answers at ${PUBLIC_URL}/admin once your Caddyfile has the site above."
  else
    success "Zveltio answers at ${PUBLIC_URL}/admin"
  fi
}

# =============================================================================
# DISPATCH
# =============================================================================
install_native_mode
