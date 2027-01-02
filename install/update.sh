#!/usr/bin/env bash
# =============================================================================
# Zveltio — Update Script
# =============================================================================
# Updates Zveltio to the latest (or specified) version.
# Auto-detects install mode: Docker or native.
# Preserves .env, database, and all data.
#
# Usage:
#   bash /opt/zveltio/update.sh
#   ZVELTIO_VERSION=v2.1.0 bash /opt/zveltio/update.sh
# =============================================================================

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; CYAN='\033[0;36m'; BOLD='\033[1m'; RESET='\033[0m'

info()    { echo -e "${CYAN}[INFO]${RESET}  $*"; }
success() { echo -e "${GREEN}[OK]${RESET}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${RESET}  $*"; }
error()   { echo -e "${RED}[ERROR]${RESET} $*" >&2; }
header()  { echo -e "\n${BOLD}${BLUE}==> $*${RESET}"; }

ZVELTIO_DIR="${ZVELTIO_DIR:-/opt/zveltio}"
ZVELTIO_VERSION="${ZVELTIO_VERSION:-latest}"

if [[ $EUID -ne 0 ]]; then
  error "Run as root: sudo bash ${ZVELTIO_DIR}/update.sh"
  exit 1
fi

header "Zveltio — Update"

# ── Resolve target version ────────────────────────────────────────────────────
if [[ "$ZVELTIO_VERSION" == "latest" ]]; then
  info "Checking latest release..."
  # The /releases/latest endpoint EXCLUDES prereleases. Zveltio currently ships
  # only beta/rc tags, so /releases/latest returns nothing and we would wrongly
  # fall through to a source build of a branch that may not exist. Use the full
  # releases list (newest first, prereleases included) and take the top tag.
  ZVELTIO_VERSION=$(curl -fsSL "https://api.github.com/repos/zveltio-devs/zveltio/releases?per_page=1" \
    | grep '"tag_name"' | head -1 | cut -d'"' -f4 || echo "")
  if [[ -z "$ZVELTIO_VERSION" ]]; then
    warn "No release found — will build from the default branch"
    ZVELTIO_VERSION="master"
  fi
  info "Target version: ${ZVELTIO_VERSION}"
fi

CURRENT_VERSION="unknown"
[[ -f "${ZVELTIO_DIR}/.version" ]] && CURRENT_VERSION=$(cat "${ZVELTIO_DIR}/.version")

if [[ "$CURRENT_VERSION" == "$ZVELTIO_VERSION" ]]; then
  success "Already on ${ZVELTIO_VERSION} — nothing to do."
  exit 0
fi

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
if ! require_through_version "$CURRENT_VERSION" "$ZVELTIO_VERSION"; then
  error "Run: sudo ZVELTIO_VERSION=v${THROUGH_VERSION} bash ${ZVELTIO_DIR}/update.sh"
  exit 1
fi

info "Updating: ${CURRENT_VERSION} → ${ZVELTIO_VERSION}"

# ── Detect install mode ───────────────────────────────────────────────────────
if [[ -f "${ZVELTIO_DIR}/docker-compose.yml" ]] && command -v docker &>/dev/null; then
  UPDATE_MODE="docker"
  info "Detected Docker install"
elif [[ -f "${ZVELTIO_DIR}/zveltio" ]] || [[ -f "${ZVELTIO_DIR}/index.js" ]]; then
  UPDATE_MODE="native"
  info "Detected native install"
  # polkit 0.105 reads no rule that names a unit, so the engine cannot start an
  # extension's (install.sh refuses these systems).
  case "$(. /etc/os-release && echo "${ID:-}-${VERSION_ID:-}")" in
    ubuntu-1*|ubuntu-20.*|ubuntu-22.*|debian-9|debian-10|debian-11)
      warn "No extension can start on this system: its polkit is too old."
      warn "Zveltio itself is updated. Move to Ubuntu 24.04 or Debian 12 (docs/platform/disaster-recovery.md, Scenario B2)."
      ;;
  esac
else
  error "Cannot detect install mode. Is Zveltio installed in ${ZVELTIO_DIR}?"
  exit 1
fi

# ZVELTIO_RELEASE_BASE points at a mirror of the release assets, as in install.sh.
RELEASE_BASE="${ZVELTIO_RELEASE_BASE:-https://github.com/zveltio-devs/zveltio/releases/download/${ZVELTIO_VERSION}}"

# ── Checksum verification ─────────────────────────────────────────────────────
# Every release publishes `checksums.sha256` (release.yml "Generate checksums"),
# and this script downloaded binaries and tarballs over the network without ever
# looking at it. TLS proves who served the bytes, not that they are the bytes the
# release was built from — a compromised or substituted asset installed silently,
# as root, and then ran as the engine.
#
# The checksum file is fetched once per run. If it cannot be fetched the update
# STOPS rather than proceeding unverified: an update is a deliberate act an
# operator can retry, and "carry on without checking" is how a verification step
# becomes decorative.
CHECKSUMS_FILE=""
fetch_checksums() {
  [[ -n "$CHECKSUMS_FILE" ]] && return 0
  local url="${RELEASE_BASE}/checksums.sha256"
  CHECKSUMS_FILE="$(mktemp)"
  if ! wget -q "$url" -O "$CHECKSUMS_FILE"; then
    rm -f "$CHECKSUMS_FILE"; CHECKSUMS_FILE=""
    error "Could not download checksums.sha256 for ${ZVELTIO_VERSION}. Refusing to install unverified files."
    exit 1
  fi
}

# verify_download <file> <asset-name-as-published>
verify_download() {
  local file="$1" asset="$2"
  fetch_checksums
  local expected
  expected="$(awk -v a="$asset" '$2 == a || $2 == "*"a {print $1}' "$CHECKSUMS_FILE" | head -1)"
  if [[ -z "$expected" ]]; then
    error "No checksum published for ${asset} in ${ZVELTIO_VERSION}. Refusing to install it."
    rm -f "$file"; exit 1
  fi
  local actual
  actual="$(sha256sum "$file" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    error "Checksum mismatch for ${asset}."
    error "  expected ${expected}"
    error "  got      ${actual}"
    error "The downloaded file is not what this release published. Not installing it."
    rm -f "$file"; exit 1
  fi
  info "Verified ${asset}"
}

# ── This script, from the version being installed ────────────────────────────
# install.sh puts update.sh here once. Without this step an install kept the
# updater of the day it was made, and a repair that a later one brings (the
# backup role) never reached it. The target release's own copy, checked like
# every other asset, takes its place and does the update. A release that does
# not list one, or a branch, is installed by the script that is running.
if [[ -z "${ZVELTIO_UPDATER_REFRESHED:-}" && "$ZVELTIO_VERSION" != "master" ]] \
  && curl -fsSL --head "${RELEASE_BASE}/checksums.sha256" &>/dev/null; then
  fetch_checksums
  if awk '$2 == "update.sh" || $2 == "*update.sh" {found=1} END {exit !found}' "$CHECKSUMS_FILE"; then
    NEW_UPDATER="$(mktemp)"
    if ! wget -q "${RELEASE_BASE}/update.sh" -O "$NEW_UPDATER"; then
      rm -f "$NEW_UPDATER"
      error "Could not download update.sh for ${ZVELTIO_VERSION}. Nothing was changed; run the update again."
      exit 1
    fi
    verify_download "$NEW_UPDATER" update.sh
    if ! cmp -s "$NEW_UPDATER" "${ZVELTIO_DIR}/update.sh"; then
      # Renamed into place: bash still reads the old file while it runs.
      install -m 0755 -o root -g root "$NEW_UPDATER" "${ZVELTIO_DIR}/update.sh.new"
      mv -f "${ZVELTIO_DIR}/update.sh.new" "${ZVELTIO_DIR}/update.sh"
      success "update.sh is now the one of ${ZVELTIO_VERSION}"
    fi
    rm -f "$NEW_UPDATER"
    if ! cmp -s "$0" "${ZVELTIO_DIR}/update.sh"; then
      rm -f "$CHECKSUMS_FILE"
      exec env ZVELTIO_UPDATER_REFRESHED=1 ZVELTIO_VERSION="$ZVELTIO_VERSION" ZVELTIO_DIR="$ZVELTIO_DIR" \
        bash "${ZVELTIO_DIR}/update.sh"
    fi
  fi
fi

# >>> valkey from source (the same in install.sh and update.sh: each is downloaded on its own)
# Only where the distribution has no Valkey package (Debian 12), so nothing else
# updates it: keep it on the newest patch. 8.0.2 had CVE-2025-49844.
VALKEY_VER="8.0.14"
VALKEY_SHA256="a7258b90c79586d2b74300457932f2c6610d0eb568d944f1704c8093d8b1123e"

# valkey_is_current: the one this script built is VALKEY_VER or newer.
valkey_is_current() {
  local have
  have="$(/usr/local/bin/valkey-server --version 2>/dev/null | sed -nE 's/.* v=([0-9.]+).*/\1/p' || true)"
  [[ -n "$have" && "$(printf '%s\n' "$VALKEY_VER" "$have" | sort -V | tail -1)" == "$have" ]]
}

build_valkey() {
  local dir; dir="$(mktemp -d)"
  apt-get install -y -qq build-essential >/dev/null 2>&1 || true
  if wget -q "https://github.com/valkey-io/valkey/archive/refs/tags/${VALKEY_VER}.tar.gz" -O "${dir}/src.tar.gz" \
    && echo "${VALKEY_SHA256}  ${dir}/src.tar.gz" | sha256sum -c --quiet \
    && tar -xzf "${dir}/src.tar.gz" -C "$dir" \
    && make -C "${dir}/valkey-${VALKEY_VER}" -j"$(nproc)" install >"${dir}/build.log" 2>&1; then
    rm -rf "$dir"
    return 0
  fi
  [[ -f "${dir}/build.log" ]] && tail -20 "${dir}/build.log" >&2
  rm -rf "$dir"
  return 1
}
# <<< valkey from source

# =============================================================================
# DOCKER UPDATE
# =============================================================================
if [[ "$UPDATE_MODE" == "docker" ]]; then
  cd "${ZVELTIO_DIR}"

  info "Pulling latest images..."
  docker compose pull

  info "Restarting with new images..."
  docker compose up -d

  sleep 5

  info "Running migrations..."
  docker compose exec -T engine zveltio migrate

  success "Zveltio updated (Docker)"
  echo "$ZVELTIO_VERSION" > "${ZVELTIO_DIR}/.version"

  header "Update complete: ${CURRENT_VERSION} → ${ZVELTIO_VERSION}"
  echo -e "  Logs:   docker compose -f ${ZVELTIO_DIR}/docker-compose.yml logs -f engine"
  echo ""
  exit 0
fi

# =============================================================================
# NATIVE UPDATE
# =============================================================================

# ── Download and verify, while the engine still runs ─────────────────────────
# Everything is fetched and checked before the service stops: a refused or
# failed download leaves the instance running on its current version
# (beta.140's bundles had no published checksum and every update stopped with
# the engine down).
NEW_BINARY=""
BUILD_DIR=""

if [[ "$ZVELTIO_VERSION" != "master" ]]; then
  BINARY_URL="${RELEASE_BASE}/zveltio-linux-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')"
  if curl -fsSL --head "$BINARY_URL" &>/dev/null; then
    info "Downloading binary ${ZVELTIO_VERSION}..."
    wget -q "$BINARY_URL" -O "${ZVELTIO_DIR}/zveltio.new"
    verify_download "${ZVELTIO_DIR}/zveltio.new" "$(basename "$BINARY_URL")"
    chmod +x "${ZVELTIO_DIR}/zveltio.new"
    NEW_BINARY="${ZVELTIO_DIR}/zveltio.new"
  fi
fi

if [[ -z "$NEW_BINARY" ]]; then
  info "Building from source (branch: ${ZVELTIO_VERSION})..."
  BRANCH="$ZVELTIO_VERSION"
  [[ -z "$BRANCH" || "$BRANCH" == "latest" ]] && BRANCH="master"

  BUILD_DIR=/tmp/zveltio-update
  rm -rf "$BUILD_DIR"
  git clone --depth=1 --branch "$BRANCH" \
    https://github.com/zveltio-devs/zveltio.git "$BUILD_DIR"
  cd "$BUILD_DIR"
  BUN_MEMORY_LIMIT=2048 bun install --frozen-lockfile
  cd packages/engine
  BUN_MEMORY_LIMIT=2048 bun run build:prod
  cd "${ZVELTIO_DIR}"
fi

# ── Front-end bundles (Studio /admin + public web host /) ────────────────────
# The engine binary does not carry the UIs. Without this step /admin stays on the
# old Studio build and the public web host at / (ADR 0001) is never installed —
# so shipping a front-end change would silently not land on update. Docker mode
# gets both from the image (compose pull), so this only applies to native.
# .env is preserved; we only append the CLIENT_DIST_PATH pointer if it's missing.
STAGED_UIS=()
if [[ "$ZVELTIO_VERSION" != "master" ]]; then
  for pair in "studio.tar.gz:studio-dist" "client.tar.gz:client-dist"; do
    tarball="${pair%%:*}"; dest="${pair##*:}"
    url="${RELEASE_BASE}/${tarball}"
    if curl -fsSL --head "$url" &>/dev/null; then
      info "Downloading ${tarball}..."
      wget -q "$url" -O "/tmp/${tarball}"
      verify_download "/tmp/${tarball}" "${tarball}"
      rm -rf "${ZVELTIO_DIR}/${dest}.new"; mkdir -p "${ZVELTIO_DIR}/${dest}.new"
      tar -xzf "/tmp/${tarball}" -C "${ZVELTIO_DIR}/${dest}.new"
      rm -f "/tmp/${tarball}"
      STAGED_UIS+=("$dest")
    else
      warn "${tarball} not available for ${ZVELTIO_VERSION} — skipping ${dest}"
    fi
  done
fi

# ── Valkey, where install.sh built it ────────────────────────────────────────
# No package manager updates that one: an install kept the Valkey of the day it
# was made, security fixes included.
VALKEY_BUILT=""
if [[ -x /usr/local/bin/valkey-server && -f /etc/systemd/system/valkey.service ]] && ! valkey_is_current; then
  info "Building Valkey ${VALKEY_VER} (this takes a few minutes; Zveltio still runs)..."
  if build_valkey; then VALKEY_BUILT=1
  else warn "Valkey stays on its old version; the next update tries again."; fi
fi

# ── Stop service ──────────────────────────────────────────────────────────────
info "Stopping Zveltio..."
systemctl stop zveltio
if [[ -n "$VALKEY_BUILT" ]]; then
  if systemctl restart valkey; then success "Valkey is now ${VALKEY_VER}"
  else warn "Valkey ${VALKEY_VER} does not start: journalctl -u valkey -n 50"; fi
fi

# ── Backup current binary/engine ─────────────────────────────────────────────
BACKUP_DIR="${ZVELTIO_DIR}/backups/engine-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
[[ -f "${ZVELTIO_DIR}/zveltio" ]] && cp "${ZVELTIO_DIR}/zveltio" "${BACKUP_DIR}/"
[[ -d "${ZVELTIO_DIR}/engine" ]]  && cp -r "${ZVELTIO_DIR}/engine" "${BACKUP_DIR}/"
info "Backed up to ${BACKUP_DIR}"

# ── Install what was verified ────────────────────────────────────────────────
if [[ -n "$NEW_BINARY" ]]; then
  mv "$NEW_BINARY" "${ZVELTIO_DIR}/zveltio"
  success "Binary updated"
else
  rm -rf "${ZVELTIO_DIR}/engine" 2>/dev/null || true
  mkdir -p "${ZVELTIO_DIR}/engine"
  cp -r "${BUILD_DIR}/packages/engine/dist/." "${ZVELTIO_DIR}/engine/"
  cp -r "${BUILD_DIR}/extensions" "${ZVELTIO_DIR}/" 2>/dev/null || true
  rm -rf "$BUILD_DIR"
  success "Engine built from source"
fi

for dest in ${STAGED_UIS[@]+"${STAGED_UIS[@]}"}; do
  rm -rf "${ZVELTIO_DIR}/${dest}.old"
  [[ -d "${ZVELTIO_DIR}/${dest}" ]] && mv "${ZVELTIO_DIR}/${dest}" "${ZVELTIO_DIR}/${dest}.old"
  mv "${ZVELTIO_DIR}/${dest}.new" "${ZVELTIO_DIR}/${dest}"
  success "${dest} updated"
done

if [[ "$ZVELTIO_VERSION" != "master" ]]; then
  if [[ -f "${ZVELTIO_DIR}/.env" ]] && ! grep -q '^CLIENT_DIST_PATH=' "${ZVELTIO_DIR}/.env"; then
    printf '\n# Public web host served at / (ADR 0001)\nCLIENT_DIST_PATH=%s/client-dist\n' \
      "${ZVELTIO_DIR}" >> "${ZVELTIO_DIR}/.env"
    info "Added CLIENT_DIST_PATH to .env"
  fi
fi

# ── Fix permissions ───────────────────────────────────────────────────────────
# As install.sh sets them (downloaded on its own, so it cannot share the code):
# the engine's uid writes storage and extensions only. Everything else is root's,
# because root runs it (this script, the binary, kms-fetch.sh) or exports it
# (.env, root:zveltio 0640, through the wrapper).
mkdir -p "${ZVELTIO_DIR}/storage" "${ZVELTIO_DIR}/extensions"
chown root:root "${ZVELTIO_DIR}"
chmod 0755 "${ZVELTIO_DIR}"
find "${ZVELTIO_DIR}" -mindepth 1 -maxdepth 1 ! -name storage ! -name extensions \
  -exec chown -hR root:root {} + -exec chmod -R go-w {} +
if [[ -f "${ZVELTIO_DIR}/.env" ]]; then
  chown root:zveltio "${ZVELTIO_DIR}/.env"
  chmod 0640 "${ZVELTIO_DIR}/.env"
fi
rm -f "${ZVELTIO_DIR}/.env.kms"
chown -R zveltio:zveltio "${ZVELTIO_DIR}/storage" "${ZVELTIO_DIR}/extensions"
chmod 700 "${ZVELTIO_DIR}/storage"
# An install made before that ownership: its unit let the engine write the whole
# dir and its kms-fetch.sh wrote .env.kms there. Point both at what it may write.
if [[ -f /etc/systemd/system/zveltio.service ]]; then
  mkdir -p /etc/systemd/system/zveltio.service.d
  cat > /etc/systemd/system/zveltio.service.d/ownership.conf << EOF
# Written by update.sh: the engine writes only its storage and extensions.
[Service]
ReadWritePaths=
ReadWritePaths=${ZVELTIO_DIR}/storage ${ZVELTIO_DIR}/extensions
RuntimeDirectory=zveltio
RuntimeDirectoryMode=0700
EnvironmentFile=-/run/zveltio/env.kms
CacheDirectory=zveltio
CacheDirectoryMode=0700
Environment=XDG_CACHE_HOME=/var/cache/zveltio
EOF
  systemctl daemon-reload
fi
[[ -f "${ZVELTIO_DIR}/kms-fetch.sh" ]] && sed -i \
  's|"${DIR}/.env.kms"|"${RUNTIME_DIRECTORY:-/run/zveltio}/env.kms"|g' "${ZVELTIO_DIR}/kms-fetch.sh"

# ── Backup role ───────────────────────────────────────────────────────────────
# An install made before install.sh created it: pg_dump as the engine's own role
# refuses this database (FORCE ROW LEVEL SECURITY binds the owner), so every
# backup failed. Same role as scripts/bootstrap-db-role.sh makes.
if [[ -f "${ZVELTIO_DIR}/.env" ]] && ! grep -q '^BACKUP_DB_USER=' "${ZVELTIO_DIR}/.env"; then
  DB_NAME="$(sed -nE 's#^DATABASE_URL=postgres(ql)?://[^@/]+@(127\.0\.0\.1|localhost)(:5432)?/([a-zA-Z0-9_]+).*#\4#p' "${ZVELTIO_DIR}/.env" | head -1)"
  BACKUP_DB_PASSWORD="$(openssl rand -hex 32)"
  if [[ -n "$DB_NAME" ]] && su postgres -s /bin/bash -c "cd /tmp && psql -q -v ON_ERROR_STOP=1 -d '${DB_NAME}'" << SQL
SELECT 'CREATE ROLE zveltio_backup' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zveltio_backup') \gexec
ALTER ROLE zveltio_backup LOGIN PASSWORD '${BACKUP_DB_PASSWORD}' NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE "${DB_NAME}" TO zveltio_backup;
GRANT pg_read_all_data TO zveltio_backup;
SQL
  then
    printf '\n# The read-only role backups connect as\nBACKUP_DB_USER=zveltio_backup\nBACKUP_DB_PASSWORD=%s\n' \
      "$BACKUP_DB_PASSWORD" >> "${ZVELTIO_DIR}/.env"
    success "Backup role zveltio_backup created"
  else
    warn "No backup role: backups fail until one exists (docs/platform/disaster-recovery.md §3.1)."
  fi
fi

# ── Run migrations ────────────────────────────────────────────────────────────
info "Running migrations..."
if [[ -f "${ZVELTIO_DIR}/zveltio" ]]; then
  sudo -u zveltio bash -c "cd ${ZVELTIO_DIR} && set -a && . ./.env && set +a && ./zveltio migrate"
else
  sudo -u zveltio bash -c "cd ${ZVELTIO_DIR} && set -a && . ./.env && set +a && bun engine/index.js migrate"
fi
success "Migrations complete"

# ── Track version + restart ───────────────────────────────────────────────────
echo "$ZVELTIO_VERSION" > "${ZVELTIO_DIR}/.version"
# Extension runners (RFC extension-runner, 3b): the new binary rewrites the
# template unit, polkit rule and engine drop-in, so an install that only ever
# updates gets them too. Runners are PartOf=zveltio and restart with it.
if [[ -f "${ZVELTIO_DIR}/zveltio" ]] && "${ZVELTIO_DIR}/zveltio" ext-runner setup \
    --engine-user zveltio --dir "${ZVELTIO_DIR}"; then
  command -v pkaction &>/dev/null || apt-get install -y -qq polkitd 2>/dev/null \
    || apt-get install -y -qq policykit-1 2>/dev/null \
    || echo "polkit missing: install polkitd, or worker extensions cannot start" >&2
  rm -f /etc/systemd/system/zveltio-ext-runner.service
  systemctl daemon-reload
fi
systemctl start zveltio

# systemd calls the unit active before the engine answers, and again at each
# restart of one that dies at boot: the update is done when the engine answers.
ENGINE_PORT="$(sed -nE 's/^PORT="?([0-9]+).*/\1/p' "${ZVELTIO_DIR}/.env" | tail -1)"
ENGINE_HOST="$(sed -nE 's/^HOST="?([^"[:space:]]+).*/\1/p' "${ZVELTIO_DIR}/.env" | tail -1)"
case "$ENGINE_HOST" in "" | 0.0.0.0 | ::) ENGINE_HOST=127.0.0.1 ;; *:*) ENGINE_HOST="[${ENGINE_HOST}]" ;; esac
HEALTH_URL="http://${ENGINE_HOST}:${ENGINE_PORT:-3000}/api/health"
info "Waiting for Zveltio to answer (up to 2 minutes)..."
ANSWERS=""
WAIT_UNTIL=$((SECONDS + 120))
while (( SECONDS < WAIT_UNTIL )); do
  if curl -fsS --noproxy '*' --max-time 5 -o /dev/null "$HEALTH_URL" 2>/dev/null; then ANSWERS=1; break; fi
  sleep 1
done

if [[ -n "$ANSWERS" ]]; then
  success "Zveltio ${ZVELTIO_VERSION} is running"
else
  error "Zveltio does not answer at ${HEALTH_URL} after the update."
  error "Check logs: journalctl -u zveltio -n 50"
  error "Rollback:   cp -r ${BACKUP_DIR}/. ${ZVELTIO_DIR}/ && systemctl start zveltio"
  exit 1
fi

header "Update complete: ${CURRENT_VERSION} → ${ZVELTIO_VERSION}"
echo -e "  Logs:     journalctl -u zveltio -f"
echo -e "  Backup:   ${BACKUP_DIR}"
echo ""
