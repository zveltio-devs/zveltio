#!/usr/bin/env bash
# Jobs in the shipped image (ADR 0022, ADR 0023, ADR 0062 d6). A job runs where
# production runs it — the image's own `zveltio ext-runner`, started as the
# entrypoint starts it — as a fresh Bun process of the image's binary, under an
# extension's uid, the socket ban (a seccomp filter more than the container's)
# and Landlock, read from outside while the job is held. The job answers its
# host call and is refused the network and every file. Run on amd64 and arm64:
# the loader's syscall numbers and the musl libraries it allows are per image.
#
#   bash packages/engine/scripts/job-image.sh <image>
set -euo pipefail

ENGINE="$(cd "$(dirname "$0")/.." && pwd)"
IMG="${1:?usage: job-image.sh <image>}"

docker run --rm -i --user 0:0 --entrypoint sh -v "$ENGINE:/e:ro" "$IMG" -s <<'EOF2'
set -eu
sock=/run/zveltio-ext/runner.sock
env -i PATH="$PATH" NODE_ENV=production ZVELTIO_ENGINE_UID=100 ZVELTIO_EXT_RUNNER_SOCKET="$sock" \
  ZVELTIO_EXT_RUNNER_UID_BASE=200000 \
  setpriv --inh-caps=-all --bounding-set=-all,+setuid,+setgid,+kill -- zveltio ext-runner &
i=0
while [ ! -S "$sock" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
[ -S "$sock" ] || { echo "the image's runner is not listening"; exit 1; }
cat > /tmp/job.ts <<'JOB'
import { runJobProcess } from '/e/src/lib/extensions/job-runner.ts';
const src = `export default { j: async (input, host) => {
  const refused = async (what, f) => {
    try { await f(); } catch (e) { if (/EACCES|Unable to connect|FailedToOpenSocket/.test(String(e.code) + e.message)) return; throw e; }
    throw new Error('the job reached ' + what);
  };
  await refused('the network', () => fetch('http://1.1.1.1/'));
  await refused('a file', async () => (await import('node:fs')).readFileSync('/etc/passwd'));
  if (await host.collections.read('c', '1') !== input.n + 1) throw new Error('host call lost');
  await new Promise((r) => setTimeout(r, 3000));
} };`;
await runJobProcess({
  extName: 'acme/job-image', code: new TextEncoder().encode(src), job: 'j',
  input: { n: 1 }, timezone: 'UTC', memoryMb: 64, timeoutSeconds: 20, call: async () => 2,
});
console.log('job ran on the runner');
JOB
cd /tmp
# As the engine: uid 100, the transport production defaults to.
setpriv --reuid=100 --regid=101 --clear-groups --no-new-privs -- \
  env -i PATH="$PATH" NODE_ENV=production ZVELTIO_EXT_RUNNER_SOCKET="$sock" bun /tmp/job.ts &
job=$!
st=
for _ in $(seq 1 40); do
  sleep 0.25
  # The job's Bun: its argv is the bootstrap, after the loader exec'd it.
  st=$(for p in /proc/[0-9]*; do tr '\0' ' ' <"$p/cmdline" 2>/dev/null | grep -q 'stdin closed: the engine ended the run' && cat "$p/status"; done; true)
  [ -n "$st" ] && break
done
wait "$job"
uid=$(echo "$st" | awk '/^Uid:/{print $2; exit}')
[ -n "$uid" ] && [ "$uid" -ge 200000 ] || { echo "the job ran as uid ${uid:-?}, not an extension's"; exit 1; }
# Docker's own profile shows `Seccomp: 2` for every process: the ban is one
# filter more than this shell has (two: the runner's and the job's loader).
base=$(awk '/^Seccomp_filters:/{print $2}' /proc/self/status)
jf=$(echo "$st" | awk '/^Seccomp_filters:/{print $2; exit}')
[ -n "$jf" ] && [ -n "$base" ] && [ "$jf" -gt "$base" ] \
  || { echo "the job ran without the socket ban (filters ${jf:-?}, container ${base:-?})"; exit 1; }
echo "job ran as uid $uid under the socket ban ($jf seccomp filters, container $base) and Landlock"
EOF2
