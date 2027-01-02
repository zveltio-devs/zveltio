/**
 * The kernel socket ban (ADR 0023): the seccomp filter every process the
 * runner starts is loaded with (`socketBanned`), and the check the runner
 * makes before it serves anything.
 *
 * An allowlist on the socket calls, not a deny-list of families: `socket(AF_SMC)`
 * falls back to TCP and reached 1.1.1.1 past a filter that refused only the
 * INET families (measured). So:
 *   - `socket` and `io_uring_setup/enter/register` fail with EACCES for every
 *     family (io_uring opens sockets of its own);
 *   - `socketpair` fails the same way except for AF_UNIX SOCK_STREAM: a
 *     connected stream pair inside the process reaches nothing outside it (a
 *     datagram pair would: `sendto` with an address reaches the host's
 *     datagram sockets, `/dev/log` or an abstract one), and the runtime needs
 *     one (Bun pipes a child's stdio through one — measured);
 *   - on x86_64, the x32 range (`nr | 0x40000000`) fails the same way;
 *   - any other architecture (i386, AArch32, whose socketcall the numbers
 *     below do not cover) kills the process.
 * The process needs no socket: its channel to the engine is fds 0-2, created
 * by the runner before exec.
 *
 * Built here from this table rather than shipped as bytes, so the review is of
 * the table. A `struct sock_filter` is { u16 code, u8 jt, u8 jf, u32 k },
 * little-endian on both architectures.
 */

// linux/audit.h
const AUDIT_ARCH = { x64: 0xc000003e, arm64: 0xc00000b7 } as const;
// socket, io_uring_setup, io_uring_enter, io_uring_register
const DENIED_NR = { x64: [41, 425, 426, 427], arm64: [198, 425, 426, 427] } as const;
// socketpair: allowed for AF_UNIX SOCK_STREAM only
const SOCKETPAIR_NR = { x64: 53, arm64: 199 } as const;
const AF_UNIX = 1;
const SOCK_STREAM = 1;
// The type's low bits; SOCK_NONBLOCK and SOCK_CLOEXEC sit above them.
const SOCK_TYPE_MASK = 0xf;
const X32_SYSCALL_BIT = 0x40000000;

// linux/filter.h, linux/seccomp.h
const LD_W_ABS = 0x20;
const JEQ_K = 0x15;
const JGE_K = 0x35;
const AND_K = 0x54;
const RET_K = 0x06;
const SECCOMP_DATA_NR = 0;
const SECCOMP_DATA_ARCH = 4;
// args[0], low 32 bits (little-endian): the family is an int
const SECCOMP_DATA_ARG0 = 16;
const SECCOMP_DATA_ARG1 = 24;
const RET_KILL_PROCESS = 0x80000000;
const RET_EACCES = 0x00050000 | 13;
const RET_ALLOW = 0x7fff0000;

// A job's filter (`jailed`) adds, per architecture:
// - process creation: fork, vfork (x86_64 only; aarch64 has neither), clone
//   without CLONE_THREAD, and clone3, whose flags sit in a struct a filter
//   cannot read: ENOSYS, so glibc falls back to clone for threads;
// - another process's memory or descriptors: ptrace, process_vm_readv,
//   process_vm_writev, pidfd_open, pidfd_getfd. On systemd a job shares its
//   runner's uid, and the runner holds the link to the engine;
// - a signal to anything but itself: kill, tgkill, rt_sigqueueinfo and
//   rt_tgsigqueueinfo only with its own pid (as tgid: glibc signals its own
//   threads with tgkill(getpid(), tid)), tkill and pidfd_send_signal never.
//   Landlock scopes signals only from ABI 6 (Linux 6.12); this holds on every
//   kernel. The pid is the loader's, which the job keeps across execve: the
//   loader writes it into the filter (`pidSlots`).
const JOB_DENIED_NR = {
  x64: [57, 58, 101, 310, 311, 434, 438, 200, 424],
  arm64: [117, 270, 271, 434, 438, 130, 424],
} as const;
// kill, tgkill, rt_sigqueueinfo, rt_tgsigqueueinfo
const OWN_PID_NR = { x64: [62, 234, 129, 297], arm64: [129, 131, 138, 240] } as const;
const CLONE_NR = { x64: 56, arm64: 220 } as const;
const CLONE3_NR = 435;
const CLONE_THREAD = 0x10000;
const JSET_K = 0x45;
const RET_ENOSYS = 0x00050000 | 38;

type Insn = readonly [number, number, number, number];

function filterProgram(arch: string, job: boolean): { prog: Insn[]; pidSlots: number[] } {
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`no seccomp socket ban for architecture ${arch}`);
  }
  const deny = [RET_K, 0, 0, RET_EACCES] as const;
  const allow = [RET_K, 0, 0, RET_ALLOW] as const;
  const prog: Insn[] = [
    [LD_W_ABS, 0, 0, SECCOMP_DATA_ARCH],
    [JEQ_K, 1, 0, AUDIT_ARCH[arch]],
    [RET_K, 0, 0, RET_KILL_PROCESS],
    [LD_W_ABS, 0, 0, SECCOMP_DATA_NR],
  ];
  const pidSlots: number[] = [];
  if (arch === 'x64') prog.push([JGE_K, 0, 1, X32_SYSCALL_BIT], deny);
  for (const nr of DENIED_NR[arch]) prog.push([JEQ_K, 0, 1, nr], deny);
  prog.push(
    [JEQ_K, 0, 7, SOCKETPAIR_NR[arch]],
    [LD_W_ABS, 0, 0, SECCOMP_DATA_ARG0],
    [JEQ_K, 0, 4, AF_UNIX],
    [LD_W_ABS, 0, 0, SECCOMP_DATA_ARG1],
    [AND_K, 0, 0, SOCK_TYPE_MASK],
    [JEQ_K, 0, 1, SOCK_STREAM],
    allow,
    deny,
  );
  // Reached with the syscall number still loaded: each block's no-match jump
  // skips it whole, so the accumulator is only reloaded on a match.
  if (job) {
    for (const nr of JOB_DENIED_NR[arch]) prog.push([JEQ_K, 0, 1, nr], deny);
    for (const nr of OWN_PID_NR[arch]) {
      // The pid is an int: its low 32 bits are the whole of it.
      pidSlots.push(prog.length + 2);
      prog.push(
        [JEQ_K, 0, 4, nr],
        [LD_W_ABS, 0, 0, SECCOMP_DATA_ARG0],
        [JEQ_K, 1, 0, 0],
        deny,
        allow,
      );
    }
    prog.push(
      [JEQ_K, 0, 1, CLONE3_NR],
      [RET_K, 0, 0, RET_ENOSYS],
      [JEQ_K, 0, 3, CLONE_NR[arch]],
      [LD_W_ABS, 0, 0, SECCOMP_DATA_ARG0],
      [JSET_K, 1, 0, CLONE_THREAD],
      deny,
    );
  }
  prog.push(allow);
  return { prog, pidSlots };
}

function encode(prog: Insn[]): Uint8Array {
  const out = new DataView(new ArrayBuffer(prog.length * 8));
  prog.forEach(([code, jt, jf, k], i) => {
    out.setUint16(i * 8, code, true);
    out.setUint8(i * 8 + 2, jt);
    out.setUint8(i * 8 + 3, jf);
    out.setUint32(i * 8 + 4, k, true);
  });
  return new Uint8Array(out.buffer);
}

/**
 * The socket ban; with `job` (ADR 0062 d6) also no new process, no reach into
 * another process, and signals to `job.pid` alone (see `JOB_DENIED_NR`).
 */
export function socketBanFilter(
  arch: string = process.arch,
  opts: { job?: { pid: number } } = {},
): Uint8Array {
  const { prog, pidSlots } = filterProgram(arch, !!opts.job);
  const bytes = encode(prog);
  const v = new DataView(bytes.buffer);
  for (const i of pidSlots) v.setUint32(i * 8 + 4, opts.job!.pid, true);
  return bytes;
}

/** A job's filter with pid 0, and the byte offsets the loader writes its pid at. */
function jobFilter(): { bytes: Uint8Array; pidOffsets: number[] } {
  const { prog, pidSlots } = filterProgram(process.arch, true);
  return { bytes: encode(prog), pidOffsets: pidSlots.map((i) => i * 8 + 4) };
}

/** The environment the banned process gets, carried past the loader as JSON. */
const EXEC_ENV = 'ZVELTIO_SOCKET_BAN_ENV';

// linux/landlock.h, ABI 1 to 8 (Linux 7.0 headers). Filesystem rights by
// ABI: 1 has bits 0-12, 2 adds REFER, 3 TRUNCATE, 5 IOCTL_DEV; 4 (network),
// 7 (audit flags) and 8 (TSYNC) add none. All of them are handled, so all are
// refused but what a rule grants. ABI 6 adds scopes: no signal and no abstract
// unix socket past the domain. A newer kernel gets ABI 8's masks — Landlock
// is backward compatible, so a right added later is simply not handled, never
// an unknown bit — and the engine says so once (`landlockStatus`).
const LANDLOCK = { create: 444, addRule: 445, restrict: 446 } as const;
export const LANDLOCK_KNOWN_ABI = 8;

/** The rights a ruleset handles on a kernel of Landlock ABI `abi`. */
export function landlockAttr(abi: number): { fs: number; scoped: number } {
  const known = Math.max(0, Math.min(abi, LANDLOCK_KNOWN_ABI));
  const fs = [0, 0x1fff, 0x3fff, 0x7fff, 0x7fff, 0xffff, 0xffff, 0xffff, 0xffff][known]!;
  return { fs, scoped: known >= 6 ? 3 : 0 };
}
const LANDLOCK_TABLE = Array.from({ length: LANDLOCK_KNOWN_ABI + 1 }, (_, i) => landlockAttr(i));
const LANDLOCK_EXECUTE = 1;
const LANDLOCK_WRITE_FILE = 2;
// Write a file, remove, make (any kind), move, truncate: every right but
// execute, the two reads and the device ioctl.
const LANDLOCK_WRITES = 0x7fff & ~(LANDLOCK_EXECUTE | 4 | 8);
const LANDLOCK_READ_FILE = 4;

/**
 * The loader's source. Written without a single quote: a job's argv goes
 * through `limitedCommand`'s shell quoting on the `process` transport, which
 * drops every ceiling for an argument with one in it.
 */
function loaderSource(
  filter: Uint8Array,
  pidOffsets: number[],
  jail: { cpuSeconds: number } | 'no-disk' | null,
): string {
  const b64 = Buffer.from(filter).toString('base64');
  return `const { dlopen, FFIType: T, ptr, read } = require("bun:ffi");
const fs = require("node:fs");
const fail = (why) => { console.error("[${jail && jail !== 'no-disk' ? 'job-jail' : 'socket-ban'}] " + why); process.exit(126); };
const argv = fs.readFileSync("/proc/self/cmdline", "latin1").split("\\0").slice(3, -1);
const env = JSON.parse(process.env.${EXEC_ENV});
const file = argv[0].includes("/") ? argv[0] : Bun.which(argv[0]);
if (!file) fail(argv[0] + ": not found");
const { symbols: c } = dlopen("libc.so.6", {
  prctl: { args: [T.i32, T.u64, T.u64, T.u64, T.u64], returns: T.i32 },
  execve: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
  syscall: { args: [T.i64, T.u64, T.u64, T.u64, T.u64], returns: T.i64 },
  open: { args: [T.ptr, T.i32], returns: T.i32 },
  setrlimit: { args: [T.i32, T.ptr], returns: T.i32 },
  __errno_location: { returns: T.ptr },
});
const errno = () => read.i32(c.__errno_location(), 0);
// Every buffer a pointer names stays referenced until execve.
const keep = [];
const cstr = (s, enc) => { const b = Buffer.from(s + "\\0", enc); keep.push(b); return BigInt(ptr(b)); };
const list = (xs, enc) => { const v = new BigUint64Array([...xs.map((x) => cstr(x, enc)), 0n]); keep.push(v); return v; };
// PR_SET_NO_NEW_PRIVS: seccomp and Landlock need it without privilege.
if (c.prctl(38, 1, 0, 0, 0) !== 0) fail("PR_SET_NO_NEW_PRIVS failed");
${jail === 'no-disk' ? noDiskSource() : jail ? jailSource(jail.cpuSeconds) : ''}const prog = Buffer.from("${b64}", "base64");
${
  pidOffsets.length
    ? `// Its own pid, which the process keeps across execve: the one it may signal.
for (const o of [${pidOffsets.join(', ')}]) prog.writeUInt32LE(process.pid, o);
`
    : ''
}
// struct sock_fprog { u16 len; struct sock_filter *filter; }
const fprog = new BigUint64Array([BigInt(prog.length / 8), BigInt(ptr(prog))]);
keep.push(prog, fprog);
// PR_SET_SECCOMP with SECCOMP_MODE_FILTER.
if (c.prctl(22, 2, BigInt(ptr(fprog)), 0, 0) !== 0) fail("the kernel refused the seccomp filter");
const path = Buffer.from(file + "\\0", "latin1");
// argv back as the bytes it came in; env as the UTF-8 JSON carried.
c.execve(path, list(argv, "latin1"), list(Object.entries(env).map(([k, v]) => k + "=" + v), "utf8"));
fail("execve " + file + " failed (errno " + errno() + ")");`;
}

/** Loader steps both rulesets use: make one, allow a path in it, enter it. */
const LANDLOCK_STEPS = `const ruleset = (rights, scoped) => {
  const attr = new BigUint64Array([BigInt(rights), 0n, BigInt(scoped)]);
  keep.push(attr);
  const rs = Number(c.syscall(${LANDLOCK.create}, BigInt(ptr(attr)), scoped ? 24 : 8, 0, 0));
  if (rs < 0) fail("landlock_create_ruleset failed (errno " + errno() + ")");
  return rs;
};
const allow = (rs, p, access, flags) => {
  const fd = c.open(cstr(p, "latin1"), flags);
  if (fd < 0) return fail("cannot open " + p + " (errno " + errno() + ")");
  // struct landlock_path_beneath_attr { u64 allowed_access; s32 parent_fd; } packed
  const rule = Buffer.alloc(12);
  rule.writeBigUInt64LE(BigInt(access), 0);
  rule.writeInt32LE(fd, 8);
  keep.push(rule);
  if (Number(c.syscall(${LANDLOCK.addRule}, rs, 1, BigInt(ptr(rule)), 0)) !== 0) fail("landlock_add_rule " + p + " failed (errno " + errno() + ")");
};
const enter = (rs) => { if (Number(c.syscall(${LANDLOCK.restrict}, rs, 0, 0, 0)) !== 0) fail("landlock_restrict_self failed (errno " + errno() + ")"); };
const abi = Number(c.syscall(${LANDLOCK.create}, 0, 0, 1, 0));
// Past the newest ABI this engine knows, the rights of that ABI: never an unknown bit.
const known = Math.min(Math.max(abi, 0), ${LANDLOCK_KNOWN_ABI});
`;

/**
 * A worker's and an edge invocation's part of the loader: nothing is written to
 * disk. Their cgroup bounds memory, CPU and processes and none of it the disk:
 * \`/tmp\` and \`/var/tmp\` are the server's own, and a full one stops the
 * database. They keep nothing in files; what they return goes over the channel.
 * RLIMIT_FSIZE 0 refuses a file's first byte on every kernel; Landlock also
 * refuses to make, remove or empty one, where the kernel has it.
 */
function noDiskSource(): string {
  const writes = LANDLOCK_TABLE.map((a) => a.fs & LANDLOCK_WRITES);
  return `const none = new BigUint64Array([0n, 0n]);
if (c.setrlimit(1, ptr(none)) !== 0) fail("setrlimit(RLIMIT_FSIZE) failed");
${LANDLOCK_STEPS}if (known > 0) {
  const rs = ruleset([${writes.join(', ')}][known], 0);
  // O_PATH | O_CLOEXEC
  allow(rs, "/dev/null", ${LANDLOCK_WRITE_FILE}, 0x280000);
  enter(rs);
}
`;
}

/**
 * A job's part of the loader (ADR 0062 d6): RLIMIT_CPU, then Landlock. The
 * files it may read and execute are the ones this same binary has mapped now —
 * itself and its shared libraries, which is what the job's Bun maps at start
 * (measured) — and its own /proc/<pid>/maps, which glibc reads for the main
 * thread's stack; the pid survives execve, and the descriptor kept open
 * (O_PATH, not O_CLOEXEC) keeps that file's inode the one the rule names.
 * Nothing else: no directory, no write, no /proc of another process, no /etc.
 * A kernel without Landlock fails the run here, saying so: no weaker mode.
 */
function jailSource(cpuSeconds: number): string {
  return `// RLIMIT_CPU, soft and hard: the job cannot raise it.
const lim = new BigUint64Array([${cpuSeconds}n, ${cpuSeconds}n]);
if (c.setrlimit(0, ptr(lim)) !== 0) fail("setrlimit(RLIMIT_CPU) failed");
${LANDLOCK_STEPS}if (known < 1) fail("this kernel enforces no Landlock (errno " + errno() + "), so a job could read any file its uid can: jobs do not run here (ADR 0062 d6)");
const rs = ruleset([${LANDLOCK_TABLE.map((a) => a.fs).join(', ')}][known], [${LANDLOCK_TABLE.map((a) => a.scoped).join(', ')}][known]);
// O_PATH | O_CLOEXEC
const mapped = new Set(fs.readFileSync("/proc/self/maps", "latin1").split("\\n").map((l) => l.slice(l.indexOf("/"))).filter((p) => p.startsWith("/") && !p.endsWith(" (deleted)")));
for (const p of mapped) allow(rs, p, ${LANDLOCK_READ_FILE | LANDLOCK_EXECUTE}, 0x280000);
allow(rs, "/proc/" + process.pid + "/maps", ${LANDLOCK_READ_FILE}, 0x200000);
enter(rs);
`;
}

/**
 * What the runner spawns instead of `argv`, `env`: this binary as plain Bun
 * (BUN_BE_BUN, about 5 ms; the engine bundle's own entry costs 200), running
 * a loader that sets no_new_privs, loads the filter on its thread — the one
 * that execs, so nothing of it outlives the exec unbanned — and execs `argv`
 * with exactly `env`. The runner keeps AF_UNIX for its own socket; everything
 * it starts runs under the filter, containers and systemd alike. Not
 * `setpriv --seccomp-filter`: the bare-metal hosts (Ubuntu 22.04 and 24.04,
 * Debian 11 and 12) ship util-linux older than 2.41. Nothing on disk for a
 * process to rewrite before the next one starts. The loader reads its argv
 * from /proc/self/cmdline: `bun -e` drops a `--` from process.argv.
 * `confined` (a worker or an edge invocation, ADR 0062 d6): the job's filter, and no
 * write to disk (`noDiskSource`), without the rest of a job's jail or RLIMIT_CPU — no new process (a child would outlive the kill and,
 * in containers, the uid's release), no ptrace or another process's memory,
 * signals to itself alone (on systemd it shares its runner's uid).
 */
export function socketBanned(
  argv: string[],
  env: Record<string, string>,
  opts: { confined?: boolean } = {},
): { argv: string[]; env: Record<string, string> } {
  if (!opts.confined) return loaded(loaderSource(socketBanFilter(), [], null), argv, env);
  const { bytes, pidOffsets } = jobFilter();
  return loaded(loaderSource(bytes, pidOffsets, 'no-disk'), argv, env);
}

/**
 * A job's process (ADR 0062 d6): the same loader, run last before the job's
 * own Bun — after the runner's wrap (socket ban, uid drop, rlimits), so the
 * wrap's tools need no rule — adding RLIMIT_CPU, Landlock (`jailSource`) and
 * the filter without process creation. Landlock, like seccomp, holds for the
 * thread that sets it and what it execs; the loader execs at once, so the job
 * starts with both and nothing of the loader runs after.
 */
export function jailed(
  argv: string[],
  env: Record<string, string>,
  cpuSeconds: number,
): { argv: string[]; env: Record<string, string> } {
  if (!Number.isInteger(cpuSeconds) || cpuSeconds < 1) throw new Error('cpuSeconds must be ≥ 1');
  return loaded(
    (() => {
      const { bytes, pidOffsets } = jobFilter();
      return loaderSource(bytes, pidOffsets, { cpuSeconds });
    })(),
    argv,
    env,
  );
}

function loaded(
  source: string,
  argv: string[],
  env: Record<string, string>,
): { argv: string[]; env: Record<string, string> } {
  return {
    argv: [process.execPath, '-e', source, ...argv],
    env: {
      BUN_BE_BUN: '1',
      [EXEC_ENV]: JSON.stringify(env),
      // To find argv[0] as spawn did: the child's PATH, else the runner's.
      PATH: env.PATH ?? process.env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin',
    },
  };
}

/**
 * Whether this kernel enforces Landlock: its ABI version, or 0 and why not.
 * A job needs it (`jailed`); the engine asks before claiming one, so jobs wait,
 * saying why, instead of failing each run. Asked once per process.
 */
/** Why not: this OS, the binary's libc through `bun:ffi`, or the kernel. */
export interface LandlockStatus {
  abi: number;
  why: string | null;
  cause: 'platform' | 'libc' | 'kernel' | null;
}
let status: LandlockStatus | null = null;
export function landlockStatus(): LandlockStatus {
  status ??= probeLandlock();
  return status;
}
export const landlockAbi = (): number => landlockStatus().abi;

/** `libc` is a parameter for the test that it is told apart from the kernel. */
export function probeLandlock(libc = 'libc.so.6'): LandlockStatus {
  if (process.platform !== 'linux') {
    return {
      abi: 0,
      why: `jobs need Linux with Landlock; this host is ${process.platform}`,
      cause: 'platform',
    };
  }
  const { dlopen, FFIType: T, read } = require('bun:ffi') as typeof import('bun:ffi');
  const open = () =>
    dlopen(libc, {
      syscall: { args: [T.i64, T.u64, T.u64, T.u64], returns: T.i64 },
      __errno_location: { returns: T.ptr },
    });
  let lib: ReturnType<typeof open>;
  try {
    lib = open();
  } catch (err) {
    return {
      abi: 0,
      why: `${libc} cannot be loaded through bun:ffi (${(err as Error).message}): the job loader needs it to set Landlock and seccomp`,
      cause: 'libc',
    };
  }
  try {
    const abi = Number(lib.symbols.syscall(LANDLOCK.create, 0, 0, 1));
    if (abi < 1) {
      const errno = read.i32(lib.symbols.__errno_location()!, 0);
      const cause =
        errno === 38
          ? 'not built into this kernel (ENOSYS; Linux 5.13+)'
          : errno === 95
            ? 'built in but not enabled: add "landlock" to the lsm= boot parameter (EOPNOTSUPP)'
            : errno === 1
              ? 'refused by a seccomp profile (EPERM): allow landlock_create_ruleset'
              : `errno ${errno}`;
      return { abi: 0, why: `this kernel enforces no Landlock: ${cause}`, cause: 'kernel' };
    }
    if (abi > LANDLOCK_KNOWN_ABI) {
      console.warn(
        `[jobs] Landlock ABI ${abi} is newer than the ${LANDLOCK_KNOWN_ABI} this engine knows: ` +
          `jobs get ABI ${LANDLOCK_KNOWN_ABI}'s rules; rights a newer kernel adds are not handled`,
      );
    }
    return { abi, why: null, cause: null };
  } finally {
    lib.close();
  }
}

/**
 * What the check runs under the wrap: one `socket()` per family through libc,
 * printed as the descriptor, or -1 with errno. AF_SMC is the one a deny-list
 * missed; AF_UNIX is the one systemd's RestrictAddressFamilies leaves the
 * runner, and so tells the filter from the unit alone.
 */
export const SOCKET_BAN_PROBE = `const { dlopen, FFIType, ptr, read } = require('bun:ffi');
const { symbols: c } = dlopen('libc.so.6', {
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  syscall: { args: [FFIType.i64, FFIType.i64, FFIType.ptr], returns: FFIType.i64 },
  __errno_location: { returns: FFIType.ptr },
});
const out = {};
for (const [name, family] of [['AF_INET', 2], ['AF_INET6', 10], ['AF_SMC', 43], ['AF_UNIX', 1]]) {
  const fd = c.socket(family, 1, 0);
  out[name] = fd >= 0 ? 'fd ' + fd : 'errno ' + read.i32(c.__errno_location(), 0);
}
// io_uring_setup (425 on x86_64 and aarch64) with valid params: IORING_OP_SOCKET
// opens sockets past a socket() ban, and systemd ignores an unknown filter name.
const ring = Number(c.syscall(425, 1, ptr(new Uint8Array(120))));
out.io_uring = ring >= 0 ? 'fd ' + ring : 'errno ' + read.i32(c.__errno_location(), 0);
console.log(JSON.stringify(out));`;

type Wrap = (
  argv: string[],
  opts: { env: Record<string, string> },
) => { argv: string[]; env?: Record<string, string>; release?: () => void };
type SpawnSync = (
  argv: string[],
  env: Record<string, string>,
) => { exitCode: number | null; stdout: Buffer; stderr?: Buffer };

/**
 * Run `SOCKET_BAN_PROBE` through the runner's own wrap, the way a runtime
 * starts; the refusal, or null when no family opened. Only the wrap's filter
 * refuses AF_UNIX (EACCES); the others may also meet the unit's
 * RestrictAddressFamilies first (EAFNOSUPPORT): a failure is a failure
 * whatever its errno. No warning-only mode: a runner that cannot ban sockets
 * serves nothing (ADR 0023 decision 3).
 */
export function checkSocketBan(
  wrap: Wrap,
  run: SpawnSync = (argv, env) => Bun.spawnSync(argv, { stderr: 'pipe', cwd: '/', env }),
): string | null {
  // bun:ffi needs the JIT, which JSC turns off when its default executable
  // reservation does not fit the wrap's RLIMIT_AS (measured: "bun:ffi
  // requires the JIT" under 1024 MB). Ignored by a Bun that drops the
  // option: the probe then fails, and the runner refuses to start.
  const probeEnv = {
    BUN_BE_BUN: '1',
    BUN_JSC_jitMemoryReservationSize: String(64 << 20),
    // The wrap's argv[0] is prlimit/setpriv, resolved from PATH.
    PATH: process.env.PATH ?? '/usr/sbin:/usr/bin:/sbin:/bin',
  };
  const { argv, env, release } = wrap([process.execPath, '-e', SOCKET_BAN_PROBE], {
    env: probeEnv,
  });
  let r: ReturnType<SpawnSync>;
  try {
    r = run(argv, env ?? probeEnv);
  } finally {
    release?.();
  }
  let got: Record<string, string> | null = null;
  try {
    got = JSON.parse(r.stdout.toString().trim().split('\n').at(-1) ?? '');
  } catch {
    /* reported below */
  }
  const opened = got ? Object.entries(got).filter(([, v]) => !v.startsWith('errno ')) : [];
  if (r.exitCode === 0 && got && Object.keys(got).length === 5 && opened.length === 0) return null;
  const why = got
    ? opened.map(([family, v]) => `${family}: ${v}`).join(', ')
    : r.stderr?.toString().trim() || `exit ${r.exitCode}`;
  return (
    `the runner cannot ban sockets for the processes it starts (${why}): ` +
    'the runner loads the filter through bun:ffi (glibc libc.so.6) and prctl(PR_SET_SECCOMP), ' +
    'which the kernel must allow (CONFIG_SECCOMP_FILTER)'
  );
}
