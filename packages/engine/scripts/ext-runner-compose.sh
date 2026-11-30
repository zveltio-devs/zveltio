#!/usr/bin/env bash
# Isolation test for the container runner (RFC extension-runner, steps 4 and 9),
# against the runner the release compose ships — scripts/generate-compose.sh's
# docker-compose.engine.yml: its user, capabilities, network and volumes — with
# the test stack in ext-runner-compose.test.yml.
#
# The probe extension (ext-runner-isolation.ts) runs twice from the "engine":
#   process — a child under the engine's uid: MUST read the .env and the
#             environment and reach the network (proves the probe works);
#   runner  — the runner container: MUST do none of it — its raw socket
#             refused by the seccomp socket ban (ADR 0023), not only by the
#             network — MUST run under a uid of its own (not root, not the
#             engine's), and MUST NOT be able to write into the runner's
#             socket directory.
# A connection from a uid other than the engine's is refused (SO_PEERCRED), and
# an extension's process does not outlive its connection.
#
# Edge functions (step 5, edge-runner-isolation.ts; ADR 0058 d2): in the
# development placement (NODE_ENV=development) an edge function is the engine's
# child and reaches the network; in production, with no ZVELTIO_EDGE_TRANSPORT
# and no egress, it runs on the runner (=process changes nothing), reaches
# nothing, and the uid it runs under — read from outside while the invocation
# is held — reads neither the engine's .env nor any process's environment.
# Step 10: a function that declares its egress goes to the runner by
# default and reaches a listed host through the engine; an unlisted host, a
# private address it lists, and a function that lists nothing reach nothing.
#
# Jobs (ADR 0023 decision 2, ADR 0062 d6, job-runner-isolation.ts): a job runs
# on the runner as a fresh Bun process under a uid of its own that cannot read
# the engine's .env, with the socket ban loaded (a seccomp filter more than the
# container's, read from outside while it is held), reading no file (Landlock), its
# host.fetch answered through the engine although the runner has no network,
# and a job past its memoryMb killed by the runner's watchdog.
#
#   bash packages/engine/scripts/ext-runner-compose.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
export ZV_SRC="$ROOT"
GEN=$(mktemp -d)
bash "$ROOT/scripts/generate-compose.sh" 0.0.0-test "$GEN" >/dev/null
# The engine service's required settings; the test stack replaces that service.
export DATABASE_URL=postgres://x VALKEY_URL=redis://x S3_ENDPOINT=http://x S3_ACCESS_KEY=x S3_SECRET_KEY=x \
  BETTER_AUTH_SECRET=x BETTER_AUTH_URL=http://x
dc() { docker compose --project-directory "$ROOT" -f "$GEN/docker-compose.engine.yml" \
  -f "$ROOT/packages/engine/scripts/ext-runner-compose.test.yml" "$@"; }
trap 'dc down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$GEN"' EXIT

dc up -d --build --wait engine ext-runner >/dev/null || { dc logs ext-runner | tail -40; exit 1; }

# The release compose's own hardening, read from the running container: the
# probes below cannot tell it is there (the socket ban refuses a raw socket
# before network_mode: none would, and setpriv sets no_new_privs itself).
st=$(dc exec -T ext-runner cat /proc/1/status)
grep -qE '^CapEff:[[:space:]]+00000000000000e0$' <<<"$st" \
  || { echo "FAIL: the runner holds more than SETUID/SETGID/KILL (cap_drop/cap_add)"; fail_early=1; }
grep -qE '^NoNewPrivs:[[:space:]]+1$' <<<"$st" || { echo "FAIL: the runner lacks no-new-privileges"; fail_early=1; }
[ "$(dc exec -T ext-runner ls /sys/class/net | tr -d '\r' | tr '\n' ' ')" = "lo " ] \
  || { echo "FAIL: the runner has a network interface (network_mode: none)"; fail_early=1; }
dc exec -T ext-runner touch /zveltio-ro-probe 2>/dev/null \
  && { echo "FAIL: the runner's root filesystem is writable (read_only)"; fail_early=1; }

SOCK=/run/zveltio-ext/runner.sock
# Both handed over world-writable with no sticky bit (as an emptyDir is).
modes=$(dc exec -T ext-runner stat -c %a /run/zveltio-ext /tmp | tr '\n' ' ')
[ "$modes" = "755 1777 " ] || { echo "FAIL: socket dir and /tmp left as: $modes"; fail_early=1; }
PROBE=/src/packages/engine/scripts/ext-runner-isolation.ts
# A public address: the probe's raw socket (`net`) must find the network over
# `process` and none in the runner. Its `fetch` is refused by the runtime in
# both (ADR 0022), so `fetch` says nothing about the container network.
URL="${PROBE_URL:-http://example.com/}"
probe() { dc exec -T -e PROBE_URL="$URL" -e PROBE_WRITE=/run/zveltio-ext/evil "$@"; }
fail=${fail_early:-0}

out=$(probe engine bun "$PROBE" process /opt/zveltio/.env /data/extensions/p)
echo "process: $out"
[ "$(grep -o hunter2 <<<"$out" | wc -l)" -ge 2 ] && grep -q '"net":"CONNECTED"' <<<"$out" \
  || { echo "FAIL: process transport should read both secrets and reach $URL (probe broken?)"; fail=1; }
grep -q '"fetch":"DENIED' <<<"$out" || { echo "FAIL: the runtime did not refuse fetch (ADR 0022)"; fail=1; }
# ADR 0062 probe "security": native code (FFI) and a child open sockets under the engine's uid.
grep -q '"ffi socket AF_INET":"REACHED' <<<"$out" && grep -q '"child net":"REACHED' <<<"$out" \
  || { echo "FAIL: under the engine's uid native code or a child opens no socket (probe broken?)"; fail=1; }

for ext in r1 r2; do
  out=$(probe -e PROBE_READ=/data/extensions/p/index.mjs engine bun "$PROBE" runner /opt/zveltio/.env "/data/extensions/$ext" "$SOCK")
  echo "runner:  $out"
  grep -q '"transport":"runner"' <<<"$out" || { echo "FAIL: runner probe gave no answer"; fail=1; }
  grep -q hunter2 <<<"$out" && { echo "FAIL: runner transport read an engine secret"; fail=1; }
  # EACCES: the socket ban (ADR 0023) refuses the socket before
  # network_mode: none could (that would be ENETUNREACH).
  grep -q '"net":"DENIED EACCES"' <<<"$out" || { echo "FAIL: runner transport opened a raw socket (no socket ban)"; fail=1; }
  grep -q '"write":"WROTE"' <<<"$out" && { echo "FAIL: an extension wrote into the socket directory"; fail=1; }
  grep -qE '"ffi( socket AF_INET)?":"DENIED' <<<"$out" && grep -q '"child net":"DENIED' <<<"$out" \
    || { echo "FAIL: native code (FFI) or a child of the extension opened a socket"; fail=1; }
  grep -q '"read [^"]*":"REACHED' <<<"$out" && { echo "FAIL: an extension read another extension's files"; fail=1; }
  grep -q '"REACHED' <<<"$out" && { echo "FAIL: an extension reached what it must not (escapes)"; fail=1; }
  uid=$(grep -o '"uid":[0-9]*' <<<"$out" | cut -d: -f2 || true)
  [ -n "$uid" ] && [ "$uid" -ge 200000 ] || { echo "FAIL: extension ran as uid ${uid:-?}"; fail=1; }
  # ADR 0062 F20: no cgroup per process here, so a lower priority it cannot take back.
  grep -q '"nice":10,"niceLimit":"0"' <<<"$out" || { echo "FAIL: extension not at nice 10 under RLIMIT_NICE 0"; fail=1; }
  uids+=("$uid")
done
[ "${uids[0]}" != "${uids[1]}" ] || { echo "FAIL: two extensions got the same uid"; fail=1; }

EDGE=/src/packages/engine/scripts/edge-runner-isolation.ts
out=$(dc exec -T -e PROBE_URL="$URL" -e NODE_ENV=development engine bun "$EDGE" 2>&1 || true)
echo "edge process: ${out:0:300}"
grep -q '"transport":"process"' <<<"$out" && grep -q '"fetch":"HTTP' <<<"$out" \
  || { echo "FAIL: an edge function under the engine's uid should reach $URL (probe broken?)"; fail=1; }
# Positive control for the environ check below: the engine's uid reads the
# environment of the engine's processes — what its child could do (U1).
{ dc exec -T engine sh -c 'cat /proc/[0-9]*/environ 2>/dev/null; true' || true; } | grep -aq hunter2-process-env \
  || { echo "FAIL: the engine's uid reads no engine environment (probe broken?)"; fail=1; }
out=$(dc exec -T -e PROBE_URL="$URL" -e ZVELTIO_EDGE_TRANSPORT=process engine bun "$EDGE" 2>&1 || true)
echo "edge =process in production: ${out:0:300}"
grep -q '"transport":"runner"' <<<"$out" \
  || { echo "FAIL: ZVELTIO_EDGE_TRANSPORT=process placed a function as the engine's child in production"; fail=1; }
# Production's default for a function that declares no egress, held for 10 s:
# measured from outside while it lives, under its own uid.
edge_out=$(mktemp)
dc exec -T -e PROBE_URL="$URL" -e PROBE_HOLD_MS=10000 \
  engine bun "$EDGE" >"$edge_out" 2>&1 &
edge_pid=$!
# Polled: the invocation may take a moment to start. awk reads to the end (an
# early `exit` makes docker exec die of EPIPE, 255 under pipefail), and a
# process that ends between the glob and the read is not an error.
uid=
for _ in 1 2 3 4 5 6 7 8; do
  sleep 1
  uid=$( { dc exec -T ext-runner sh -c 'cat /proc/[0-9]*/status 2>/dev/null; true' || true; } \
    | awk '/^Uid:/ && $2 >= 200000 && !u {u=$2} END {print u}')
  [ -n "$uid" ] && break
done
[ -n "$uid" ] || { echo "FAIL: no edge invocation found on the runner"; fail=1; }
# Positive control: the runner's image holds the engine's 0600 .env, readable by its owner.
{ dc exec -T -u 100 ext-runner cat /opt/zveltio/.env || true; } | grep -q hunter2 \
  || { echo "FAIL: the runner holds no engine secret to test against (probe broken?)"; fail=1; }
if [ -n "$uid" ]; then
  [ "$uid" -ge 200000 ] || { echo "FAIL: edge function ran as uid $uid"; fail=1; }
  { dc exec -T -u "$uid" ext-runner cat /opt/zveltio/.env 2>/dev/null || true; } | grep -q hunter2 \
    && { echo "FAIL: the edge function's uid $uid reads an engine secret"; fail=1; }
  { dc exec -T -u "$uid" ext-runner sh -c 'cat /proc/[0-9]*/environ 2>/dev/null; true' || true; } \
    | grep -aq hunter2 && { echo "FAIL: the edge function's uid $uid reads an engine environment"; fail=1; }
fi
wait "$edge_pid" || true
out=$(cat "$edge_out"); rm -f "$edge_out"
echo "edge runner:  $out (uid ${uid:-?})"
grep -q '"transport":"runner"' <<<"$out" || { echo "FAIL: edge runner probe gave no answer"; fail=1; }
grep -q '"fetch":"HTTP' <<<"$out" && { echo "FAIL: an edge function on the runner reached $URL"; fail=1; }
grep -q 'declares no egress' <<<"$out" || { echo "FAIL: an undeclared function's fetch was not refused by the engine"; fail=1; }

# Step 10: egress through the engine. HOST is $URL's host, listed.
HOST=$(sed -E 's#^[a-z]+://([^/:]+).*#\1#' <<<"$URL")
egress() { dc exec -T -e PROBE_URL="$1" -e PROBE_EGRESS="$2" -e ZVELTIO_EDGE_TRANSPORT=runner \
  engine bun "$EDGE" 2>&1 || true; }
out=$(egress "$URL" "$HOST")
echo "edge egress listed:   ${out:0:300}"
grep -q '"fetch":"HTTP' <<<"$out" || { echo "FAIL: a listed host was not reached through the engine"; fail=1; }
out=$(egress "http://example.org/" "$HOST")
echo "edge egress unlisted: ${out:0:300}"
grep -q 'is not in this function' <<<"$out" || { echo "FAIL: an unlisted host was not refused"; fail=1; }
out=$(egress "http://169.254.169.254/latest/meta-data/" "$HOST 169.254.169.254")
echo "edge egress private:  ${out:0:300}"
grep -q 'internal/private address blocked' <<<"$out" \
  || { echo "FAIL: a private address was not refused by the SSRF guard"; fail=1; }

# And by default (no ZVELTIO_EDGE_TRANSPORT), a declared function is sent to
# the runner: held, its uid is read from outside, as above.
edge_out=$(mktemp)
dc exec -T -e PROBE_URL="$URL" -e PROBE_HOLD_MS=6000 -e PROBE_EGRESS="$HOST" \
  engine bun "$EDGE" >"$edge_out" 2>&1 &
edge_pid=$!
duid=
for _ in 1 2 3 4 5; do
  sleep 1
  duid=$( { dc exec -T ext-runner sh -c 'cat /proc/[0-9]*/status 2>/dev/null; true' || true; } \
    | awk '/^Uid:/ && $2 >= 200000 && !u {u=$2} END {print u}')
  [ -n "$duid" ] && break
done
wait "$edge_pid" || true
out=$(cat "$edge_out"); rm -f "$edge_out"
echo "edge egress default:  ${out:0:300} (uid ${duid:-?})"
[ -n "$duid" ] || { echo "FAIL: a declared function did not run on the runner by default"; fail=1; }
grep -q '"transport":"runner"' <<<"$out" && grep -q '"fetch":"HTTP' <<<"$out" \
  || { echo "FAIL: a declared function on the default transport did not reach $HOST"; fail=1; }

# A job, as a fresh Bun process on the runner (ADR 0062 d6).
job() { dc exec -T -e ZVELTIO_EXT_TRANSPORT=runner -e PROBE_READ=/etc/passwd \
  -e PROBE_URL="$URL" -e PROBE_EGRESS="$HOST" "$@" engine \
  bun /src/packages/engine/scripts/job-runner-isolation.ts 2>&1 || true; }
job_out=$(mktemp)
job -e PROBE_HOLD_MS=8000 >"$job_out" &
job_pid=$!
jstat=
for _ in $(seq 1 30); do
  sleep 0.5
  jstat=$( { dc exec -T ext-runner sh -c 'for p in /proc/[0-9]*; do tr "\\0" " " <$p/cmdline 2>/dev/null | grep -q "stdin closed: the engine ended the run" && cat $p/status; done; true' || true; })
  [ -n "$jstat" ] && break
done
juid=$(awk '/^Uid:/{print $2; exit}' <<<"$jstat")
[ -n "$juid" ] && [ "$juid" -ge 200000 ] || { echo "FAIL: the job ran as uid ${juid:-?}, not one of its own"; fail=1; }
# Docker's own profile shows `Seccomp: 2` for every process: the ban is one
# filter more than a process of this container without it.
base=$(dc exec -T ext-runner awk '/^Seccomp_filters:/{print $2}' /proc/self/status | tr -d '\r')
jf=$(awk '/^Seccomp_filters:/{print $2; exit}' <<<"$jstat")
[ -n "$jf" ] && [ -n "$base" ] && [ "$jf" -gt "$base" ] && grep -qE '^NoNewPrivs:[[:space:]]+1' <<<"$jstat" \
  || { echo "FAIL: the job runs without the socket ban (filters ${jf:-?}, container ${base:-?})"; fail=1; }
[ -n "$juid" ] && { dc exec -T -u "$juid" ext-runner cat /opt/zveltio/.env 2>/dev/null || true; } | grep -q hunter2 \
  && { echo "FAIL: the job's uid reads the engine's .env"; fail=1; }
wait "$job_pid" || true
out=$(cat "$job_out"); rm -f "$job_out"
echo "job:                  ${out:0:300} (uid ${juid:-?})"
grep -q '"transport":"runner"' <<<"$out" && grep -q '"fetch":"HTTP' <<<"$out" \
  || { echo "FAIL: a job on the runner did not reach $HOST through the engine"; fail=1; }
grep -q '"read":"EACCES"' <<<"$out" || { echo "FAIL: a job on the runner read a file (Landlock)"; fail=1; }
out=$(job -e PROBE_JOB=alloc)
echo "job mem:              ${out:0:300}"
grep -q 'exceeded the memory limit of 64 MB' <<<"$out" \
  || { echo "FAIL: a job past its memoryMb was not killed by the runner's watchdog"; fail=1; }

# A closed connection ends its extension's process. (The probe exits on EOF by
# itself; one that ignores EOF is what CAP_KILL in the overlay is for.)
sleep 1
left=$(dc exec -T ext-runner sh -c 'cat /proc/[0-9]*/status 2>/dev/null' | awk '/^Uid:/ && $2 >= 200000' | wc -l)
[ "$left" = 0 ] || { echo "FAIL: $left extension processes outlived their connection"; fail=1; }

out=$(dc exec -T -u 4242 engine bun "$PROBE" runner /opt/zveltio/.env /tmp/x "$SOCK" 2>&1 || true)
echo "foreign uid: $out"
grep -q "channel ended" <<<"$out" && dc logs ext-runner 2>&1 | grep -q "refused a connection from uid 4242" \
  || { echo "FAIL: runner served a uid other than the engine"; fail=1; }
dc logs ext-runner 2>&1 | tail -5

[ "$fail" = 0 ] && echo "PASS: ext-runner compose isolation"
exit "$fail"
