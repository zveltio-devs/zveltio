#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
# Zveltio Smart Installer
# https://get.zveltio.com
#
# Usage:
#   curl -fsSL https://get.zveltio.com/install.sh | bash
#   curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --version 1.0.0-alpha.2
#   curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode docker
#   curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode native
#   curl -fsSL https://get.zveltio.com/install.sh | bash -s -- --mode infra-only
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

# ── Constante ─────────────────────────────────────────────────
REPO="zveltio-devs/zveltio"
RELEASES_BASE="https://github.com/${REPO}/releases/download"
DEFAULT_PORT=3000
# The admin password length create-god accepts (MIN_PASSWORD_LENGTH in
# packages/engine/src/lib/security/password-policy.ts), checked here so a short
# one is asked again at once. create-god also refuses a common one.
ADMIN_PASSWORD_MIN=12
ADMIN_PASSWORD_MAX=128
INSTALL_DIR="$(pwd)/zveltio"

# ── Culori ────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; BOLD='\033[1m'; DIM='\033[2m'; NC='\033[0m'

log()     { echo -e "${GREEN}▸${NC} $*"; }
warn()    { echo -e "${YELLOW}⚠${NC}  $*"; }
error()   { echo -e "${RED}✗${NC}  $*" >&2; exit 1; }
info()    { echo -e "${DIM}  $*${NC}"; }
section() { echo -e "\n${BOLD}${BLUE}── $* ──${NC}\n"; }
ok()      { echo -e "  ${GREEN}✓${NC} $*"; }

# ── Parse argumente ───────────────────────────────────────────
MODE="auto"
VERSION="latest"
SKIP_INFRA=false
SKIP_ENGINE=false
UNATTENDED=false

while [[ $# -gt 0 ]]; do
  case $1 in
    --version|-v)    VERSION="$2"; shift 2 ;;
    --mode|-m)       MODE="$2"; shift 2 ;;
    --skip-infra)    SKIP_INFRA=true; shift ;;
    --skip-engine)   SKIP_ENGINE=true; shift ;;
    --unattended|-y) UNATTENDED=true; shift ;;
    --dir|-d)        INSTALL_DIR="$2"; shift 2 ;;
    --help|-h)
      echo "Usage: install.sh [options]"
      echo "  --version <v>    Install specific version (default: latest)"
      echo "  --mode <m>       Mode: auto|docker|native|infra-only (default: auto)"
      echo "  --skip-infra     Skip infrastructure setup"
      echo "  --skip-engine    Setup infrastructure only"
      echo "  --unattended     Non-interactive mode"
      echo "  --dir <path>     Installation directory (default: ./zveltio)"
      exit 0 ;;
    *) warn "Unknown argument: $1"; shift ;;
  esac
done

# ── Banner ────────────────────────────────────────────────────
# Fails without a TERM (cloud-init, `ssh host command`), and `set -e` then ended the install here.
clear 2>/dev/null || true
echo -e "${BOLD}"
cat << 'BANNER'
  ╔═══════════════════════════════════════╗
  ║                                       ║
  ║          Z V E L T I O                ║
  ║        Business OS Platform           ║
  ║                                       ║
  ╚═══════════════════════════════════════╝
BANNER
echo -e "${NC}"

# ── Funcții utilitare ─────────────────────────────────────────
command_exists() { command -v "$1" &>/dev/null; }

get_platform() {
  local os arch
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  arch=$(uname -m)
  case "$arch" in
    x86_64)        arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) error "Unsupported architecture: $arch" ;;
  esac
  case "$os" in
    linux)  echo "linux-${arch}" ;;
    darwin) echo "macos-${arch}" ;;
    *) error "Unsupported OS: $os. Use Docker on Windows." ;;
  esac
}

get_latest_version() {
  # /releases/latest only returns stable releases. Use /releases to also
  # pick up pre-release versions (alpha/beta/rc) when no stable exists yet.
  # Filter to only v<semver> tags — per-package tags (@scope/pkg@x.y.z) from past releases
  # would otherwise appear first and produce broken download URLs.
  local ver
  ver=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases" \
    2>/dev/null \
    | grep '"tag_name"' \
    | grep -o '"v[0-9][^"]*"' \
    | head -1 \
    | tr -d '"v')
  if [[ -z "$ver" ]]; then
    error "Could not determine the latest Zveltio version. Check your internet connection."
    error "Visit https://github.com/${REPO}/releases to find available versions."
    exit 1
  fi
  echo "$ver"
}

verify_checksum() {
  local file="$1" expected="$2"
  local actual
  actual=$(sha256sum "$file" | cut -d' ' -f1)
  if [[ "$actual" != "$expected" ]]; then
    error "Checksum mismatch for $file!\n  Expected: $expected\n  Got:      $actual"
  fi
}

generate_secret() {
  openssl rand -hex "${1:-32}" 2>/dev/null \
    || dd if=/dev/urandom bs=1 count="${1:-32}" 2>/dev/null | xxd -p | tr -d '\n'
}

# An install stopped after its administrator was made (the engine's port was
# taken, say) is run again to finish it: create-god refuses a second one.
# `</dev/null`: under `curl … | bash` stdin is the rest of this script.
admin_exists() {
  local email
  email=$(docker compose -f "$COMPOSE_FILE" exec -T postgres psql \
    -U "${POSTGRES_USER:-zveltio}" -d "${POSTGRES_DB:-zveltio}" \
    -tAc "SELECT email FROM \"user\" WHERE role = 'god' LIMIT 1" </dev/null) || return 1
  [[ -n "$email" ]] || return 1
  ok "The administrator is already there: ${email}, with the password the earlier run took or printed"
}

wait_for_service() {
  local name="$1" cmd="$2" max="${3:-30}"
  echo -n "   Waiting for ${name}"
  for i in $(seq 1 "$max"); do
    if eval "$cmd" &>/dev/null; then
      echo -e " ${GREEN}✓${NC}"
      return 0
    fi
    echo -n "."
    sleep 1
  done
  echo -e " ${RED}✗${NC}"
  if [[ "$name" == "PostgreSQL" ]]; then
    echo ""
    warn "PostgreSQL auth failed. This usually means the data volume has a different password."
    warn "Put back the .env the volume was created with, then re-run the installer."
    echo ""
  fi
  if [[ "$name" == "Engine" ]]; then
    echo ""
    warn "Engine logs (last 30 lines):"
    docker compose -f "${COMPOSE_FILE:-docker-compose.yml}" logs --tail=30 engine 2>/dev/null || true
    echo ""
  fi
  error "${name} did not become ready in ${max}s"
}

# ── Detectare mediu ───────────────────────────────────────────
section "🔍 Detecting Environment"

HAS_DOCKER=false
HAS_DOCKER_COMPOSE=false
HAS_BUN=false

if command_exists docker; then
  HAS_DOCKER=true
  ok "Docker $(docker --version | grep -oP '\d+\.\d+\.\d+' | head -1)"
  if docker compose version &>/dev/null 2>&1; then
    HAS_DOCKER_COMPOSE=true
    ok "Docker Compose $(docker compose version --short 2>/dev/null || echo 'v2')"
  else
    info "Docker Compose v2 not found (not required for native mode)"
  fi
else
  info "Docker not found (not required for native mode)"
fi

if command_exists bun; then
  HAS_BUN=true
  ok "Bun $(bun --version)"
fi

# Auto-detect: prefer native (lower RAM, better systemd integration)
# Docker mode only if explicitly requested or Docker is present but Bun is not
if [[ "$MODE" == "auto" ]]; then
  if [[ "$HAS_BUN" == "true" ]]; then
    MODE="native"
    info "→ Native mode selected (Bun detected)"
  elif [[ "$HAS_DOCKER" == "true" && "$HAS_DOCKER_COMPOSE" == "true" ]]; then
    MODE="docker"
    info "→ Docker mode selected (Docker detected, no Bun)"
  else
    MODE="native"
    info "→ Native mode selected (will install Bun)"
  fi
fi

# Validate mode requirements
if [[ "$MODE" == "docker" ]]; then
  if [[ "$HAS_DOCKER" == "false" ]]; then
    error "Docker mode requires Docker.\nInstall from: https://docs.docker.com/get-docker/\nOr use native mode: --mode native"
  fi
  if [[ "$HAS_DOCKER_COMPOSE" == "false" ]]; then
    error "Docker mode requires Docker Compose v2.\nUpdate Docker Desktop or install the plugin.\nOr use native mode: --mode native"
  fi
fi

echo ""
echo -e "  Mode: ${BOLD}${MODE}${NC}"

# Tags carry a `v` and so does an install's .version; the URLs below add their own.
VERSION="${VERSION#v}"
if [[ "$VERSION" == "latest" ]]; then
  echo -n "  Fetching latest version..."
  VERSION=$(get_latest_version)
  echo -e " ${GREEN}v${VERSION}${NC}"
else
  echo -e "  Version: ${BOLD}v${VERSION}${NC}"
fi

RELEASE_URL="${RELEASES_BASE}/v${VERSION}"

# ── Native mode without Docker Compose → delegate immediately ─
# install/install.sh handles PostgreSQL 18, Valkey, SeaweedFS, Bun, systemd
# without any Docker dependency. Delegate before downloading anything.
if [[ "$MODE" == "native" && "$HAS_DOCKER_COMPOSE" == "false" ]]; then
  section "🚀 Installing Zveltio (native — no Docker)"
  info "Downloading native installer..."
  # Pin to the release tag so installing version X is reproducible — the same
  # bytes today and next month, auditable per version. `master` used to be
  # fetched here, which meant any commit changed the install experience with no
  # release gate. Fallback to master only if the tag predates install/install.sh.
  NATIVE_INSTALLER_URL="https://raw.githubusercontent.com/zveltio-devs/zveltio/v${VERSION}/install/install.sh"
  # A name of its own, readable by this user alone: a fixed one in /tmp could be
  # swapped by another local user before sudo runs it.
  NATIVE_INSTALLER="$(mktemp)"
  if ! curl -fsSL "$NATIVE_INSTALLER_URL" -o "$NATIVE_INSTALLER" 2>/dev/null; then
    warn "Native installer not found at tag v${VERSION} — falling back to master"
    NATIVE_INSTALLER_URL="https://raw.githubusercontent.com/zveltio-devs/zveltio/master/install/install.sh"
    curl -fsSL "$NATIVE_INSTALLER_URL" -o "$NATIVE_INSTALLER"
  fi
  # sudo empties the environment, so every setting the native installer reads is
  # named here; one that is not set stays not set. By name, never `VAR=value`
  # after sudo: that would put GOD_PASSWORD in the process list.
  INSTALL_MODE=native ZVELTIO_PORT="${ZVELTIO_PORT:-$DEFAULT_PORT}" ZVELTIO_VERSION="v${VERSION}" \
    sudo --preserve-env=INSTALL_MODE,ZVELTIO_PORT,ZVELTIO_VERSION,ZVELTIO_DIR,ZVELTIO_USER,ZVELTIO_TLS,ZVELTIO_DOMAIN,ZVELTIO_RELEASE_BASE,STORAGE_DRIVER,STUDIO_REBUILD_ON_ENABLE,GOD_EMAIL,GOD_PASSWORD \
    bash "$NATIVE_INSTALLER"
  rm -f "$NATIVE_INSTALLER"
  exit 0
fi

# ── Setup director ────────────────────────────────────────────
section "📁 Setting Up Directory"

# >>> through beta.160 (the same in install/install.sh, install/update.sh and scripts/install.sh: each is downloaded on its own)
# A version after 3.0.0-beta.160 starts from one file in place of the beta's
# migrations, and refuses a database that did not run them all. Said here, while
# the old version still runs, and not by `migrate` once it is stopped.
THROUGH_VERSION="3.0.0-beta.160"

# older_than <a> <b>: `~` sorts before the end, so 3.0.0-rc.1 comes before 3.0.0.
older_than() {
  local a="${1#v}" b="${2#v}"
  a="${a//-/\~}"; b="${b//-/\~}"
  [[ "$a" != "$b" && "$(printf '%s\n' "$a" "$b" | sort -V | head -1)" == "$a" ]]
}

# require_through_version <installed> <target>: a name that is no version
# (`unknown`, a branch) is left to the engine, which checks the database itself.
require_through_version() {
  [[ "${1#v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+ && "${2#v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || return 0
  if older_than "$1" "$THROUGH_VERSION" && older_than "$THROUGH_VERSION" "$2"; then
    echo "Version ${2#v} installs only over ${THROUGH_VERSION} or newer, and this is ${1#v}." >&2
    echo "Nothing was changed. Update to ${THROUGH_VERSION} first, then to ${2#v}." >&2
    return 1
  fi
}
# <<< through beta.160

IS_UPDATE=false
# A real completed install writes .zveltio-install.json at the very end.
# If only .env exists (e.g. a previous failed install), treat as fresh install
# so the create-god step is not skipped.
if [[ -f "${INSTALL_DIR}/.env" && -f "${INSTALL_DIR}/.zveltio-install.json" ]]; then
  IS_UPDATE=true
  EXISTING_VERSION=$(grep "^ZVELTIO_VERSION=" "${INSTALL_DIR}/.env" 2>/dev/null \
    | cut -d= -f2 || echo "unknown")
  require_through_version "$EXISTING_VERSION" "$VERSION" \
    || error "Run this installer again with --version ${THROUGH_VERSION}"
  warn "Existing installation detected (v${EXISTING_VERSION})"
  warn "This will UPGRADE to v${VERSION}"

  if [[ "$UNATTENDED" == "false" ]]; then
    echo -n "  Continue? (yes/no): "
    read -r confirm </dev/tty
    [[ "$confirm" != "yes" ]] && { echo "  Cancelled."; exit 0; }
  fi

  cp "${INSTALL_DIR}/.env" "${INSTALL_DIR}/.env.backup.$(date +%Y%m%d%H%M%S)"
  ok "Backed up existing .env"
fi

mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"
ok "Directory: $INSTALL_DIR"

# ── Generare .env ─────────────────────────────────────────────
section "⚙️  Configuration"

# Detect server LAN IP (the fallback public URL, and the success message)
SERVER_IP=$(hostname -I 2>/dev/null | awk '{print $1}' || echo "")
DOMAIN=""
DOMAIN_ASKED=false

if [[ ! -f ".env" ]]; then
  log "Generating secure credentials..."

  # Postgres ignores POSTGRES_PASSWORD when its data directory exists, so a new
  # .env cannot open the database of an earlier install. That volume holds
  # somebody's data: stop and say so, never remove it. The name is the one
  # Compose gives this directory's volume.
  COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-$(basename "$PWD" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-' | sed 's/^[_-]*//')}"
  POSTGRES_VOLUME="${COMPOSE_PROJECT}_postgres_data"
  if docker volume inspect "$POSTGRES_VOLUME" &>/dev/null; then
    warn "The volume ${POSTGRES_VOLUME} holds the database of an earlier install, and ${INSTALL_DIR}/.env, which has its password, is missing."
    warn "To keep the data: put that .env back and run the installer again."
    warn "To install beside it: choose another directory name with --dir."
    warn "To delete the data for good: docker volume rm ${POSTGRES_VOLUME}"
    error "Installation stopped. The volume was left as it is."
  fi

  POSTGRES_PASS=$(generate_secret 32)
  S3_SECRET=$(generate_secret 32)
  # The compose files start Valkey with `--requirepass ${VALKEY_PASSWORD}`.
  # This .env did not define it, so the variable interpolated to empty and the
  # cache came up with `--requirepass` swallowing the next flag — a fresh
  # install either failed to start or ran an unauthenticated Valkey. It is a
  # credential like the others and is generated the same way.
  VALKEY_PASS=$(generate_secret 32)

  # BETTER_AUTH_URL is the origin written into password-reset and verification
  # mail, and a production engine refuses to boot without it
  # (lib/startup-guards.ts). It was never written here, so every install this
  # script produced stopped at boot. The domain is therefore asked for now,
  # before anything starts, instead of after the engine is already running.
  if [[ "$UNATTENDED" == "false" ]]; then
    echo -n "  Your domain (e.g. example.com) — leave blank to use IP only: "
    read -r DOMAIN </dev/tty || true
    DOMAIN="${DOMAIN,,}"  # lowercase
    DOMAIN_ASKED=true
    [[ -n "$DOMAIN" ]] && ok "Domain: ${DOMAIN}"
  fi
  if [[ -n "$DOMAIN" ]]; then
    PUBLIC_URL="http://${DOMAIN}"
  else
    PUBLIC_URL="http://${SERVER_IP:-localhost}:${DEFAULT_PORT}"
  fi
  # Unattended installs can pass the real URL in the environment.
  PUBLIC_URL="${BETTER_AUTH_URL:-$PUBLIC_URL}"

  cat > .env << EOF
# Zveltio v${VERSION} — Generated $(date -u +%Y-%m-%dT%H:%M:%SZ)
# KEEP THIS FILE SAFE — contains your credentials

# ── Database ──────────────────────────────────────────────────
POSTGRES_USER=zveltio
POSTGRES_PASSWORD=${POSTGRES_PASS}
POSTGRES_DB=zveltio
POSTGRES_PORT=5432
PGDOG_PORT=6432
DATABASE_URL=postgres://zveltio:${POSTGRES_PASS}@localhost:5432/zveltio?sslmode=disable

# ── Cache ──────────────────────────────────────────────────────
VALKEY_PORT=6379
VALKEY_PASSWORD=${VALKEY_PASS}
# Native/infra-only mode: the engine runs on the host and reaches Valkey on
# loopback. The compose stack overrides this with the in-network address.
VALKEY_URL=redis://:${VALKEY_PASS}@localhost:6379

# ── Storage ────────────────────────────────────────────────────
# Native mode: local filesystem driver under <install dir>/storage (the
# engine's default). Docker mode does not read these two — the engine container
# uses the SeaweedFS service through the S3_* block below. Set STORAGE_DRIVER=s3
# to use S3 in native mode too.
STORAGE_DRIVER=local
S3_PORT=8333
S3_ENDPOINT=http://localhost:8333
S3_ACCESS_KEY=zveltio
S3_SECRET_KEY=${S3_SECRET}
S3_BUCKET=zveltio

# ── Ports ──────────────────────────────────────────────────────
CLIENT_PORT=4173
STUDIO_PORT=4174

# ── Engine ─────────────────────────────────────────────────────
PORT=${DEFAULT_PORT}
BETTER_AUTH_SECRET=$(generate_secret 32)
# The URL browsers use to reach this instance — links in auth mail, passkey
# origin. Change it (and restart) when a domain or HTTPS is put in front.
BETTER_AUTH_URL=${PUBLIC_URL}
NODE_ENV=production
ZVELTIO_VERSION=${VERSION}
# Extensions are managed via Studio → Marketplace after deployment

# ── Security ───────────────────────────────────────────────────
# Encrypts webhook signing secrets and fields marked encrypted; without it both
# are refused. Keep a copy: data encrypted with it is unreadable without it.
FIELD_ENCRYPTION_KEY=$(generate_secret 32)
# Required if mail extension is enabled (IMAP/SMTP password encryption)
MAIL_ENCRYPTION_KEY=$(generate_secret 32)
# Bearer token for /metrics. Without it the engine answers 403 there (fail
# closed), and the repository's docker-compose.yml refuses to start without it.
METRICS_TOKEN=$(generate_secret 32)

# ── Monitoring ─────────────────────────────────────────────────
GRAFANA_ADMIN_PASSWORD=$(generate_secret 24)
GRAFANA_PORT=3001
PROMETHEUS_PORT=9090
EOF
  ok ".env generated with secure credentials"
else
  sed -i "s/^ZVELTIO_VERSION=.*/ZVELTIO_VERSION=${VERSION}/" .env
  ok ".env updated (version → ${VERSION})"

  # Backfill credentials added after this install was first created. Valkey
  # gained --requirepass, and the compose file now refuses to start without
  # the variable — an upgrade from an older .env would otherwise stop at an
  # interpolation error the operator has no obvious way to read.
  if ! grep -q '^VALKEY_PASSWORD=' .env; then
    {
      echo ""
      echo "# ── Cache (added by the v${VERSION} upgrade) ──────────────────"
      echo "VALKEY_PASSWORD=$(generate_secret 32)"
    } >> .env
    ok "VALKEY_PASSWORD generated (Valkey now requires authentication)"
    warn "Valkey will restart with a password — cached sessions are dropped once."
  fi

  # Keep the domain recorded at install time: it is rewritten into
  # .zveltio-install.json at the end, and was being reset to empty.
  DOMAIN=$(grep -o '"domain": *"[^"]*"' .zveltio-install.json 2>/dev/null | cut -d'"' -f4 || true)

  # Production refuses to boot without BETTER_AUTH_URL, and no .env this
  # installer wrote before had one.
  if ! grep -q '^BETTER_AUTH_URL=' .env; then
    if [[ -n "$DOMAIN" ]]; then
      echo "BETTER_AUTH_URL=http://${DOMAIN}" >> .env
    else
      echo "BETTER_AUTH_URL=http://${SERVER_IP:-localhost}:$(grep '^PORT=' .env | cut -d= -f2 || echo "$DEFAULT_PORT")" >> .env
    fi
    ok "BETTER_AUTH_URL set to $(grep '^BETTER_AUTH_URL=' .env | cut -d= -f2-) — edit .env if browsers use another URL"
  fi
  # Absent before too: webhook creation and encrypted fields were refused.
  # Nothing could have been encrypted without it, so adding one is safe.
  if ! grep -q '^FIELD_ENCRYPTION_KEY=' .env; then
    echo "FIELD_ENCRYPTION_KEY=$(generate_secret 32)" >> .env
    ok "FIELD_ENCRYPTION_KEY generated"
  fi
  # Earlier installers left it commented out, so /metrics answered 403 to every
  # scraper and an .env moved next to the repository's compose file would not start.
  if ! grep -q '^METRICS_TOKEN=' .env; then
    echo "METRICS_TOKEN=$(generate_secret 32)" >> .env
    ok "METRICS_TOKEN generated (protects /metrics; Prometheus reads the same value)"
  fi
  # Earlier installers wrote this. A native engine runs as the invoking user,
  # who cannot create /data — every upload failed. Dropping it falls back to
  # <install dir>/storage. (The engine container never received it.)
  sed -i '/^STORAGE_LOCAL_DIR=\/data\/storage$/d' .env
fi

source .env

# ── Fix DATABASE_URL for native mode ─────────────────────────
# .env has `localhost` (works inside containers via Unix socket), but the
# binary on the host must reach Postgres via TCP — 127.0.0.1, not localhost,
# because on many systems localhost resolves to ::1 (IPv6) which may not be
# bound.  We also keep ?sslmode=disable so Bun.SQL skips SSL negotiation
# (plain local Postgres has no SSL configured).
DATABASE_URL="${DATABASE_URL//localhost/127.0.0.1}"
export DATABASE_URL


# ── Download fișiere ──────────────────────────────────────────
section "⬇️  Downloading v${VERSION}"

if [[ "$MODE" == "docker" ]]; then
  curl -fsSL "${RELEASE_URL}/docker-compose.yml" -o docker-compose.yml
  ok "docker-compose.yml"
  info "→ Studio and Client are bundled inside the Docker image"
elif [[ "$MODE" == "native" ]] || [[ "$MODE" == "infra-only" ]]; then
  curl -fsSL "${RELEASE_URL}/docker-compose.infra.yml" -o docker-compose.infra.yml
  ok "docker-compose.infra.yml"

  # Native mode: download Studio + Client static files served by the binary at
  # runtime, each checked against the release's checksums.sha256 like the binary.
  curl -fsSL "${RELEASE_URL}/checksums.sha256" -o ui-checksums.sha256 2>/dev/null \
    || error "Could not download checksums.sha256 — refusing to install unverified Studio/Client."
  for pair in "Studio:studio-dist" "Client:client-dist"; do
    label="${pair%%:*}"; dest="${pair##*:}"
    tarball="$(echo "$label" | tr '[:upper:]' '[:lower:]').tar.gz"
    echo -n "  Downloading ${label}..."
    if curl -fsSL "${RELEASE_URL}/${tarball}" -o "$tarball" 2>/dev/null; then
      expected=$(grep -F "  ${tarball}" ui-checksums.sha256 | head -1 | cut -d' ' -f1)
      if [[ -z "$expected" ]]; then
        rm -f "$tarball" ui-checksums.sha256
        error "checksums.sha256 has no entry for ${tarball} — refusing to install it."
      fi
      verify_checksum "$tarball" "$expected"
      mkdir -p "$dest" && tar -xzf "$tarball" -C "$dest" && rm "$tarball"
      echo -e " ${GREEN}✓${NC}"
    else
      echo -e " ${YELLOW}⚠ ${tarball} not found${NC}"
    fi
  done
  rm -f ui-checksums.sha256
fi

if [[ "$MODE" == "native" ]]; then
  PLATFORM=$(get_platform)
  BINARY_NAME="zveltio-${PLATFORM}"

  # Check AVX2 support via cpuinfo — more reliable than testing the binary
  if [[ "$PLATFORM" == "linux-x64" ]] && ! grep -q 'avx2' /proc/cpuinfo 2>/dev/null; then
    warn "CPU does not support AVX2 — using baseline binary"
    BINARY_NAME="zveltio-linux-x64-baseline"
  fi

  echo -n "  Downloading binary (${BINARY_NAME})..."
  curl -fsSL "${RELEASE_URL}/${BINARY_NAME}" -o zveltio-engine.download 2>/dev/null
  echo -e " ${GREEN}✓${NC}"

  # Verify BEFORE chmod +x, and fail closed.
  #
  # The check used to be wrapped in `if curl ...; then` with a second
  # `if [[ -n "$EXPECTED" ]]`, so a failed download of checksums.sha256 — or a
  # file without an entry for this binary — silently skipped verification and
  # the binary ran anyway. That hands the decision to whoever can make one
  # request fail, which is the same party the checksum defends against. The
  # binary was also made executable before any of it happened.
  CHECKSUMS_URL="${RELEASE_URL}/checksums.sha256"
  if ! curl -fsSL "$CHECKSUMS_URL" -o checksums.sha256 2>/dev/null; then
    rm -f zveltio-engine.download
    error "Could not download checksums.sha256 — refusing to install an unverified binary."
  fi
  EXPECTED=$(grep -F "  ${BINARY_NAME}" checksums.sha256 | head -1 | cut -d' ' -f1)
  if [[ -z "$EXPECTED" ]]; then
    rm -f zveltio-engine.download checksums.sha256
    error "checksums.sha256 has no entry for ${BINARY_NAME} — refusing to install an unverified binary."
  fi
  verify_checksum "zveltio-engine.download" "$EXPECTED"
  rm -f checksums.sha256
  mv zveltio-engine.download zveltio-engine
  chmod +x zveltio-engine
  ok "Checksum verified" 

  if [[ -w "/usr/local/bin" ]]; then
    ln -sf "$(pwd)/zveltio-engine" /usr/local/bin/zveltio
    ok "Installed to /usr/local/bin/zveltio"
  else
    warn "Add to PATH: export PATH=\"$(pwd):\$PATH\""
  fi
fi

# ── Infrastructură + Engine ───────────────────────────────────
if [[ "$SKIP_INFRA" == "false" ]]; then
  section "🐳 Starting Services"

  COMPOSE_FILE="docker-compose.yml"
  [[ "$MODE" == "native" || "$MODE" == "infra-only" ]] && COMPOSE_FILE="docker-compose.infra.yml"

  log "Pulling Docker images..."
  docker compose -f "$COMPOSE_FILE" pull

  if [[ "$IS_UPDATE" == "true" ]]; then
    log "Stopping previous version..."
    docker compose -f "$COMPOSE_FILE" down --remove-orphans 2>/dev/null || true
  fi

  if [[ "$MODE" == "docker" ]]; then
    # 1. Start infra first, wait for it to be healthy
    docker compose -f "$COMPOSE_FILE" up -d postgres pgdog-init pgdog valkey \
      seaweedfs-master seaweedfs-volume seaweedfs-filer
    # Use auth test (not just pg_isready) — pg_isready returns OK before auth is ready
    wait_for_service "PostgreSQL" \
      "docker compose -f $COMPOSE_FILE exec -T postgres psql -U ${POSTGRES_USER:-zveltio} -d ${POSTGRES_DB:-zveltio} -c 'SELECT 1' -q" 60
    wait_for_service "Valkey" \
      "docker compose -f $COMPOSE_FILE exec -T valkey valkey-cli -a \"${VALKEY_PASSWORD}\" --no-auth-warning ping"
    ok "Infrastructure running"

    # 2. Migrations (run-and-exit container)
    section "🗄️  Database Migrations"
    docker compose -f "$COMPOSE_FILE" run -T --rm \
      -e DATABASE_URL="postgres://${POSTGRES_USER:-zveltio}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-zveltio}?sslmode=disable" \
      engine migrate
    ok "Migrations complete"

    # 3. Create admin account (fresh install only)
    if [[ "$IS_UPDATE" == "false" && "$SKIP_ENGINE" == "false" ]] && ! admin_exists; then
      section "👤 Create Admin Account"
      if [[ "$UNATTENDED" == "false" ]]; then
        echo -n "  Email: "
        read -r ADMIN_EMAIL </dev/tty
        while true; do
          echo -n "  Password: "
          read -rs ADMIN_PASSWORD </dev/tty
          echo ""
          echo -n "  Confirm password: "
          read -rs ADMIN_PASSWORD_CONFIRM </dev/tty
          echo ""
          if [[ "$ADMIN_PASSWORD" != "$ADMIN_PASSWORD_CONFIRM" ]]; then
            warn "Passwords do not match. Please try again."
          elif (( ${#ADMIN_PASSWORD} < ADMIN_PASSWORD_MIN || ${#ADMIN_PASSWORD} > ADMIN_PASSWORD_MAX )); then
            warn "Password must be ${ADMIN_PASSWORD_MIN}-${ADMIN_PASSWORD_MAX} characters. Please try again."
          else
            break
          fi
        done
      else
        ADMIN_EMAIL="${ADMIN_EMAIL:-admin@zveltio.local}"
        ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(generate_secret 16)}"
        info "Admin: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}"
        info "(save these credentials!)"
      fi
      # The password goes through stdin, never argv (visible in `ps`).
      printf '%s' "$ADMIN_PASSWORD" | docker compose -f "$COMPOSE_FILE" run -T --rm \
        -e DATABASE_URL="postgres://${POSTGRES_USER:-zveltio}:${POSTGRES_PASSWORD}@postgres:5432/${POSTGRES_DB:-zveltio}?sslmode=disable" \
        engine create-god \
        --email "$ADMIN_EMAIL"
      ok "Admin account created"
    fi

    # 4. Wait for PgDog connection pool to be fully established
    wait_for_service "PgDog" \
      "docker compose -f $COMPOSE_FILE exec -T postgres pg_isready -h pgdog -p 6432 -U ${POSTGRES_USER:-zveltio}" 60

    # 5. Start engine
    if [[ "$SKIP_ENGINE" == "false" ]]; then
      section "🚀 Starting Zveltio"
      docker compose -f "$COMPOSE_FILE" up -d engine
      wait_for_service "Engine" \
        "curl -sf http://localhost:${PORT:-3000}/health" 120
      ok "Engine running"
    fi

  else
    # Native / infra-only mode — start all infra containers
    docker compose -f "$COMPOSE_FILE" up -d
    # Use auth test (not just pg_isready) — pg_isready returns OK before auth is ready
    wait_for_service "PostgreSQL" \
      "docker compose -f $COMPOSE_FILE exec -T postgres psql -U ${POSTGRES_USER:-zveltio} -d ${POSTGRES_DB:-zveltio} -c 'SELECT 1' -q" 60
    wait_for_service "Valkey" \
      "docker compose -f $COMPOSE_FILE exec -T valkey valkey-cli -a \"${VALKEY_PASSWORD}\" --no-auth-warning ping"
    ok "Infrastructure running"

    if [[ "$MODE" == "native" && "$SKIP_ENGINE" == "false" ]]; then
      section "🗄️  Database Migrations"

      # Verify TCP connectivity from the host (psql inside container uses Unix socket,
      # so wait_for_service "PostgreSQL" passing does NOT guarantee the TCP port is ready)
      echo -n "   Waiting for postgres TCP on 127.0.0.1:${POSTGRES_PORT:-5432}"
      for _i in $(seq 1 30); do
        if bash -c "echo > /dev/tcp/127.0.0.1/${POSTGRES_PORT:-5432}" 2>/dev/null; then
          echo -e " ${GREEN}✓${NC}"; break
        fi
        echo -n "."; sleep 1
        if [[ $_i -eq 30 ]]; then
          echo -e " ${RED}✗${NC}"
          error "Postgres TCP port not reachable from host on 127.0.0.1:${POSTGRES_PORT:-5432}. Check Docker port bindings."
        fi
      done

      # DATABASE_URL is already fixed (127.0.0.1 + ?sslmode=disable) from the
      # source .env + substitution above — use it directly for all commands.
      info "Using DATABASE_URL: ${DATABASE_URL%%:*}://***@${DATABASE_URL#*@}"
      ./zveltio-engine migrate
      ok "Migrations complete"

      if [[ "$IS_UPDATE" == "false" ]] && ! admin_exists; then
        section "👤 Create Admin Account"
        if [[ "$UNATTENDED" == "false" ]]; then
          echo -n "  Email: "
          read -r ADMIN_EMAIL </dev/tty
          while true; do
            echo -n "  Password: "
            read -rs ADMIN_PASSWORD </dev/tty
            echo ""
            echo -n "  Confirm password: "
            read -rs ADMIN_PASSWORD_CONFIRM </dev/tty
            echo ""
            if [[ "$ADMIN_PASSWORD" != "$ADMIN_PASSWORD_CONFIRM" ]]; then
              warn "Passwords do not match. Please try again."
            elif (( ${#ADMIN_PASSWORD} < ADMIN_PASSWORD_MIN || ${#ADMIN_PASSWORD} > ADMIN_PASSWORD_MAX )); then
              warn "Password must be ${ADMIN_PASSWORD_MIN}-${ADMIN_PASSWORD_MAX} characters. Please try again."
            else
              break
            fi
          done
        else
          ADMIN_EMAIL="${ADMIN_EMAIL:-admin@zveltio.local}"
          ADMIN_PASSWORD="${ADMIN_PASSWORD:-$(generate_secret 16)}"
          info "Admin: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}"
          info "(save these credentials!)"
        fi
        # Only DATABASE_URL is exported above; create-god signs the account up
        # through better-auth, which needs the secret too.
        printf '%s' "$ADMIN_PASSWORD" | BETTER_AUTH_SECRET="$BETTER_AUTH_SECRET" ./zveltio-engine create-god \
          --email "$ADMIN_EMAIL"
        ok "Admin account created"
      fi

      section "🚀 Starting Zveltio"
      if [[ -f ".zveltio.pid" ]]; then
        kill "$(cat .zveltio.pid)" 2>/dev/null || true
        sleep 1
      fi
      nohup env \
        DATABASE_URL="${DATABASE_URL}" \
        VALKEY_URL="redis://:${VALKEY_PASSWORD}@localhost:${VALKEY_PORT:-6379}" \
        S3_ENDPOINT="http://localhost:${S3_PORT:-8333}" \
        S3_ACCESS_KEY="${S3_ACCESS_KEY:-zveltio}" \
        S3_SECRET_KEY="${S3_SECRET_KEY}" \
        S3_BUCKET="${S3_BUCKET:-zveltio}" \
        PORT="${PORT:-3000}" \
        NODE_ENV="production" \
        ZVELTIO_VERSION="${VERSION}" \
        ./zveltio-engine \
        > zveltio.log 2>&1 &
      echo $! > .zveltio.pid
      wait_for_service "Engine" \
        "curl -sf http://localhost:${PORT:-3000}/health"
      ok "Engine running"
    fi
  fi
fi

# ── Optional Add-ons ──────────────────────────────────────────
INSTALL_NPM=false
NPM_PORT=81

ADDONS_CONFIGURED=false
[[ -f ".zveltio-install.json" ]] && grep -q '"addons_configured":true' .zveltio-install.json 2>/dev/null && ADDONS_CONFIGURED=true

if [[ "$UNATTENDED" == "false" && "$ADDONS_CONFIGURED" == "false" ]]; then
  section "🌐 Configuration"

  # Asked before .env on a fresh install; only a retry over a half-finished
  # one reaches here without an answer.
  if [[ "$DOMAIN_ASKED" == "false" ]]; then
    echo -n "  Your domain (e.g. example.com) — leave blank to use IP only: "
    read -r DOMAIN </dev/tty || true
    DOMAIN="${DOMAIN,,}"  # lowercase
    if [[ -n "$DOMAIN" ]]; then
      ok "Domain: ${DOMAIN}"
      warn "Set BETTER_AUTH_URL=http://${DOMAIN} in .env and restart the engine — auth mail links use it."
    fi
  fi

  section "🔧 Optional Add-ons"

  echo -e "  ${BOLD}Nginx Proxy Manager${NC} — reverse proxy with SSL ${GREEN}[recommended]${NC}"
  if [[ -z "$DOMAIN" ]]; then
    echo -e "  ${DIM}  Tip: set a domain above to get auto-configured proxy hosts${NC}"
  fi
  echo -n "  Install? (Y/n): "
  read -r ans </dev/tty || true
  [[ "${ans,,}" != "n" ]] && INSTALL_NPM=true
fi

if [[ "$INSTALL_NPM" == "true" ]]; then
  section "📦 Installing Add-ons"

  EXTRAS_COMPOSE="${INSTALL_DIR}/docker-compose.extras.yml"

  cat > "$EXTRAS_COMPOSE" << EXTRAS_EOF
# Zveltio — Optional Add-ons
# Manage with: docker compose -f docker-compose.extras.yml up -d

services:
  nginx-proxy-manager:
    image: jc21/nginx-proxy-manager:latest
    container_name: zveltio-npm
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "${NPM_PORT:-81}:81"
    volumes:
      - npm_data:/data
      - npm_letsencrypt:/etc/letsencrypt
    extra_hosts:
      - "host.docker.internal:host-gateway"
    networks:
      - npm_network

volumes:
  npm_data:
  npm_letsencrypt:

networks:
  npm_network:
    name: npm_network
    driver: bridge
EXTRAS_EOF

  ok "Nginx Proxy Manager added"
  log "Starting add-ons..."
  docker compose -f "$EXTRAS_COMPOSE" up -d
  ok "Add-ons running"

  # ── NPM auto-proxy via API ─────────────────────────────────
  if [[ -n "$DOMAIN" ]]; then
    section "🔀 Configuring Nginx Proxy Manager"
    log "Waiting for NPM API..."
    NPM_URL="http://localhost:${NPM_PORT:-81}"
    NPM_API="${NPM_URL}/api"

    for i in $(seq 1 30); do
      if curl -sf "${NPM_API}/nginx/proxy-hosts" &>/dev/null 2>&1; then break; fi
      sleep 2
    done

    NPM_TOKEN=$(curl -sf -X POST "${NPM_API}/tokens" \
      -H "Content-Type: application/json" \
      -d '{"identity":"admin@example.com","secret":"changeme"}' \
      2>/dev/null | grep -o '"token":"[^"]*"' | cut -d'"' -f4 || echo "")

    # Nginx Proxy Manager ships with admin@example.com / changeme, and this
    # installer authenticates with it. Printing "change it immediately" and
    # moving on left every install reachable by a documented password on the
    # box that terminates TLS for the whole deployment — and NPM is published
    # on a port, so "immediately" is a race the operator usually loses.
    # Rotate it here, while we hold a valid token.
    NPM_PASSWORD=""
    if [[ -n "$NPM_TOKEN" ]]; then
      NPM_PASSWORD=$(generate_secret 16)
      if curl -sf -X PUT "${NPM_API}/users/1/auth" \
        -H "Authorization: Bearer ${NPM_TOKEN}" \
        -H "Content-Type: application/json" \
        -d "{\"type\":\"password\",\"current\":\"changeme\",\"secret\":\"${NPM_PASSWORD}\"}" \
        &>/dev/null; then
        ok "Nginx Proxy Manager admin password rotated"
        # Credentials belong with the others, not only on a scrolled-past line.
        {
          echo ""
          echo "# ── Nginx Proxy Manager ───────────────────────────────────────"
          echo "NPM_ADMIN_EMAIL=admin@example.com"
          echo "NPM_ADMIN_PASSWORD=${NPM_PASSWORD}"
        } >> .env
      else
        NPM_PASSWORD=""
        warn "Could not rotate the Nginx Proxy Manager password — it is STILL the"
        warn "default (admin@example.com / changeme). Change it before exposing port ${NPM_PORT:-81}."
      fi
    fi

    if [[ -n "$NPM_TOKEN" ]]; then
      HOST_IP="host.docker.internal"

      _npm_proxy() {
        local domain="$1" host="$2" port="$3"
        curl -sf -X POST "${NPM_API}/nginx/proxy-hosts" \
          -H "Authorization: Bearer ${NPM_TOKEN}" \
          -H "Content-Type: application/json" \
          -d "{\"domain_names\":[\"${domain}\"],\"forward_scheme\":\"http\",\"forward_host\":\"${host}\",\"forward_port\":${port},\"ssl_forced\":false,\"caching_enabled\":false,\"block_exploits\":true}" \
          &>/dev/null || true
      }

      _npm_proxy "${DOMAIN}" "$HOST_IP" "${PORT:-3000}" && ok "${DOMAIN} → zveltio"

      ok "Proxy hosts created — enable SSL in NPM admin after DNS propagates"
    else
      warn "Could not authenticate to NPM API — configure proxy hosts manually at http://localhost:${NPM_PORT:-81}"
    fi
  fi
fi

# ── Success ───────────────────────────────────────────────────
PORT_FINAL="${PORT:-3000}"

echo ""
echo -e "${GREEN}${BOLD}"
echo "  ╔═══════════════════════════════════════════╗"
if [[ "$IS_UPDATE" == "true" ]]; then
echo "  ║   ✅  Upgraded to Zveltio v${VERSION}!        ║"
else
echo "  ║   ✅  Zveltio v${VERSION} installed!           ║"
fi
echo "  ╚═══════════════════════════════════════════╝"
echo -e "${NC}"
if [[ -n "${ADMIN_EMAIL:-}" ]]; then
echo -e "  ${BOLD}Admin:${NC}    ${ADMIN_EMAIL}"
fi
if [[ -n "$DOMAIN" ]]; then
echo -e "  ${BOLD}App:${NC}      http://${DOMAIN}"
echo -e "  ${BOLD}Studio:${NC}   http://${DOMAIN}/admin/"
echo -e "  ${BOLD}API:${NC}      http://${DOMAIN}/api/"
else
echo -e "  ${BOLD}App:${NC}      http://localhost:${PORT_FINAL}"
echo -e "  ${BOLD}Studio:${NC}   http://localhost:${PORT_FINAL}/admin/"
echo -e "  ${BOLD}API:${NC}      http://localhost:${PORT_FINAL}/api/"
if [[ -n "$SERVER_IP" && "$SERVER_IP" != "127.0.0.1" ]]; then
echo ""
echo -e "  ${BOLD}App (LAN):${NC}    http://${SERVER_IP}:${PORT_FINAL}"
echo -e "  ${BOLD}Studio (LAN):${NC} http://${SERVER_IP}:${PORT_FINAL}/admin/"
fi
fi
echo ""
if [[ "$INSTALL_NPM" == "true" ]]; then
echo -e "  ${BOLD}Nginx Proxy Manager:${NC}  http://localhost:${NPM_PORT:-81}"
if [[ -n "${NPM_PASSWORD:-}" ]]; then
echo -e "  ${DIM}  Login: admin@example.com / ${NPM_PASSWORD}${NC}"
echo -e "  ${DIM}  (also saved in .env as NPM_ADMIN_PASSWORD)${NC}"
else
echo -e "  ${YELLOW}  Login: admin@example.com / changeme — STILL THE DEFAULT${NC}"
echo -e "  ${YELLOW}  ⚠  Change it before exposing this port.${NC}"
fi
echo ""
echo -e "  ${BOLD}NPM → Reverse Proxy setup:${NC}"
echo -e "  ${DIM}  1. Create proxy host: domain.com → http://localhost:${PORT_FINAL}${NC}"
echo -e "  ${DIM}  2. To protect /admin/ (studio) by IP, add custom nginx config:${NC}"
echo -e "  ${DIM}     location /admin/ {${NC}"
echo -e "  ${DIM}       allow 192.168.0.0/24;  # your LAN subnet${NC}"
echo -e "  ${DIM}       allow 10.0.0.0/8;       # VPN range (if any)${NC}"
echo -e "  ${DIM}       deny all;${NC}"
echo -e "  ${DIM}       proxy_pass http://localhost:${PORT_FINAL};${NC}"
echo -e "  ${DIM}     }${NC}"
echo ""
fi
echo -e "  ${BOLD}Data:${NC}     ${INSTALL_DIR}"
echo ""
# The engine binary has no `logs` or `stop` subcommand (an unknown one STARTS a
# second engine), and in docker mode there is no `zveltio` on the host at all.
echo -e "  ${DIM}Commands (from ${INSTALL_DIR}):${NC}"
if [[ "$MODE" == "docker" ]]; then
echo -e "  ${DIM}  docker compose ps               — check services${NC}"
echo -e "  ${DIM}  docker compose logs -f engine   — view logs${NC}"
echo -e "  ${DIM}  docker compose down             — stop Zveltio${NC}"
else
echo -e "  ${DIM}  ./zveltio-engine status         — check the engine${NC}"
echo -e "  ${DIM}  tail -f zveltio.log             — view logs${NC}"
echo -e "  ${DIM}  kill \$(cat .zveltio.pid)        — stop the engine${NC}"
fi
echo -e "  ${DIM}  re-run this installer           — update to latest${NC}"
echo ""
echo -e "  ${YELLOW}Keep .env safe — it contains your credentials${NC}"
echo ""

cat > .zveltio-install.json << EOF
{
  "version": "${VERSION}",
  "mode": "${MODE}",
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "install_dir": "${INSTALL_DIR}",
  "port": ${PORT_FINAL},
  "domain": "${DOMAIN}",
  "addons_configured": true,
  "addons": {
    "npm": ${INSTALL_NPM}
  }
}
EOF
