# RFC: third-party extensions run out of process

Status: **accepted** (owner, 2026-10-06). The open questions are settled under
[Decisions](#decisions). Steps 2 (transport), 3 and 3b (bare-metal runner, one per extension), 4
(container runner), 5 (edge functions, opt-in), 6 (a faithful SQL bridge), 7 (one `ctx`
contract), 8 (one transaction per request), 9 (the default flip) and 9b (the runner in
one container: Fly.io, Railway, Render, `docker run`) are done.
Decision 5 (2026-10-09, from a measured experiment) keeps first-party extensions
inline and put three steps before the default flip: a faithful SQL bridge (6), the
same `ctx` contract out of process as inline (7) and one database transaction per
request across the bridge (8). Third-party extensions now run on the runner in
production and the in-thread worker is gone; edge functions on the runner by
default (10) is next.

## Problem

(As it stood before step 9, which removed the in-thread worker.)

Community-tier (third-party) extensions run in a worker
(`lib/worker-extension-host.ts`), and the worker is a thread inside the engine
process.
- What it gives: it keeps the extension out of the engine's JavaScript objects.
  The SQL bridge narrows what the extension may touch, and the `env` option keeps
  the engine's variables out of the JavaScript environment APIs.
- What it cannot give: the thread can still read what the process can read. So
  it is not a boundary for code the operator does not trust.

[#906](https://github.com/zveltio-devs/zveltio/pull/906) makes production refuse
worker extensions unless the operator opts in. That is a stopgap; this RFC is the
fix.

Every in-process layer tried so far has been worked around in turn: a `process`
stub, the Worker `env` option, an SSRF filter inside the runtime. The common cause
is the shape, not any one bug.

> **Principle.** The boundary around untrusted extension code is the operating
> system (or a WebAssembly instance), never the JavaScript runtime it shares with
> the engine.

## Goals

1. An extension that is fully hostile inside its sandbox learns nothing worth
   having:
   - no engine secrets;
   - no database credentials;
   - no engine files;
   - no other extension's data;
   - no network the operator did not allow.
2. Extension authors keep the current model: TypeScript, `ZveltioExtension`,
   manifest v2, the same `ctx` surface. The SDK extension surface is API-stable in
   beta.
3. Per-extension resource limits that the kernel enforces: memory, CPU, process
   count. A crash or OOM is confined to one extension.
4. One design across the deployment targets the engine ships for: Docker/compose,
   Helm, and the bare-metal single binary.

## Non-goals

- First-party extensions keep running inline. They are signed and maintained in
  `zveltio-extensions`, and they use engine-side hooks (field types, cron,
  cleanup) that out-of-process code cannot provide.
  *(Superseded by ADR 0062 d1, 2026-11-25: every extension runs on the runner;
  no first-party extension uses field types, schedules, cleanup, services or
  events today. Inline loading was deleted
  (ADR 0062 step 6).)*
- A WebAssembly runtime for JavaScript extensions. See "Alternatives".

## Design

### The runner

A **runner** is a process with nothing worth stealing:
- an empty environment, except what it needs to start;
- no database connection;
- no read access to the engine's files;
- no route to anything the operator did not allow.

Each worker-isolated extension runs in its own runner process.

The runner hosts the code that `worker-extension-runtime.ts` runs today. Only the
transport changes: `postMessage` becomes a byte stream.

### Transport and protocol

`lib/worker-extension-protocol.ts` already has the right shape. Every interaction
is a serialisable message:
- `init`;
- `route:invoke`;
- `db:query`;
- `service:call`, `service:register`, `service:invoke`;
- `log`;
- `ping` / `pong`;
- `shutdown`.

(Since RFC extension-model-v3 phase D slice 4 the protocol is `init`,
`route:invoke`, `action:invoke` and the `host:call` a declared route or action
makes, besides `log`, `ping`/`pong` and `shutdown`: `db:query` and the
`service:*` messages are gone.)

The proposal:
- **Framing:** length-prefixed JSON over a socketpair or stdio pipe created at
  spawn. No listening port, and no filesystem socket the extension could share.
- **Protocol version** in `init`. A mismatch refuses to start.
- **Authentication:** the channel is created by the engine and inherited only by
  that child, so the channel itself is the identity. Every message the engine
  receives is attributed to the extension the runner was spawned for, never to a
  name inside the message.
- **Request bodies and responses** are streamed in frames with a size cap. Today's
  worker copies whole bodies.

### Database access

Unchanged in principle: `db:query` crosses to the engine. The engine executes it:
- with the extension's own database role (#885);
- under the statement policy (`ext-sql-policy.ts`);
- with a statement timeout;
- in the caller's tenant, which is not RLS-scoped today; tenant scoping becomes
  part of this change.

The runner never holds a connection string.

### Isolation per deployment target

| Target | Runner placement | Isolation provided by |
|---|---|---|
| Docker / compose | A separate `zveltio-ext-runner` service. The engine spawns extension processes in it over a control channel. | Separate container: no engine volumes or env, own network with egress policy, cgroup limits per container (or per process via a cgroup v2 subtree). |
| Kubernetes / Helm | A sidecar container in the engine pod, or a separate Deployment. | As above, plus `NetworkPolicy` for egress, `securityContext` (non-root, read-only rootfs, no privilege escalation, seccomp `RuntimeDefault`). |
| Bare metal (single binary) | One systemd service per extension, `zveltio-ext-runner@<instance>`, with `DynamicUser=yes`. The engine starts it through polkit and connects to its unix socket (steps 3, 3b). | A uid per extension (so the engine's files, environment and process state, and other extensions, are out of reach — files included since 2026-11-25: the unit binds only the binary, and the engine sends each bundle's bytes over the socket), the unit's sandbox (`TemporaryFileSystem`, `ProtectProc=invisible`, `IPAddressDeny`) and its cgroup limits. |
| One container (Fly.io, Railway, Render, `docker run`) | The same runner, started beside the engine by the image's entrypoint when the container starts as root (the Dockerfile's default target; step 9b). | A uid per extension, the runner with only `CAP_SETUID`/`CAP_SETGID`/`CAP_KILL` and none of the container's environment, the engine dropped to uid 100 with no capabilities, `/data` and the engine's `TMPDIR` closed to the extensions (`extensions/` too, but for its search bit); per process, rlimits instead of a cgroup: 64 tasks (a fork bomb stops there; a worker, a job or an edge invocation starts no process at all, ADR 0062 d6) and 1024 MB of address space (about 300 MB of heap; past it that process aborts, nothing else); `tini` as PID 1 reaps what a dead runner leaves. The network is the container's, but the seccomp socket ban (ADR 0023, [Network](#network)) leaves an extension no socket to reach it with. **Not** a memory quota: the memory is shared with the engine — a PaaS gives one container and no cgroup to divide. |
| Development | A child of the engine speaking the runner protocol (`ZVELTIO_EXT_TRANSPORT=process`, the default outside production; step 9). | Nothing: the engine's uid. Production refuses it. |

A child under the **same** uid with an empty environment is *not* enough. Processes
of one user can inspect each other, and they share file permissions. The table
above never relies on that.

### Network

Amended by ADR 0022: routes and actions have **no** egress. The runtime refuses
`fetch` (`refuseFetch`, a courtesy, not the boundary); the boundary is the
container network (`network_mode: none`) or, on bare metal, `IPAddressDeny=any`
with no per-extension override. Network work goes to a job that declares
`egress`; the engine fetches for it, per authority the operator consents to.

ADR 0023: under both sits a kernel socket ban, which also holds where the
runner shares a network (one container on a PaaS, the Helm sidecar) or where
`IPAddressDeny` is a no-op (systemd without cgroup BPF). Every process the
runner starts — extension runtimes, edge functions, jobs, in containers
and on systemd alike — is loaded with the filter `socket-ban.ts` builds: the
runner spawns its own binary as Bun, which sets `no_new_privs`, loads the
filter (`prctl(PR_SET_SECCOMP)` through `bun:ffi`) and execs the process
(`socketBanned`; not `setpriv --seccomp-filter`, which the bare-metal hosts'
util-linux predates). `socket` and `io_uring_*` fail with EACCES for every
family, AF_UNIX included, `socketpair` for everything but an AF_UNIX stream
pair (connected, inside the process; Bun's piped child stdio needs one), the x32 range too, and a foreign architecture is killed. The
runtime opens no socket: its channel is fds 0-2, created before exec. The
runner itself is not under the filter: it keeps AF_UNIX for its own socket.
On systemd its unit also has `RestrictAddressFamilies=AF_UNIX`,
`SystemCallArchitectures=native` and
`SystemCallFilter=~io_uring_setup io_uring_enter io_uring_register`, which
the runner and everything it starts inherit. At start the runner runs its own
wrap on a probe that opens `AF_INET`, `AF_INET6`, `AF_SMC` and `AF_UNIX`
through libc; if any opens, or the wrap fails, it refuses to start, and
production refuses worker-isolated extensions as it does when no runner answers.

### Lifecycle and failure

- **Spawn:** on enable. **Respawn:** on crash, with the current exponential
  backoff.
- **Heartbeat:** `ping`/`pong` as today.
- **Hard limits:**
  - memory and CPU from the kernel;
  - wall-clock per `route:invoke` from the engine;
  - an extension past its limit is killed, and the request answers 503 with a
    trace id.
- **Disable:** terminates the runner, drops the role grants (as #885 does today) and
  unmounts the proxy routes.
- **Hot reload:** restarts the runner. It never reloads in place.

### Edge functions

`lib/edge-functions/subprocess-runner.ts` spawns a process per invocation with a
minimal environment and a memory ceiling. In production every edge function and
every flow `run_script` runs on the same runner placement, whatever its egress
(steps 5 and 10, ADR 0058 decision 2), which closes the same-uid gap for them
too; the engine's own child is a development placement only.

### Jobs

ADR 0023 decision 2, ADR 0062 d6: on the `runner` transport a job (ADR 0022)
runs in its extension's own runner — the extension's unit on bare metal, the
runner container in compose and Helm, the entrypoint's runner on one container
— as a fresh Bun process of the runner's own binary per run, under the same
uid drop and socket ban as the extension's routes, never under the engine's
uid. One connection is one run: the engine writes
`JOB <memoryMb> <timeoutSeconds>` (the runner tells it by its first byte, `J`,
as it tells `EDGE`), then the job's JSON lines unchanged; `jobs.js`, verified
against `integrity.jobsSha256` by the engine at load, travels in the first of
them and is imported from a `data:` URL, and the bootstrap is the `-e` main
module, so the process needs no file of its own. The runner spawns, through its
wrap (socket ban; in containers the uid drop and the task limit; no RLIMIT_AS,
which would cap a job's heap near 300 MB), the job loader (`jailed`,
`socket-ban.ts`): the same `bun:ffi` loader as the socket ban, run last, which
sets `no_new_privs`, RLIMIT_CPU at twice the timeout (a backstop for a run
nobody supervises any more), a Landlock domain and a seccomp filter, then execs
the job's Bun with `BUN_BE_BUN` as its whole environment. Landlock handles
every filesystem right of the kernel's ABI and grants read and execute on the
files the loader itself has mapped — the binary and its shared libraries, which
is what the job's Bun maps at start (measured) — and read on its own
`/proc/<pid>/maps` (glibc reads it for the main thread's stack; the pid
survives the exec): no other file, no directory, no write. On ABI 6 (Linux
6.12+) it also scopes signals and abstract unix sockets to the domain. The
masks cover ABI 1 to 8 (Linux 7.0 headers); a newer kernel gets ABI 8's,
which Landlock's backward compatibility allows, never an unknown bit, and the
engine logs once that newer rights are not handled. The filter is the socket
ban plus: no `ptrace`, `process_vm_readv`, `process_vm_writev`, `pidfd_open`,
`pidfd_getfd`, `tkill` or `pidfd_send_signal`; `kill`, `tgkill`,
`rt_sigqueueinfo` and `rt_tgsigqueueinfo` only with the job's own pid (the
loader writes its pid into the filter; the pid survives the exec; glibc and
JSC signal their own threads with `tgkill(getpid(), tid)`), so on systemd,
where a job shares its runner's uid, it can neither attach to nor signal the
runner or a sibling job on any kernel; and no new process: `fork`, `vfork` and `clone`
without `CLONE_THREAD` fail with EACCES, `clone3` with ENOSYS (glibc then makes
its threads with `clone`). Both hold for the thread that sets them and what it
execs, and the loader execs at once. The runner keeps an RSS watchdog — only it
sees the process — and ends the connection with one `{"runner":{…}}` line
saying how it ended; a line the child forges describes only its own run, and
the runner's comes last. The engine keeps the wall clock, the host-call and
stdout ceilings, and every host call; closing the connection kills the run.
Production never runs a job as the engine's child: on
`ZVELTIO_EXT_TRANSPORT=process` its jobs are not claimed. Without Landlock where
the job would run no job is claimed either, and that is asked of the runner,
not of the engine: before it claims one the engine sends the runner `STATUS`
(first byte `S`), which the runner answers with one JSON line of its own
Landlock probe and spawns nothing. A runner whose kernel or seccomp profile
refuses Landlock — a runner container with a stricter profile than the
engine's — so gets no job: that extension's jobs wait, and `runner_jobs_wait`
in `/api/admin/extensions/health` names its runner (`jobsWait`). A runner that
answers anything else (one older than the engine) counts as one without. On
`process` (development) the engine's own kernel answers. The loader would
refuse the run anyway, and there is no mode that runs it without.

What the jail leaves a job is `stat(2)`: no Landlock ABI covers it, so a job
learns the owner, mode, size and times of a path whose name it guesses, when
its uid may search every directory on the way. Measured 2026-11-30 (test VM,
kernel 7.0): on systemd it sees public system files (`/etc`, `/usr`, `/sys`,
another install's binary under `/opt`) and the nodes of the engine's own 0700
directories (`/run/zveltio`, `/var/cache/zveltio`), nothing beneath them, no
engine file but the binary (`TemporaryFileSystem`), no other uid's process
(`ProtectProc=invisible`), no `/tmp`, `/home` or `/dev` of the host; in a
container it sees the image's files, the nodes directly under `/data` (`.env`,
`storage`, `extensions` and each extension's directory, 0700: nothing beneath
them) and which pids run under which uid (`/proc`, no file of them). It lists
no directory and reads no file. That is less than the same extension's worker
sees on the same host, whose Landlock refuses writes alone, so it tells an extension
nothing it does not have. A private mount namespace per job would hide it, and
the container runner cannot make one: with `CAP_SETUID`, `CAP_SETGID` and
`CAP_KILL` and Docker's default seccomp profile, `unshare(CLONE_NEWNS)`,
`unshare(CLONE_NEWUSER)` and `chroot` fail with EPERM; it would take
`CAP_SYS_ADMIN` and an AppArmor profile that allows `mount` (or
`CAP_SYS_CHROOT` and a jail tree in the image), a larger runner than the one
this RFC gives it. On systemd the runner is no root, and an unprivileged user
namespace cannot mount where AppArmor restricts them (Ubuntu 24.04+: EACCES).

A worker and an edge invocation write no file at all, in every mode
(2027-01-01, `noDiskSource` in `socket-ban.ts`): `/tmp` and `/var/tmp` are the
server's disk, no cgroup bounds it, and a full one stops the database. The loader
sets a file size limit of zero, and Landlock refuses every write right where the
kernel has it. Checked on a server the same day, on a runner started from its
unit: a runaway allocation is killed at 1 GiB and the runner starts again, four
loops get a tenth of a core, the 65th task is refused, and the engine's
answers stay as fast as before.

An extension's worker (its routes and actions) loads the job's seccomp
filter too, without Landlock or the CPU limit (ADR 0062 d6): no new process,
no `ptrace`, `process_vm_*` or pidfd of another process, a signal to its own
pid only. No worker starts a process, and a child would outlive the worker's
kill and, in a container, the release of its uid to the next extension; on
systemd a worker shares its runner's uid. An edge invocation or flow
`run_script` on the runner is confined the same way: its bootstrap spawns
nothing and its code reaches no `Bun` or `process`, so only an escape from that
lockdown could fork, and the kernel refuses it. The filter is loaded before the
`sh -c 'ulimit …; exec bun …'` that sets the invocation's ceilings; no shell
forks for those builtins or the `exec` (measured: dash, busybox ash, bash), and
a test reads the ceilings back from the confined process. Proof: `job-runner.test.ts` (each refusal, red
with the rule or the ban removed), the harness `ext-job-runner` (a queued job
opens no socket, reads no file, sees no engine state), `job-image.sh` on both
image architectures, and the `ext-runner-{standalone,compose,systemd}.sh` lanes
(a job under a uid of its own with the socket ban, read from outside while it
is held, refused a file, its `host.fetch` answered through the engine, and a
job past its `memoryMb` killed by the runner).

## Migration plan

0. **Done in #906:** the production opt-in for worker extensions, and corrected
   documentation.
1. **Done:** this RFC is accepted and its open questions settled (2026-10-06).
2. **Done — transport:**
   - `lib/worker-extension-transport.ts`: 4-byte big-endian length + UTF-8 JSON
     frames (32 MiB cap) over the child's stdin/stdout, selected by
     `ZVELTIO_EXT_TRANSPORT=process`; the in-thread worker stayed the default and
     the development transport until step 9 removed it. stdout belongs to the runtime: an extension's
     `console.log` and `process.stdout.write` are redirected, and a raw write to
     fd 1 corrupts the channel, which ends the runner (respawned like a crash);
   - `tests/harness/worker-transport-contract.test.ts` runs the same extension
     over both transports and expects identical transcripts.
3. **Done — bare-metal runner** (owner decision 2026-10-08):
   - `zveltio ext-runner` (`lib/ext-runner.ts`) is its own systemd service,
     `zveltio-ext-runner`, started as the `zveltio-ext` user. The engine keeps
     `NoNewPrivileges=yes`, so it cannot start a process under another uid; it
     connects to the runner's unix socket instead
     (`ZVELTIO_EXT_TRANSPORT=runner`, `ZVELTIO_EXT_RUNNER_SOCKET`). One
     connection is one extension process; the runner pipes the #979 frames
     between the connection and the process unchanged, kills the process when
     the connection closes and closes the connection when the process exits.
   - The runner serves only the engine's uid, read from the kernel with
     SO_PEERCRED (`bun:ffi` `getsockopt`: Bun exposes neither the option nor a
     way to listen on a socket systemd created). It refuses to run as the
     engine's uid or as root.
   - Limits: each process gets RLIMIT_AS (`ZVELTIO_EXT_MEMORY_MB`, floor and
     default 1024 — Bun does not start under it); the unit's `MemoryMax` and
     `TasksMax` bound all of them together. CPU (ADR 0062, F20): in container
     mode each process runs at nice 10 with `RLIMIT_NICE` 0 (set by `prlimit`
     as root, before the uid drop), and the container's CPU limit bounds them
     together (compose `cpus: 1.0`, `cpu_shares: 256`; Helm `1000m`).
   - The unit (written by `install/install.sh` for binary installs) shows the
     runner only the binary of `ZVELTIO_DIR` (`TemporaryFileSystem` +
     `BindReadOnlyPaths`; until 2026-11-25 the whole extensions directory, so
     every extension read every other's files — ADR 0062 probe "security",
     F15), hides other users' processes
     (`ProtectProc=invisible`) and denies every IP address (`IPAddressDeny=any`)
     until the operator allows one with `systemctl edit zveltio-ext-runner`. The
     installer also makes `storage/` `0700`; `.env` was already `0600`.
   - With the runner transport, the #906 production opt-in is not asked for:
     the boundary it stood in for exists.
   - `packages/engine/scripts/ext-runner-isolation.sh` (CI job *Extension runner
     isolation*) runs a probe extension in a container with a real uid boundary.
     Over the `process` transport (the engine's uid) it reads the engine's `.env`
     and `/proc/<engine pid>/environ`, which proves the probe works; over the
     runner it gets `EACCES` on both; a connection from a uid other than the
     engine's is refused.

3b. **Done — one runner per extension** (owner decision 2026-10-08), closing
   what step 3 left open:
   - `zveltio-ext-runner@<instance>.service`, a template with
     `DynamicUser=yes`: every extension has its own uid, its own cgroup
     (`MemoryMax=1G` by default — decision 3, override with
     `systemctl edit zveltio-ext-runner@<instance>`; `CPUQuota=10%` and
     `CPUWeight=10` since ADR 0062 F20/F26, the `edge` instance `CPUQuota=100%`
     for all its invocations) and its own egress rule
     (`IPAddressDeny=any`; the per-extension `IPAddressAllow` of decision 2
     was withdrawn by ADR 0022). The instance is the extension name reduced to `[a-z0-9_]`
     plus 8 hex of its SHA-256: an escaped name (`\x2d`) breaks
     `RuntimeDirectory=%i`.
   - The engine starts the instance on enable and stops it on disable with
     `systemctl`, over D-Bus. (Since ADR 0062 d3: on its first call, and stops
     it when idle.) The unit is `Type=notify`: the runner tells systemd when it
     listens (sd_notify `READY=1`), so `systemctl start` returns with the socket
     in place and a runner that refuses to start fails the start at once; the
     engine polled for the socket every 100 ms before (ADR 0062 step 2b).
   - The runner is the engine's binary, compiled with `--splitting`: `zveltio
     ext-runner` loads its own ~170 KB chunk and never parses the engine. In one
     file each unit start parsed all of it. Measured on the probe's VM (ADR 0062
     step 2b): unit start to listening 260 → 88 ms with no CPU cap, the runner's
     PSS in a running unit 29 → 13 MB. A unit holds two processes, the runner
     and the extension's runtime: the runner cannot exec into the runtime,
     because it keeps listening for the extension's job connections and starts
     each job under the ban, which the extension's own process must not be able
     to do. A polkit rule lets the engine user start, stop
     and restart `zveltio-ext-runner@*` units and nothing else, so the engine
     keeps `NoNewPrivileges` and needs no capability.
   - Each runner directory (`/run/zveltio-ext/<instance>`) belongs to that
     instance's uid, so one extension cannot replace another's socket, and
     extensions cannot signal each other. The step 3 shared `zveltio-ext`
     user and single unit are gone.
   - `zveltio ext-runner setup --engine-user <u> --dir <d>` writes the template
     unit, the polkit rule and the engine drop-in
     (`ZVELTIO_EXT_TRANSPORT=runner`). `install.sh` and `update.sh` both run
     it, so existing installs get the runner on their next update.
   - `packages/engine/scripts/ext-runner-systemd.sh` (CI job *Extension runner
     on systemd*, a real systemd with sudo) asserts:
     - the probe over `process` reads both secrets and opens a socket to the
       network, and the runtime refuses its `fetch` (ADR 0022);
     - the runner reaches neither and no address, raw socket included;
     - two extensions run under two uids, and one cannot write into the
       other's runner directory;
     - the engine user can manage its runners and no other unit.
   - Inter-extension services stay brokered by the engine (`service:call` →
     `service:invoke`); runners never talk to each other. (Since phase D slice 4
     of RFC extension-model-v3 a worker publishes no service; one extension
     reaches another through `host.actions.run`, ADR 0014.)
   - Egress approval from the manifest (decision 2) became the consent of a
     job's `egress` authorities (ADR 0022); routes get none.

4. **Done — container runner:**
   - Compose: the opt-in overlay `docker-compose.ext-runner.yml` added one
     `ext-runner` container beside the engine (since step 9, the `ext-runner`
     service of the release compose, `scripts/generate-compose.sh`). It shares only two volumes with
     it: the socket directory and the extensions (read-only; the engine keeps
     that directory `0711` and each entry in it `0700`, so an extension's uid
     reaches nothing there, and its bundle arrives over the socket). It has none of
     the engine's environment, `network_mode: none`, a read-only root, and
     `no-new-privileges`. The engine sets `ZVELTIO_EXT_TRANSPORT=runner` and
     `ZVELTIO_EXT_RUNNER_SOCKET` and connects to that socket; there is no
     systemd to start an instance, and closing the connection ends the process.
   - A uid per extension, as 3b has: there is one runner, so the runner gives
     it. It starts as root with only `CAP_SETUID`, `CAP_SETGID` and `CAP_KILL`
     and runs every process through `setpriv` under a uid of its own from
     `ZVELTIO_EXT_RUNNER_UID_BASE` up. Bun's `spawn` ignores its `uid` option
     without a word (measured: the child ran as root). Without CAP_KILL,
     `kill()` on another uid threw EPERM and took the runner down with every
     extension (measured; the runner now logs it instead).
     Without a uid per extension, one extension could replace the runner's
     socket and be handed the next extension's channel, and with it that
     extension's `db:query` role. For the same reason the socket directory and
     `/tmp` (where the runner writes the runtime) must belong to root: the
     runner closes the first to 0755 and gives the second the sticky bit,
     and refuses to start otherwise. A Kubernetes `emptyDir` is 0777 with no
     sticky bit, which would let an extension rename the runtime's directory
     and plant its own runtime for the next one. `chmod(1)` does it: Bun's
     `chmodSync` drops the sticky bit without a word (measured).
   - Helm: `extRunner.enabled` adds the same runner as a sidecar (an
     `emptyDir` for the socket, the PVC's `extensions/` read-only,
     `RuntimeDefault` seccomp). **Limit:** a sidecar shares the pod's network,
     so the pod's NetworkPolicy is also the extensions' egress policy; a
     separate Deployment would need a network transport with its own
     authentication, since SO_PEERCRED only works on one host. The sidecar
     needs the `baseline` Pod Security level, not `restricted` (root, added
     capabilities).
   - `packages/engine/scripts/ext-runner-compose.sh` (CI job *Extension runner
     isolation*) runs the probe against the overlay itself, with only the
     runner image swapped for Bun + source. Under the engine's uid the probe reads
     the `.env`, the environment and a public URL; through the runner it reads
     none of them. It also checks that two extensions run under two uids
     ≥ the base, that neither can write into the socket directory, that the
     runner closed it and `/tmp` (both handed over 0777, as an `emptyDir`
     is), that no extension process
     outlives its connection, and that a foreign uid is refused.
   - Egress in compose is all or nothing for the runner: per-extension rules
     (decision 2) exist on bare metal only.
5. **Done — edge functions on the runner** (opt-in, `ZVELTIO_EDGE_TRANSPORT=runner`, until step 11):
   - One connection is one invocation. The engine writes a header line,
     `EDGE <memory MiB> <cpu s>`, then the envelope it would have written to a
     local child. The runner tells this from an extension's channel by the
     first byte (a frame starts with its length's top byte, at most `0x02`
     under the 32 MiB cap), spawns the same generated bootstrap under the same
     `ulimit` ceilings, feeds it the envelope, and answers one JSON line with
     what a local spawn would have observed: stdout, stderr, exit code, signal
     and CPU seconds. The engine builds the `RunResult` from it with the same
     code as for a local child, so callers (the edge route, flow scripts) see
     the same results, logs and failure messages. The engine's wall-clock kill
     closes the connection, and the runner kills the process.
   - Placement: on bare metal the `zveltio-ext-runner@edge` instance (a name
     `runnerInstance` cannot produce), started on the first invocation and
     again after a failed one; `setup` gives it `TasksMax=512`, since a Bun
     process is about ten tasks. In containers, the shared runner, which runs
     each invocation under a uid of its own, as it does an extension.
   - Its own switch: `ext-runner setup` already sets `ZVELTIO_EXT_TRANSPORT`
     on every bare-metal install, and the runner denies every address, so
     reusing it would have cut edge functions off the network on the next
     update. The default stayed the local child until steps 10 and 11.
   - Proof: `ext-runner-compose.sh` runs `scripts/edge-runner-isolation.ts`
     through `runEdgeFunctionInSubprocess`. As the engine's child the function
     reaches a public URL; on the runner it does not. The function is held
     alive while the script finds its process from outside, takes its uid
     (≥ the base, not the engine's) and checks that this uid cannot read the
     engine's 0600 `.env`, which its owner can. The function itself reads
     nothing: since #1002 the JS lockdown leaves it no way to the filesystem,
     and the uid boundary is what holds when that lockdown fails.
     `ext-runner-systemd.sh`
     checks the same on the `edge` instance; `edge-runner-transport.test.ts`
     checks that both transports return the same results and that the
     wall-clock kill leaves no process behind.
   - Still open:
     - no per-invocation cgroup on the runner: a budget under 1024 MiB is
       floored to the RLIMIT_AS minimum, and the instance's `MemoryMax` bounds
       all invocations together;
     - no pre-spawned pool on the runner: each invocation pays the spawn
       (~30 ms) the local pool saves;
     - every invocation runs under a uid of its own: in containers from
       `ZVELTIO_EXT_RUNNER_UID_BASE`, on bare metal from 400000 (the `edge`
       drop-in starts the runner as root with only CAP_SETUID, CAP_SETGID and
       CAP_KILL; ADR 0058 amendment);
     - egress is the runner's: closed until the operator opens the `edge`
       instance or the runner container's network. (Step 10: the runner keeps
       it closed, and a function's `fetch` crosses to the engine.)
6. **A faithful SQL bridge.** Measured in the
   [experiment](rfc-extension-runner-experiment.md): today the bridge
   - passes JS arrays to Postgres unconverted (`malformed array literal`), where
     the inline driver encodes them;
   - drops the SQLSTATE (`new Error(message)`), so a unique violation the
     extension maps to 400 becomes a 500;
   - returns rows only, so an UPDATE/DELETE without RETURNING reports 0 affected;
   - logs worker errors as `{}`;
   - and every worker extension is spawned twice at boot (registered into a
     temporary app, then again).
   These are defects for third-party extensions now; fix them first.
   **Done:** the bridge encodes arrays with the dialect's own encoder
   (`encodeArrayParams`), carries `errno`/`code` and the affected-row `count`
   onto what `ctx.db.query` returns or throws, forwards logged values as
   `Bun.inspect` prints them, and a rebuild of the app remounts a running worker
   instead of respawning it (`tests/harness/worker-sql-bridge-fidelity.test.ts`,
   both transports; since phase D slice 4 of RFC extension-model-v3 the SQL
   cases are gone and the rest is `tests/harness/worker-boot-and-log.test.ts`).
7. **One `ctx` contract, inline and out of process.** *Superseded (RFC
   extension-model-v3 phase D slice 4, S2):* every worker is declared model only,
   so its `register()` gets an app and a `ctx` that refuse every use, and the
   contract below — `lib/worker-extension-ctx.ts`, the `ctx` host calls, the
   service and event bridge — is deleted. A worker reaches the engine only
   through the `host` of its declared routes and actions. The text is kept as the
   record of what was built. A worker extension gets a
   `{ query() }` instead of Kysely, no `auth` (session or API key), no
   `checkPermission`, no `events`, no `config`, and a `services.get` that calls
   instead of returning the function. An extension must not need to know where it
   runs: the worker side gets the same surface, each capability carried over the
   broker with the same rules it has inline. What cannot cross the boundary
   (field types, engine-side hooks, `ctx.internals`) is refused at load with a
   clear error, not discovered as a 500.
   **Done:** the worker's `ctx` (`lib/worker-extension-ctx.ts`) is Kysely over a
   driver that sends each compiled statement across the bridge (Kysely's own
   Postgres compiler, bundled into the runtime; `db.query()` kept), the request's
   `c.get('user')` (session or API-key principal) and `auth.api.getSession()`,
   `checkPermission`, `events.on|emit|emitAsync`, its own `config` and a
   `services.get` that returns the function. The host answers each `host:call`
   with the inline context's own member, run in the request's async context and
   only for the request the host recorded: `checkPermission` refuses any user but
   the request's, and a worker emits only its own `<name>.*` events and listens
   only to those and its declared dependencies' (an engine `record.*` payload
   carries rows its reads would not return). Members that act inside the engine
   process throw by name when touched, so `register()` fails the load; an
   uncaught SQLSTATE answers as inline (22P02 → 400, 55P03 → 503)
   (`tests/harness/worker-ctx-parity.test.ts`: the same extension inline and on
   both transports). Still open: (`db.transaction()`, refused here, is step 8, done);
   `services.get` cannot answer `null` synchronously for a service that is not
   there, so the call fails instead; the other `auth.api` methods are absent.
   (`getUserRoles` — the request user's only — `describeDenial` and
   `services.has|waitFor|list|unregister` were added later.)
8. **One transaction per request across the bridge.** *Superseded (RFC
   extension-model-v3 phase D slice 4):* no SQL crosses from a worker (S1), and no
   worker publishes a service (S2), so the bridged statements, savepoints, host
   transactions and service joins below are deleted, and ADR 0009 (a worker
   service joins the request transaction of any caller) is superseded. What
   remains: a worker route or action runs in its request's own tenant
   transaction, which its `host` calls write in, committed unless the handler
   threw, rolled back on the 30 s timeout or when the worker dies. Each bridged statement runs
   today in its own host transaction (≈7 database round-trips where inline does 1)
   and BEGIN/COMMIT/SAVEPOINT are refused, so a multi-statement write is not
   atomic: in the experiment an invoice number was burned (a gap in a fiscal
   series) and an orphan contact was left behind. The host opens the request's
   transaction on the first statement, keeps it on a reserved connection for the
   request, maps `db.transaction()` to savepoints, and commits or rolls back
   with the response — with a hard timeout and a release on connection loss.
   This also removes most of the per-statement overhead.
   **Done:** the host opens the request's transaction on the first bridged
   statement of a `route:invoke` (keyed by the id it minted), on one reserved
   connection with `SET LOCAL` role, `statement_timeout` and tenant GUCs, and
   ends it once, with the answer. The rule is `tenantMiddleware`'s for an inline
   request: COMMIT unless the handler threw (`c.error`, carried back as
   `threw`), whatever status it answered — so a caught 23505 answered 400 stands,
   and a failed statement left uncaught still aborts the whole request. ROLLBACK
   also on the 30 s hard timeout (the connection is released mid-request; later
   statements are refused and the answer becomes the inline "could not be
   committed" 500), on a COMMIT that fails (same 500), and when the worker dies,
   is stopped or its transport drops (its pending requests are answered at once,
   not after the 30 s route timeout). `db.transaction()` is a savepoint the host
   names (`zv_sp_<depth>`, nested); the worker still cannot send
   BEGIN/COMMIT/SAVEPOINT text. A worker service called during the request joins
   its transaction under the callee's own role — also when an inline service the
   worker called calls it — and takes turns with the caller's `db.transaction()`
   scopes: a call made inside a scope runs in it, any other work of the request
   waits for the scope to end (`service:call` carries the caller's scope id; the
   host orders by it with `db/trx-sequencer.ts`), and a scope a service leaves
   open when it returns is rolled back. An inline service a worker calls runs in
   the request's tenant transaction, and a worker route that threw rolls that
   back with its own (`c.error`, as `tenantMiddleware` does for an inline route).
   A worker service an **inline** route or service calls during a request joins
   that request's own tenant transaction the same way: under the callee's role
   and the worker's tenant settings, set before each statement and the caller's
   put back after it; ordered with the caller's statements and `db.transaction()`
   scopes by the transaction's turns (`db/trx-sequencer.ts`); a scope the service
   leaves open rolled back. Its statements are refused once the request starts
   to end, so none lands after the COMMIT (`tests/harness/worker-service-request-txn.test.ts`).
   Statements outside a request — `register()`, timers, event deliveries, jobs —
   keep one transaction per statement: no answer exists to commit them
   with (`tests/harness/worker-request-transaction.test.ts`: the burned invoice
   number, the orphan contact, savepoints, a throw, a caught SQL error, the
   timeout, a killed worker, no role or GUC leak — both transports, both
   drivers). Measured in the [experiment](rfc-extension-runner-experiment.md) §6.
   **Done — `db.transaction()` outside a request** (owner decision 2026-10-10;
   it was refused by name): the runtime binds each callback to an id it mints
   (`txn` on `db:query`; inside a request the host ignores it). On `begin` the
   host opens a transaction of its own for that id, on a reserved connection set
   up as a request's (`SET LOCAL` role, `statement_timeout`, and the tenant and
   caller GUCs of the invocation it runs in — an event's or a service's — or
   none, exactly what a lone statement of the same work gets), and routes every
   statement the callback makes, through `trx` or `db`, into it. The outermost
   `release` commits, the outermost `rollback` rolls back, nested callbacks are
   `zv_sp_<depth>` savepoints. It rolls back on the request's 30 s hard timeout
   (the same constant), when the worker dies or is stopped, and when its
   invocation is over; a statement naming another invocation is refused. Each
   callback has its own connection, so two at once are isolated; since each holds a
   pooled connection, all workers together get a quarter of the pool, shared
   evenly by the extensions on the runner and never under one each
   (`hostTxnCap`, read at every `begin`: a load or unload moves it for new
   transactions only). `db.startTransaction()` outside a request stays refused.
   (`tests/harness/worker-host-transaction.test.ts`: commit, throw, timeout,
   killed worker, two concurrent, no role or GUC leak — process transport, both
   drivers; `tests/unit/worker-extension-host-txn.test.ts` for the bookkeeping.)
   **Done — one connection per worker request:** a worker route served inside the
   request's tenant transaction (`tenantMiddleware`) joins it, as a worker service
   an inline route calls does, rather than open its own beside it. It held two,
   committed one after the other: the route did not see the rows an inline
   service it called wrote, a `db.transaction()` that threw kept them, and a
   tenant COMMIT that failed after the worker's kept the worker's writes. The
   worker's settings window stays on the connection between its own statements
   and is put back before anything else runs there (a statement Kysely sends, a
   savepoint, another extension's statement), so a joined statement costs what
   its own transaction's did. A host call made inside the worker's
   `db.transaction()` (`host:call` carries its id) runs in that scope rather than
   wait for it. A request with no tenant transaction still opens its own
   (`tests/harness/worker-service-request-txn.test.ts`; the cases above run in both
   modes in `tests/harness/worker-request-transaction.test.ts`).
9. **Default flip:** production uses the runner for third-party extensions, and
   the in-thread worker is removed: development uses the runner protocol over a
   local child (`ZVELTIO_EXT_TRANSPORT=process`), so there are two mechanisms,
   inline for trusted code and the runner for everything else. The #906 opt-in
   variable goes with the in-thread worker.
   **Done:**
   - `extensionTransport()` defaults to `runner` when `NODE_ENV=production` and
     to `process` everywhere else; an explicit `ZVELTIO_EXT_TRANSPORT` still
     wins. The `Worker` transport and the runtime's `postMessage` branch are
     deleted, and with them `ZVELTIO_ALLOW_WORKER_EXTENSIONS`: nothing loads an
     extension into the engine's thread or process any more.
   - Fail closed in production. `ZVELTIO_EXT_TRANSPORT=process` there is refused
     at load (`enforceRunnerInProduction`), by name. A runner that cannot be
     reached — no socket, `systemctl start` failing, a channel that ends before
     `init` answers — fails the load at once with `extension runner unreachable
     (<reason>)`: logged, the extension's `loadError` in
     `/api/admin/extensions/health`, an `extension.load_failed` audit row. The
     load used to wait out the 15 s init timeout. Nothing falls back to a local
     child or inline. A worker that does not init in 15 s is now terminated,
     not left running.
   - Compose: the overlay is folded into `scripts/generate-compose.sh`, which
     writes the `ext-runner` service, the engine's transport and socket, and an
     `engine_extensions` volume (`/data/extensions`, read-only in the runner)
     into the full-stack and engine-only release composes; the overlay file is
     gone. `ext-runner-compose.sh` runs against the generated engine-only
     compose, and `release-compose-assets.test.ts` checks both ship the runner.
     The repository's source-built `docker-compose.yml` starts no runner, so it
     refuses third-party extensions.
   - The release smoke boots the binary in production against a runner it
     starts (container mode, as root with a uid base).
   - Tests that compared the thread with the process
     (`worker-transport-contract`, `-sql-bridge-fidelity`,
     `-request-transaction`, `-request-boundary`, `-ctx-parity`) run on the
     process transport; `worker-extension-runner-default.test.ts` pins the
     defaults and the fail-closed paths.
   - Helm turns `extRunner.enabled` on by default (owner decision,
     2026-10-10); a namespace enforcing the `restricted` Pod Security level
     sets it to `false` and runs first-party extensions only.
     `ZVELTIO_ALLOW_INLINE_THIRD_PARTY` is removed: no switch loads a third
     party in the engine process, and the engine warns at boot when it or
     `ZVELTIO_ALLOW_WORKER_EXTENSIONS` is still set.
   - Still open: the `process` transport outside production has no boundary,
     by design.
9b. **Done — one container** (owner decision 6): Fly.io, Railway and Render run
   one container built from the repository's Dockerfile, so there is no second
   container for the runner, and before this they refused every third-party
   extension.
   - The Dockerfile's default target, `standalone`, is the `production` stage
     started as `root` (a name: Fly.io's init resolves it in `/etc/passwd`).
     `fly.toml`, `railway.json` and `render.yaml` build it. The image
     `release.yml` publishes is `--target production`, still `USER 100:101`,
     which the chart and the release compose rely on; `docker run --user 0:0`
     gives it the same behaviour.
   - `docker/zveltio-entrypoint.sh`, the image's entrypoint: as uid 100 it is
     the binary. As root, for `start`, it starts `zveltio ext-runner` under
     `env -i` (none of the container's secrets) with its bounding set cut to
     `CAP_SETUID`, `CAP_SETGID`, `CAP_KILL`, restarted if it dies, waits for the
     socket, and `exec`s the engine through `setpriv` as 100:101 with no
     capabilities and the runner transport. An external runner
     (`ZVELTIO_EXT_RUNNER_SOCKET` already set) is used as it is.
   - The extensions share the engine's filesystem here, so the entrypoint
     makes `/data` 0711 with everything but `extensions/` closed to group and
     others (local storage was 0644 files in 0755 directories), and gives the
     engine a 0700 `TMPDIR`. Since 2026-11-25 `extensions/` is 0711 too, with
     every entry closed to group and others: it was 0755, and every
     extension read every other's files (ADR 0062, F15). A root-owned `/data` (a Railway volume, a
     container that ran as root) is handed to uid 100 first.
   - The runner now checks at start that it can run a process as both ends of
     the uid range it hands out and refuses otherwise: without `CAP_SETUID`, it
     used to say it was listening and fail every extension at load
     (measured), and a user namespace that maps 65536 ids cannot reach
     `base + 65535`.
   - Proof: `ext-runner-standalone.sh` (CI job *Extension runner isolation*)
     starts the real entrypoint as root and checks the engine's uid and
     capabilities, the runner's capabilities and environment, a uid per
     extension, and that an extension reads neither the engine's environment,
     a 0644 file in `/data/storage` nor the engine's `TMPDIR`. Measured on the
     built image with `NODE_ENV=production`: `hello-ext-worker` installs,
     enables and answers `/ext/hello-ext-worker/health` (the image before this
     refused it: `extension runner unreachable (… "systemctl")`).
   - **Limits:** the extensions share the container's network, but open no
     socket in it (the socket ban, ADR 0023: see [Network](#network)); they
     share its memory and its process table (`/proc` entries other uids may
     read, such as command lines); a runaway extension can exhaust the container and take the engine
     with it. A platform that denies root or `CAP_SETUID` in the container gets
     a runner that refuses to start, and the engine refuses third-party
     extensions with `extension runner unreachable`.
10. **Done — edge functions default to the runner** once they declare their
    egress (decision 2, for edge functions):
    - Declaration and approval: the function's `egress` column
      (`zv_edge_functions.egress text[]`, migration 061:
      `{api.stripe.com,hooks.slack.com}`). An edge function has no install
      step and no manifest: the admin who writes its code and saves it is the
      operator approving it, so the save is the consent point — the
      `developer/edge-functions` API refuses a host that is not one, Studio
      shows the list as "can reach", and every change is audited (who, when,
      the hosts before and after). The column's CHECK holds every writer to
      the form the engine reads. NULL declares nothing; `{}` declares no
      egress. #1022 first read it from an env var `ZVELTIO_EGRESS`; 061 moved
      those values into the column and the env var grants nothing (owner
      decision 2026-10-10: validated at save, queryable, and a permission kept
      apart from the secrets beside it).
    - The runner keeps no network. In the sandbox, `fetch` writes one
      `FETCH <json>` line on stdout; the runner forwards it on the edge
      connection as it comes, the engine answers one JSON line back down it,
      and the sandbox builds the `Response`. The engine performs the request
      with the shared `createSafeFetch` (`lib/edge-functions/egress.ts`), whose
      new per-hop hook holds every hop — redirects included — to the list
      BEFORE the SSRF guard resolves it, so an unlisted name is never looked up.
    - Matching: exact authority. `api.x.com` is that name on the scheme's
      default port, `api.x.com:8443` that port only; http and https only; no
      wildcards or suffixes; an IDN in its `xn--` form. An entry that is not a
      host fails the invocation rather than being read wider or narrower.
    - Bounds per invocation: request body 1 MiB, response body 5 MiB (the
      engine stops reading), one FETCH line 2 MiB (past it the invocation is
      killed), 50 requests, 6 in flight; each request ends with the
      invocation's own timeout.
    - Placement (superseded by step 11), with `ZVELTIO_EDGE_TRANSPORT` unset: a declared function goes
      where third-party extensions go (`extensionTransport()`: the runner in
      production, a local child in development, which has no runner); an
      undeclared one stays the engine's child with the engine's network, and
      the engine warns once where extensions are on the runner. `=runner`
      moves every function (an undeclared one's `fetch` is refused by the
      engine, with that reason); `=process` keeps every function local. A
      declared function is held to its list wherever it runs — locally, too,
      its `fetch` crosses to the engine.
    - Proof: `edge-egress.test.ts` (both transports: a listed host reached
      through the engine, an unlisted one refused before it is resolved, a
      listed private address refused by the SSRF guard, every redirect hop
      checked, ports exact, the bounds, the default placement);
      `ext-runner-compose.sh` on the real runner container (`network_mode:
      none`): a listed host answers through the engine, an unlisted host and
      a listed metadata address are refused, an undeclared function reaches
      nothing, and with no `ZVELTIO_EDGE_TRANSPORT` a declared function runs
      under a runner uid.
    - Still open: the systemd proof (`ext-runner-systemd.sh`) checks the closed
      network only, not the bridge.
11. **Done — every edge function and flow script on the runner in production**
    (ADR 0058 decision 2, DR-02). Step 10 left a function that declared no
    egress as the engine's child: same uid, so code that escaped the JS
    lockdown could read the engine's `/proc/<pid>/environ` (`DATABASE_URL`,
    `BETTER_AUTH_SECRET`).
    - Placement (`edgeTransport()`): every `NODE_ENV` but `development` and
      `test` — unset included, since a hand-started engine has none — runs
      every invocation on the runner, whatever its egress;
      `ZVELTIO_EDGE_TRANSPORT` is not read there, and `=process` stops a
      production engine at boot (`startup-guards.ts`).
      `ZVELTIO_EXT_TRANSPORT` no longer moves edge functions. In development
      and test the engine's child is the named development placement, logged
      once; `=runner` asks for the runner there.
    - Egress: a function that declares none has no network on the runner;
      its `fetch` is refused by the engine with "declares no egress", until it
      lists its hosts.
    - Proof: `edge-egress.test.ts` (placement for every `NODE_ENV` and switch;
      in production an undeclared function and a `runScript` reach the
      runner and nothing else); `startup-guards.test.ts`;
      `ext-runner-compose.sh` (the development placement reaches the network;
      in production, with no switch or with `=process`, an undeclared function
      runs under a runner uid that reads neither the engine's `.env` nor any
      process's environment, while the engine's uid reads the engine's);
      `ext-runner-systemd.sh` runs its held probe with no `NODE_ENV` and no
      switch.
    - Bare metal gives each invocation a uid of its own too (ADR 0058
      amendment): the `edge` drop-in runs the runner as root with three
      capabilities and `ZVELTIO_EXT_RUNNER_UID_BASE=400000`;
      `ext-runner-systemd.sh` holds two invocations and reads two uids.

## Alternatives considered

**WebAssembly for every third-party extension** (the former
`lib/wasm-extension-host.ts`, since removed: an in-process host that
nothing used, and whose `runtime: "wasm"` manifest path bypassed the
publisher-tier gate). This gives the strongest in-process isolation, but today:
- the host cannot bind HTTP routes; there is no routing ABI;
- `fetch` is a stub;
- there is no SDK or toolchain.

JavaScript extensions would have to run through an embedded JS engine compiled to
WASM, which means slower execution and a large part of npm unavailable. WASM stays
the right target for compute-only extensions and possibly for a large anonymous
marketplace later. It is not the path for the existing TypeScript extension model.

**Bun-level permissions.** Bun has no permission model comparable to Deno's
`--allow-*` flags. Switching runtimes for extensions only would add a second
runtime to ship and support. (Jobs ran in Deno until ADR 0062 d6; they now run
in Bun, with the kernel giving what Deno's flags gave: Landlock and seccomp, in
the job loader.)

**Same-uid subprocess with an empty environment.** It is cheaper, but it fails
goal 1 for the reason given above.

## Decisions

The owner settled the four open questions on 2026-10-06; decision 5 followed on 2026-10-09,
decision 6 on 2026-10-10.

1. **Compose: a separate runner service.** The `zveltio-ext-runner` service from
   the table above is the compose target. No second uid inside the engine
   container, so nothing needs root at container start.
2. **Egress: the manifest requests it, the operator approves it.** An extension
   declares the hosts it needs in its manifest. At install, the operator approves
   them; nothing is reachable until then. The approved list is what the network
   policy (container) or the per-uid firewall rule (bare metal) enforces.
3. **Memory: a default per extension, with operator override.** Every runner gets
   the same default budget. The operator can raise or lower it per extension in
   the extension's config. There are no tiers.
4. **First-party extensions may opt into the runner.** The ones that need no
   engine-side hooks can run out of process too, which shrinks the trusted
   surface over time. Opting in is the extension's choice; staying in process
   remains allowed for first-party code.

5. **First-party extensions stay inline (2026-10-09, revises 4).** Measured on
   sms, crm and finance/invoicing — the easiest candidates of the 55, none uses
   `ctx.internals` or an in-transaction hook ([experiment](rfc-extension-runner-experiment.md)):
   out of process they did not work at all on today's engine; with a shim they ran
   at 1.8–2.7x the p50 latency, each cost 50–65 MB RSS idle while the engine saved
   13–16 MB, and multi-statement writes lost atomicity. Thirty more first-party
   extensions also use `ctx.internals` or in-transaction hooks. The runner is the
   boundary for code the operator does not trust — third-party extensions and edge
   functions. First-party code is trusted like the engine; its real exposure is
   its npm dependencies, which a dependency policy covers (pinned lockfile, no
   install scripts, `bun audit` in CI), not a process boundary. Opting a
   first-party extension into the runner stays possible once steps 6–8 make the
   contract equal, and is then a per-extension choice backed by a measurement.
   *Superseded by ADR 0062 (accepted 2026-11-25, default flipped in #1923):*
   re-measured on today's engine, the contract is identical, a real action costs
   +11 % (+1.8 ms), an idle worker 27–28 MB RSS / 15 MB PSS and none once
   idle-stopped, and a worker's writes share the request transaction. Every
   extension runs on the runner; the engine, not the extension, decides. Inline loading
   is gone (ADR 0062 step 6).

6. **One container where there is no second one (2026-10-10).** Fly.io, Railway,
   Render and a plain `docker run` get the runner inside the engine's container
   (step 9b): the image starts as root, starts the runner and drops the engine.
   Compose and Helm keep the separate runner of decision 1.

The questions, as they were asked:

1. **Compose:** a separate runner service, or runner processes inside the engine
   container under a second uid? The separate service is cleaner. The second uid
   needs root at container start to drop privileges.
2. **Egress:** should it be granted per extension in the operator config, in the
   manifest (operator approves at install), or both?
3. **Memory:** is a per-extension memory budget a default with operator override,
   or fixed by tier?
4. **Should first-party extensions be able to opt into the runner** (for the ones
   that need no engine-side hooks), to shrink the trusted surface over time?
