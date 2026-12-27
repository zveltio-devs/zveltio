#!/usr/bin/env bash
# =============================================================================
# Zveltio — a daily encrypted copy of a native install, off the server
#
#   sudo bash /opt/zveltio/offsite-backup.sh setup      # once: where to, then the first copy
#   sudo bash /opt/zveltio/offsite-backup.sh status     # what is there, and the next run
#   sudo bash /opt/zveltio/offsite-backup.sh run        # one copy now
#   sudo bash /opt/zveltio/offsite-backup.sh restore DIR [SNAPSHOT]   # default: latest
#
# What it copies: the storage directory (uploaded files, and the engine's own
# database backups in .backups), the extensions and the installed version. NOT
# .env: whoever holds the copy must not also hold the keys of the encrypted
# fields. Keep .env and the copy's password yourself, apart from it.
#
# restic does the copy: encrypted before it leaves, only what changed is sent,
# old copies expire. RESTIC_REPOSITORY takes any address restic does.
# setup and restore ask for what the environment does not give:
#   RESTIC_REPOSITORY      s3:https://<endpoint>/<bucket>[/<folder>]
#   AWS_ACCESS_KEY_ID      for an s3: address
#   AWS_SECRET_ACCESS_KEY
#   AWS_DEFAULT_REGION     only if the provider wants one
#   RESTIC_PASSWORD        setup makes one when there is none
#   OFFSITE_KEEP           default: --keep-daily 7 --keep-weekly 5 --keep-monthly 12
#   OFFSITE_MAX_AGE_HOURS  default: 26. An older newest database backup is a failure.
#
# Runbook: docs/platform/disaster-recovery.md, Scenario B2.
# =============================================================================
set -euo pipefail

ZVELTIO_DIR="${ZVELTIO_DIR:-/opt/zveltio}"
CONF=/etc/zveltio/offsite.env
SETTINGS=(RESTIC_REPOSITORY AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION
  RESTIC_PASSWORD OFFSITE_KEEP OFFSITE_MAX_AGE_HOURS)

STORAGE="" BACKUPS="" # set at the end, from the engine's .env

info() { echo "[offsite] $*"; }
die() { echo "[offsite] ERROR: $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root: sudo bash $0 $*"

# A value of the engine's .env, read as text: nothing in it is executed.
engine_env() {
  [[ -f "${ZVELTIO_DIR}/.env" ]] || return 0 # restore, on a server still empty
  sed -nE "s/^$1=//p" "${ZVELTIO_DIR}/.env" | tail -1 | sed -E "s/^([\"'])(.*)\1$/\2/"
}

# The settings: the environment's, else the ones setup saved.
load_settings() {
  local name
  if [[ -f "$CONF" ]]; then
    local -A given=()
    for name in "${SETTINGS[@]}"; do [[ -n "${!name:-}" ]] && given[$name]="${!name}"; done
    # shellcheck disable=SC1090 # written by setup, root's, 0600
    . "$CONF"
    for name in "${!given[@]}"; do printf -v "$name" '%s' "${given[$name]}"; done
  fi
  for name in "${SETTINGS[@]}"; do [[ -n "${!name:-}" ]] && export "${name?}"; done
  return 0
}

# ask NAME "question" [secret]
ask() {
  local value=""
  [[ -n "${!1:-}" ]] && return 0
  { : < /dev/tty; } 2>/dev/null || die "$1 is not set, and there is no terminal to ask on."
  if [[ "${3:-}" == secret ]]; then
    read -rsp "$2: " value < /dev/tty; echo
  else
    read -rp "$2: " value < /dev/tty
  fi
  [[ -n "$value" ]] || die "$1 is needed."
  export "$1=$value"
}

ask_where() {
  ask RESTIC_REPOSITORY "Where to (s3:https://<endpoint>/<bucket>)"
  if [[ "$RESTIC_REPOSITORY" == s3:* ]]; then
    ask AWS_ACCESS_KEY_ID "Access key"
    ask AWS_SECRET_ACCESS_KEY "Secret key" secret
  fi
}

need_restic() {
  command -v restic &>/dev/null && return 0
  info "Installing restic"
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq restic >/dev/null
}

need_setup() {
  load_settings
  [[ -n "${RESTIC_REPOSITORY:-}" && -n "${RESTIC_PASSWORD:-}" ]] || die "not set up: run '$0 setup' first."
}

# The files are copied as they are; the database only as its last backup. An
# old or cut one would make this copy look good and restore badly. Prints the
# newest whole archive of the last day, or nothing.
newest_backup() {
  local found
  [[ -d "$BACKUPS" ]] || return 0
  while IFS= read -r found; do
    if gzip -t "$found" 2>/dev/null; then echo "$found"; return 0; fi
  done < <(find "$BACKUPS" -maxdepth 1 -name '*.sql.gz' -mmin "-$(( ${OFFSITE_MAX_AGE_HOURS:-26} * 60 ))" -printf '%T@ %p\n' \
    | sort -rn | cut -d' ' -f2-)
}

cmd_setup() {
  [[ -f "${ZVELTIO_DIR}/.env" && -x "${ZVELTIO_DIR}/zveltio" ]] \
    || die "no native Zveltio install in ${ZVELTIO_DIR}."
  # Copying SeaweedFS's volumes while it writes them gives a copy that may not open.
  if [[ "$(engine_env STORAGE_DRIVER)" == s3 ]]; then
    [[ "$(engine_env S3_ENDPOINT)" == http://127.0.0.1:* ]] \
      && die "uploaded files are in the SeaweedFS of this server, which this copy cannot take."
    info "Uploaded files are in an S3 bucket, not on this server: this copy has the database and"
    info "the extensions only. Turn on versioning, or a copy of its own, for that bucket."
  fi

  load_settings
  [[ -n "$(newest_backup)" ]] \
    || die "no database backup of the last day yet. In Studio, Backups: take one, then run this again."
  need_restic
  ask_where
  local made="" said code=0
  if [[ -z "${RESTIC_PASSWORD:-}" ]]; then
    RESTIC_PASSWORD="$(openssl rand -hex 24)"; export RESTIC_PASSWORD; made=1
  fi
  # restic tries again for a quarter of an hour when nobody answers.
  said="$(timeout 40 restic cat config 2>&1 >/dev/null)" || code=$?
  [[ $code -ne 124 ]] || die "cannot open ${RESTIC_REPOSITORY} (does the bucket exist?): $(head -1 <<< "$said")"
  if [[ $code -ne 0 ]]; then
    timeout 40 restic init >/dev/null || die "cannot use ${RESTIC_REPOSITORY}. If it already holds a copy, give its RESTIC_PASSWORD."
    info "New copy started in ${RESTIC_REPOSITORY}"
  fi

  install -d -m 0755 /etc/zveltio
  local name tmp
  tmp="$(mktemp /etc/zveltio/offsite.XXXXXX)" # 0600
  for name in "${SETTINGS[@]}"; do
    [[ -n "${!name:-}" ]] && printf '%s=%q\n' "$name" "${!name}" >> "$tmp"
  done
  mv "$tmp" "$CONF"

  # The daily backup of a new instance runs at two, on this same clock.
  # Persistent: a server that was off then copies when it starts.
  cat > /etc/systemd/system/zveltio-offsite.timer << UNIT
[Unit]
Description=Daily copy of Zveltio off this server

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  cat > /etc/systemd/system/zveltio-offsite.service << UNIT
[Unit]
Description=Copy Zveltio off this server
Wants=network-online.target
After=network-online.target
OnFailure=zveltio-offsite-alert@failed.service

[Service]
Type=oneshot
Environment=ZVELTIO_DIR=${ZVELTIO_DIR} RESTIC_CACHE_DIR=/var/cache/zveltio-offsite
CacheDirectory=zveltio-offsite
CacheDirectoryMode=0700
ExecStart=/bin/bash ${ZVELTIO_DIR}/offsite-backup.sh run
TimeoutStartSec=12h
Nice=10
IOSchedulingClass=idle
UNIT
  # The engine's own account and environment, so it finds the mail server of
  # Settings and the addresses of the backup schedules.
  cat > /etc/systemd/system/zveltio-offsite-alert@.service << UNIT
[Unit]
Description=Mail about the copy off this server (%i)

[Service]
Type=oneshot
User=zveltio
WorkingDirectory=${ZVELTIO_DIR}
EnvironmentFile=${ZVELTIO_DIR}/.env
EnvironmentFile=-/run/zveltio/env.kms
ExecStart=${ZVELTIO_DIR}/zveltio backup-alert %i
UNIT
  systemctl daemon-reload
  systemctl enable --now zveltio-offsite.timer >/dev/null 2>&1

  if [[ -n "$made" ]]; then
    echo
    echo "  The password of the copy:  ${RESTIC_PASSWORD}"
    echo
    echo "  Without it the copy cannot be opened, by anyone. Keep it with ${ZVELTIO_DIR}/.env,"
    echo "  somewhere that is neither this server nor ${RESTIC_REPOSITORY}."
    echo
  fi

  info "First copy"
  systemctl start zveltio-offsite.service \
    || die "the first copy failed: journalctl -u zveltio-offsite -n 30"
  if systemctl start zveltio-offsite-alert@test.service; then
    info "A test mail was sent to the addresses of the backup schedules."
  else
    info "WARNING: no mail could be sent, so a failed copy would go unnoticed. Set the mail"
    info "server in Settings, then: systemctl start zveltio-offsite-alert@test"
  fi
  info "Done. It runs every day; '$0 status' shows the copies."
}

cmd_run() {
  need_setup
  cd "$ZVELTIO_DIR"
  local newest
  newest="$(newest_backup)"

  # Relative names, so a restore gives DIR/storage and not DIR/opt/zveltio/storage.
  local paths=(extensions "${STORAGE#"${ZVELTIO_DIR}"/}")
  [[ -f .version ]] && paths+=(.version)
  if [[ "$BACKUPS" != "$STORAGE"/* && -d "$BACKUPS" ]]; then paths+=("${BACKUPS#"${ZVELTIO_DIR}"/}"); fi

  restic unlock --quiet # only locks whose process is gone
  # 3 = some files could not be read, such as one deleted meanwhile: once more.
  local code=0
  restic backup --quiet --tag zveltio "${paths[@]}" || code=$?
  if [[ $code -eq 3 ]]; then
    code=0; restic backup --quiet --tag zveltio "${paths[@]}" || code=$?
  fi
  [[ $code -eq 0 ]] || die "restic backup failed (exit ${code})."

  # The files went even so; the run still fails, and nothing old expires.
  [[ -n "$newest" ]] || die "no complete database backup of the last ${OFFSITE_MAX_AGE_HOURS:-26} hours in ${BACKUPS}: see Backup in Studio."

  local keep
  read -ra keep <<< "${OFFSITE_KEEP:---keep-daily 7 --keep-weekly 5 --keep-monthly 12}"
  restic forget --quiet --tag zveltio --group-by '' "${keep[@]}" --prune
  # Reads back a random hundredth of what is there.
  restic check --quiet --read-data-subset=1%
  info "Copied, with the database backup $(basename "$newest")"
}

cmd_status() {
  need_setup
  restic snapshots --tag zveltio
  systemctl list-timers --no-pager zveltio-offsite.timer
}

cmd_restore() {
  local target="${1:-}" snapshot="${2:-latest}"
  [[ -n "$target" ]] || die "restore where? $0 restore DIR [SNAPSHOT]"
  [[ -z "$(ls -A "$target" 2>/dev/null)" ]] || die "${target} is not empty."
  need_restic
  load_settings
  ask_where
  ask RESTIC_PASSWORD "Password of the copy" secret
  install -d -m 0700 "$target"
  restic restore "$snapshot" --tag zveltio --target "$target"
  info "In ${target}. Put your .env beside it and go on with Scenario B2 of the runbook."
}

STORAGE="$(engine_env STORAGE_LOCAL_DIR)"; STORAGE="${STORAGE:-${ZVELTIO_DIR}/storage}"
BACKUPS="$(engine_env BACKUP_DIR)"; BACKUPS="${BACKUPS:-${STORAGE}/.backups}"

case "${1:-}" in
  setup) cmd_setup ;;
  run) cmd_run ;;
  status) cmd_status ;;
  restore) cmd_restore "${2:-}" "${3:-}" ;;
  *) sed -n '5,8p' "$0" | sed 's/^# *//'; exit 1 ;;
esac
