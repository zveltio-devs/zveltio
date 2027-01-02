/**
 * The job runner (ADR 0022, ADR 0062 d6): one fresh Bun process per run. The
 * bootstrap is the main module (`-e`) and `jobs.js` is imported from the first
 * stdin line as a `data:` URL, so the process needs no file of its own.
 *
 * Bun has no permission flags: what the job's process may do is what the
 * kernel lets it. Before the job's Bun starts, the loader (`jailed`,
 * socket-ban.ts) sets RLIMIT_CPU, Landlock (it reads and executes the binary
 * and its libraries, nothing else: no other file, no directory, no write) and a
 * seccomp filter (no socket, no new process). Its environment is BUN_BE_BUN
 * alone. Everything the job reaches is a request to the engine: one JSON line
 * per message on stdin/stdout, answered by `call`, which the caller binds to
 * the job's principal, tenant and declared collections. The child supplies
 * only the arguments of a call, never who it acts as.
 *
 * Where it runs (ADR 0023 decision 2): on the `runner` transport, in the
 * extension's own runner, under the runner's uid drop and socket ban, the
 * loader last; the engine writes `JOB <memoryMb> <timeoutSeconds>` and then
 * speaks the same lines over the runner's socket, and the runner ends with one
 * `{"runner":…}` line saying how the process ended. On `process` (development,
 * tests), as the engine's child, under the same loader. Production never runs
 * one as the engine's child: there the jobs wait (`jobPlacement`), as they do
 * on a kernel without Landlock (`jobsWait`).
 *
 * Ceilings, each of which kills the child (SIGKILL) and fails the run: the
 * wall clock (`timeoutSeconds`), memory, 1,000 host calls,
 * 16 MiB of stdout besides the bytes a call carries, 192 MiB of those, a line
 * over 48 MiB, a malformed line. Memory is bounded two ways: a cgroup caps
 * everything where there is one (a local scope, the runner unit's MemoryMax);
 * and the process that spawned the child reads its resident size from /proc
 * and kills it past the budget — on the runner, the runner, since the engine
 * cannot see that process. No RLIMIT_AS: in a container it would cap a job's
 * heap near 300 MB whatever its `memoryMb` (measured, `limitArgv`).
 */

import { isProduction } from '../operational-modes.js';
import { readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { spawn } from 'bun';
import { cgroupLimitAvailable, limitedCommand } from '../edge-functions/subprocess-runner.js';
import { extensionTransport } from '../worker-extension-transport.js';
import type { RouteWrap } from '../ext-runner.js';
import { jailed, landlockStatus } from '../socket-ban.js';

export const RUNNER_LIMITS = {
  hostCalls: 1000,
  /**
   * `tcp.read` and `tcp.write`, counted apart: a protocol exchange is many
   * small ones. The relay's byte ceiling and the wall clock bound them too.
   */
  streamCalls: 20_000,
  /** Everything the job writes but the payloads `payloadBytes` counts. */
  stdoutBytes: 16 * 1024 * 1024,
  /**
   * The base64 payload of `files.put`, `tcp.write` (ADR 0031) and `mail.send`, counted apart:
   * what each carries is bounded by its own budget (64 MiB of files, 64 MiB of
   * tcp per run), which a 16 MiB channel would cap at 12. This bounds what the
   * engine reads for calls those budgets then refuse.
   */
  payloadBytes: 192 * 1024 * 1024,
  /** One line while it is read: a call's payload (32 MiB of file, base64) and its envelope. */
  lineBytes: 48 * 1024 * 1024,
  /** Bun's own resident size before a job allocates anything, added to `memoryMb`. */
  runtimeMb: 64,
  stderrTail: 2048,
  watchdogMs: 50,
};

/**
 * RLIMIT_CPU: a backstop for a child nobody supervises any more (its runner or
 * engine died mid-loop), not the timeout — the runtime's threads spend CPU faster than
 * the wall clock, and a limit at `timeoutSeconds` killed runs before it fired.
 */
const cpuSeconds = (timeoutSeconds: number) => 2 * timeoutSeconds;

/**
 * A payload's bytes, from canonical base64 only. `Buffer.from(…, 'base64')`
 * skips what it cannot read, so a malformed payload would be stored as some
 * other bytes rather than refused.
 */
export function fromBase64Strict(text: string, what: string): Buffer {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error(`${what} must be base64`);
  }
  return Buffer.from(text, 'base64');
}

/** The host calls a job may make; nothing else reaches the engine. */
export const HOST_CALLS = [
  'collections.read',
  'collections.list',
  'collections.insert',
  'collections.update',
  'collections.delete',
  'collections.catalog',
  'fetch',
  'egress.slot',
  'tcp.connect',
  'tcp.read',
  'tcp.write',
  'tcp.startTls',
  'tcp.close',
  'files.put',
  'files.get',
  'files.expire',
  'pdf.render',
  'mail.send',
  'enqueue',
] as const;
export type HostCall = (typeof HOST_CALLS)[number];

export interface RunnerRun {
  /** The extension whose runner runs it, on the `runner` transport. */
  extName: string;
  /** The verified bytes of the extension's `jobs.js`. */
  code: Uint8Array;
  job: string;
  input: unknown;
  timezone: string;
  memoryMb: number;
  timeoutSeconds: number;
  /** Answers one host call; a throw is handed back to the job as its error. */
  call: (name: HostCall, args: unknown[]) => Promise<unknown>;
  /** Aborted on unload: the child is killed and the run fails. */
  signal?: AbortSignal;
}

/**
 * The child's side. Static: nothing of the run is interpolated into it; the
 * job's name, input, time zone and code arrive as the first stdin line.
 */
export const RUNNER_BOOTSTRAP = `
const enc = new TextEncoder();
const write = (s) => new Promise((resolve) => process.stdout.write(s, resolve));
let queue = Promise.resolve();
const send = (m) => (queue = queue.then(() => write(JSON.stringify(m) + "\\n")));
// The channel is stdout: the job console goes to stderr, so a log line never corrupts it.
for (const k of ["log", "info", "debug", "trace", "dir", "dirxml", "table", "group", "groupCollapsed"]) {
  console[k] = (...a) => console.error(...a);
}
const b64 = (u8) => {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => {
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
};
const pending = new Map();
let next = 0;
const call = (name, args) =>
  new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    send({ id, call: name, args });
  });
const host = Object.freeze({
  collections: Object.freeze({
    read: (c, id) => call("collections.read", [c, id]),
    list: (c, q) => call("collections.list", [c, q ?? {}]),
    insert: (c, d) => call("collections.insert", [c, d]),
    update: (c, id, d, o) => call("collections.update", [c, id, d, o ?? {}]),
    delete: (c, id) => call("collections.delete", [c, id]),
    // Refused by the engine: only an action whose reads list "*" has it (ADR 0047).
    catalog: () => call("collections.catalog", []),
  }),
  egress: Object.freeze({
    // The operator binding of a declared slot (ADR 0026), [] while unbound.
    slot: (name) => call("egress.slot", [name]),
    // A byte stream the engine opens to a host:port bound to a tcp slot (ADR
    // 0026 amendment): this process still opens no socket.
    connect: async (slot, opts) => {
      const o = opts || {};
      const id = await call("tcp.connect", [slot, { host: o.host, port: o.port, tls: o.tls }]);
      return Object.freeze({
        read: async (max) => {
          const v = await call("tcp.read", [id, max === undefined ? 65536 : max]);
          return v === null ? null : unb64(v);
        },
        write: async (data) => {
          await call("tcp.write", [id, b64(typeof data === "string" ? enc.encode(data) : data)]);
        },
        startTls: async () => {
          await call("tcp.startTls", [id]);
        },
        close: async () => {
          await call("tcp.close", [id]);
        },
      });
    },
  }),
  // The stored files its user handed it (ADR 0032), checked by the engine.
  files: Object.freeze({
    put: (bytes) => call("files.put", [b64(bytes)]),
    get: async (id) => {
      const f = await call("files.get", [id]);
      return f === null ? null : { ...f, bytes: unb64(f.bytes) };
    },
    expire: (rule) => call("files.expire", [rule]),
  }),
  // The engine renders and sends (ADR 0092); the mail call answers a job that declares "mail".
  pdf: Object.freeze({
    render: async (html, options) => unb64(await call("pdf.render", [html, options ?? {}])),
  }),
  mail: Object.freeze({
    send: async (message) => {
      const { attachments = [], ...rest } = message;
      await call("mail.send", [
        { ...rest, attachments: attachments.map(({ content, ...a }) => a) },
        attachments.map((a) => b64(typeof a.content === "string" ? enc.encode(a.content) : a.content)),
      ]);
    },
  }),
  // Another job of the extension, one its manifest entry lists (ADR 0107).
  enqueue: (job, input) => call("enqueue", [job, input]),
  // The engine performs it (ADR 0022 decision 3): this process opens no socket.
  fetch: async (input, init) => {
    const req = new Request(input, init);
    // The engine follows redirects, each hop held to the egress list; it offers no other mode.
    if (req.redirect !== "follow") throw new TypeError("host.fetch follows redirects only");
    const signal = init && init.signal;
    if (signal) {
      signal.throwIfAborted();
      return Promise.race([
        host.fetch(input, { ...init, signal: undefined }),
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      ]);
    }
    const body = req.method === "GET" || req.method === "HEAD" ? null : b64(new Uint8Array(await req.arrayBuffer()));
    const a = await call("fetch", [{ url: req.url, method: req.method, headers: [...req.headers], body }]);
    const nullBody = [101, 103, 204, 205, 304].includes(a.status);
    const res = new Response(nullBody ? null : unb64(a.body), { status: a.status, statusText: a.statusText, headers: a.headers });
    Object.defineProperty(res, "url", { value: a.url });
    Object.defineProperty(res, "redirected", { value: a.redirected });
    return res;
  },
});
async function run(start) {
  let done;
  try {
    const mod = await import("data:text/javascript;base64," + start.code);
    const fn = (mod.default ?? {})[start.job];
    if (typeof fn !== "function") throw new Error("jobs.js exports no job " + JSON.stringify(start.job));
    await fn(start.input, { ...host, timezone: start.timezone });
    done = { done: true, ok: true };
  } catch (e) {
    done = { done: true, error: String((e && e.message) || e) };
  }
  send(done);
}
let buf = "";
let started = false;
for await (const chunk of Bun.stdin.stream().pipeThrough(new TextDecoderStream())) {
  buf += chunk;
  // The bytes of a file come as one long line: look for its end only in a chunk that has one.
  if (!chunk.includes("\\n")) continue;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (!started) {
      started = true;
      run(m);
      continue;
    }
    const p = pending.get(m.id);
    if (!p) continue;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value);
    else p.reject(Object.assign(new Error(m.error.message), { code: m.error.code, status: m.error.status }));
  }
}
// stdin closed: the engine ended the run, or died. Either way, so does this.
process.exit(0);
`;

/**
 * Where a run goes: the extension's runner, or (development) the engine's
 * child. Throws in production on the `process` transport, which would run
 * the job under the engine's uid (ADR 0023 decision 2): its jobs wait.
 */
export function jobPlacement(): 'runner' | 'process' {
  const t = extensionTransport();
  if (t === 'process' && isProduction()) {
    throw new Error(
      'in production a job runs only on the extension runner; ZVELTIO_EXT_TRANSPORT=process ' +
        "would run it under the engine's uid: unset it",
    );
  }
  return t;
}

const NO_LANDLOCK = 'without it a job could read every file its uid can, so';

/**
 * Why no runner job is claimed now, or null (ADR 0062 d6). Production on the
 * `process` transport would run them under the engine's uid (ADR 0023
 * decision 2); there, in development, the engine spawns the job, so its own
 * kernel answers for Landlock. On the `runner` transport each runner answers
 * for itself (`runnerAnswers`, `runnerWaits`).
 */
export function allJobsWait(): string | null {
  try {
    if (jobPlacement() === 'runner') return null;
  } catch (err) {
    return (err as Error).message;
  }
  const { why } = landlockStatus();
  return why && `${why}; ${NO_LANDLOCK} jobs wait`;
}

/** Per extension, why its runner runs no job: it said it has no Landlock. */
const runnerWaits = new Map<string, string>();

/** Forget what `extName`'s runner said (its jobs are unregistered). */
export function forgetRunnerWait(extName: string): void {
  runnerWaits.delete(extName);
}

/**
 * Why runner jobs wait now, or null: `allJobsWait`, else each runner that said
 * it cannot jail a job, by extension. Neither is a weaker mode: the jobs stay
 * queued, and this says why, in the log and in /api/admin/extensions/health
 * (`runner_jobs_wait`).
 */
export function jobsWait(): string | null {
  const all = allJobsWait();
  if (all || runnerWaits.size === 0) return all;
  return [...runnerWaits].map(([ext, why]) => `${ext}'s runner: ${why}`).join('; ');
}

/** When each extension's runner start began, until it succeeds (`runnerAnswers`). */
const runnerStarts = new Map<string, number>();
const RUNNER_RESTART_MS = 30_000;

/**
 * Whether `extName`'s runner answers now (`up`; always, when none is needed:
 * `process`), or why not. The pump asks before claiming from its queues: a run
 * claimed while the runner is down would fail, spend a retry, and after enough
 * of them be dropped (ADR 0022: without a way to run them, jobs wait). Its
 * socket first, with the `STATUS` question, which spawns nothing on the runner:
 * a runner that says it has no Landlock where its jobs would run (a container
 * whose seccomp profile refuses it, ADR 0062 d6) is `wait`, and `jobsWait`
 * names it. When nothing listens and `wanted` says a job waits, the runner is
 * started (systemd: `systemctl start`; again at most every 30 s while one fails),
 * in the background: a dead runner never holds up the claims of another
 * extension, and `started` runs once it is up. When no job waits it is left
 * down (`idle`): an extension's unit stopped for idleness stays stopped until a
 * job needs it (ADR 0062 d3).
 */
export async function runnerAnswers(
  extName: string,
  wanted: () => Promise<boolean> = async () => true,
  started: () => void = () => {},
): Promise<'up' | 'wait' | 'idle' | 'down'> {
  if (jobPlacement() !== 'runner') return 'up';
  const { runnerSocketFor, runnerStatus, startRunner } = await import('../ext-runner.js');
  const status = await runnerStatus(runnerSocketFor(extName));
  if (status) {
    const { why } = status.landlock;
    if (!why) runnerWaits.delete(extName);
    else runnerWaits.set(extName, `${why}; ${NO_LANDLOCK} its jobs wait`);
    return why ? 'wait' : 'up';
  }
  if (!(await wanted())) {
    runnerWaits.delete(extName);
    return 'idle';
  }
  if (Date.now() - (runnerStarts.get(extName) ?? 0) > RUNNER_RESTART_MS) {
    runnerStarts.set(extName, Date.now());
    void startRunner(extName).then(
      () => {
        runnerStarts.delete(extName);
        started();
      },
      (err: Error) => console.warn(`[ext-jobs] starting ${extName}'s runner: ${err.message}`),
    );
  }
  return 'down';
}

/** Run one job. Resolves when it succeeded; rejects, saying why, otherwise. */
export async function runJobProcess(r: RunnerRun): Promise<void> {
  return supervise(r, jobPlacement() === 'runner' ? await overRunner(r) : spawnLocal(r));
}

/** How a process ended, as far as the side that spawned it saw. */
interface Ended {
  /** The ceiling that killed it, when one did. */
  failure?: string;
  how: string;
  stderr: string;
}

/** A running job process: the engine's child, or one on the runner across a socket. */
interface JobProc {
  write(data: string | Uint8Array): void;
  /** The run is over: let the process go. */
  end(): void;
  kill(): void;
  stdout: AsyncIterable<Uint8Array>;
  exited: Promise<Ended>;
  /** Across the runner: its last `{"runner":…}` line says how the process ended. */
  remote?: boolean;
}

/** The job's Bun: this binary, the bootstrap its main module. */
const bunArgv = (): string[] => [process.execPath, '-e', RUNNER_BOOTSTRAP];

/**
 * Spawn `cmd` (the job's loader and Bun, under their ceilings) with the RSS
 * watchdog. The process gets fds 0-2 and nothing else.
 */
function spawnJob(cmd: string[], env: Record<string, string>, memoryMb: number): JobProc {
  const child = spawn({ cmd, cwd: '/', env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  let failure: string | undefined;
  // Under another uid a kill needs CAP_KILL; a throw must not take the caller down.
  const kill = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* gone, or not ours to kill: its exit or the connection's end settles the run */
    }
  };
  const budgetKb = (memoryMb + RUNNER_LIMITS.runtimeMb) * 1024;
  const watchdog =
    process.platform === 'linux'
      ? setInterval(() => {
          const kb = rssKb(child.pid);
          if (kb !== null && kb > budgetKb) {
            failure ??= `exceeded the memory limit of ${memoryMb} MB (memoryMb)`;
            kill();
          }
        }, RUNNER_LIMITS.watchdogMs)
      : null;
  let stderr = '';
  const stderrRead = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-RUNNER_LIMITS.stderrTail);
    }
  })();
  return {
    write(data) {
      try {
        child.stdin.write(data);
        child.stdin.flush();
      } catch {
        /* the child is gone; its exit settles the run */
      }
    },
    end: () => {
      try {
        child.stdin.end();
      } catch {
        /* already gone */
      }
    },
    kill,
    stdout: child.stdout,
    exited: child.exited.then(async () => {
      if (watchdog) clearInterval(watchdog);
      await stderrRead.catch(() => undefined);
      const how = child.signalCode
        ? `was killed by ${child.signalCode} (out of memory, or a ceiling outside the engine)`
        : `exited with code ${child.exitCode}`;
      return { failure, how, stderr: stderr.trim() };
    }),
  };
}

/** The `process` transport: the engine's child, under the ceilings this host can enforce. */
function spawnLocal(r: RunnerRun): JobProc {
  const useCgroup = cgroupLimitAvailable();
  const job = jailed(bunArgv(), { BUN_BE_BUN: '1' }, cpuSeconds(r.timeoutSeconds));
  // `limitedCommand` drops every ceiling for an argument with a quote in it; refuse instead.
  if (job.argv.some((a) => a.includes("'"))) throw new Error('the job command contains a quote');
  // Memory: the cgroup when there is one (no RLIMIT_AS, see the header) and the watchdog.
  const cmd = useCgroup
    ? limitedCommand(job.argv, r.memoryMb + RUNNER_LIMITS.runtimeMb, 0, true)
    : job.argv;
  // What systemd-run needs to create the scope, which the inner shell unsets.
  const env: Record<string, string> = { ...job.env };
  if (useCgroup) {
    for (const k of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
  }
  return spawnJob(cmd, env, r.memoryMb);
}

/**
 * The first line on a job connection: `JOB <memoryMb> <timeoutSeconds>`. The
 * runner tells it from an extension's channel by its first byte — a frame
 * starts with its length's top byte, at most 0x02 — and from an edge
 * invocation's `EDGE`.
 */
export const JOB_HEADER_TAG = 'JOB';

export function parseJobHeader(line: string): { memoryMb: number; timeoutSeconds: number } | null {
  const m = /^JOB ([1-9]\d{0,3}) ([1-9]\d{0,3})$/.exec(line);
  return m ? { memoryMb: Number(m[1]), timeoutSeconds: Number(m[2]) } : null;
}

/** The `runner` transport: the extension's runner spawns it; closing the connection kills it. */
async function overRunner(r: RunnerRun): Promise<JobProc> {
  // Untyped callers (scripts): the runner is the extension's, so no name, no run.
  if (typeof r.extName !== 'string' || !r.extName) {
    throw new Error('a job on the extension runner needs the name of its extension (extName)');
  }
  const { startRunner } = await import('../ext-runner.js');
  const path = await startRunner(r.extName).catch((err: Error) => {
    throw new Error(`the extension runner is unreachable: ${err.message}`);
  });
  const sock = connect(path);
  let failure: string | undefined;
  sock.on('error', (err) => {
    failure ??= `the extension runner (${path}): ${err.message}`;
  });
  sock.write(`${JOB_HEADER_TAG} ${r.memoryMb} ${r.timeoutSeconds}\n`);
  return {
    remote: true,
    write: (data) => {
      if (!sock.destroyed) sock.write(data);
    },
    end: () => sock.destroy(),
    kill: () => sock.destroy(),
    // Not the socket's own iterator: it throws on the destroy that ends a run.
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        // A reader that stopped (a ceiling) leaves the stream closed: later chunks are dropped.
        sock.on('data', (d: Buffer) => {
          try {
            c.enqueue(new Uint8Array(d));
          } catch {
            /* closed */
          }
        });
        sock.on('close', () => {
          try {
            c.close();
          } catch {
            /* closed */
          }
        });
      },
    }),
    exited: new Promise((resolve) =>
      sock.on('close', () =>
        resolve({ failure, how: 'ended without the runner saying how', stderr: '' }),
      ),
    ),
  };
}

/**
 * Runner side of one job connection (`first` holds the bytes read so far):
 * spawn the job's loader through `wrap` — the socket ban, and in containers the
 * uid drop and rlimits — without RLIMIT_AS, under the RSS watchdog; pipe the
 * connection to it; end with one `{"runner":…}` line. The child could print such
 * a line itself; it describes only its own run, and the runner's comes last.
 */
export function serveJobConnection(conn: Socket, first: Buffer, wrap: RouteWrap): void {
  let buf = first;
  let proc: JobProc | null = null;
  const report = (ended: Ended) => {
    if (!conn.destroyed) conn.end(`\n${JSON.stringify({ runner: ended })}\n`);
  };
  const start = (memoryMb: number, timeoutSeconds: number) => {
    let release: (() => void) | undefined;
    try {
      const job = jailed(bunArgv(), { BUN_BE_BUN: '1' }, cpuSeconds(timeoutSeconds));
      const wrapped = wrap(job.argv, { env: job.env, addressSpace: false });
      release = wrapped.release;
      proc = spawnJob(wrapped.argv, wrapped.env ?? job.env, memoryMb);
    } catch (err) {
      // The uid goes back, and the engine hears why now, not at its wall clock.
      release?.();
      return report({
        failure: `the runner could not start the job: ${(err as Error).message}`,
        how: '',
        stderr: '',
      });
    }
    const p = proc;
    p.write(buf);
    const relayed = (async () => {
      for await (const out of p.stdout) if (!conn.destroyed) conn.write(out);
    })();
    // After the last byte of its stdout: the status line is the connection's last.
    void Promise.all([p.exited, relayed.catch(() => undefined)]).then(([ended]) => {
      release?.();
      report(ended);
    });
  };
  const onData = (chunk: Buffer) => {
    if (proc) return proc.write(chunk);
    buf = Buffer.concat([buf, chunk]);
    const nl = buf.indexOf(10);
    if (nl === -1) {
      if (buf.length > 64) conn.destroy();
      return;
    }
    const header = parseJobHeader(buf.subarray(0, nl).toString('latin1'));
    if (!header) return void conn.destroy();
    buf = buf.subarray(nl + 1);
    start(header.memoryMb, header.timeoutSeconds);
  };
  const kill = () => proc?.kill();
  conn.on('close', kill);
  conn.on('error', kill);
  conn.on('data', onData);
  // The router paused the connection to read its first chunk.
  conn.resume();
  onData(Buffer.alloc(0));
}

/** One run, whichever side its process is on: the protocol and every ceiling the engine holds. */
function supervise(r: RunnerRun, proc: JobProc): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let failure: string | null = null;
    let outcome: { ok: true } | { error: string } | null = null;
    let reported: Partial<Ended> | null = null;
    let ended = false;
    let calls = 0;
    let streamCalls = 0;
    let stdoutBytes = 0;
    let payloadBytes = 0;
    const inFlight = new Set<Promise<void>>();

    const kill = (why: string) => {
      failure ??= why;
      proc.kill();
    };
    const write = (m: unknown) => {
      if (outcome || failure) return;
      proc.write(`${JSON.stringify(m)}\n`);
    };

    const timer = setTimeout(
      () => kill(`killed after the timeout of ${r.timeoutSeconds}s`),
      r.timeoutSeconds * 1000,
    );
    const onAbort = () => kill('the extension was unloaded while the job ran');
    r.signal?.addEventListener('abort', onAbort);
    if (r.signal?.aborted) onAbort();

    const answer = (id: number, name: HostCall, args: unknown[]) => {
      const p = r.call(name, args).then(
        (value) => write({ id, ok: true, value: value ?? null }),
        (err: { message?: string; code?: unknown; status?: unknown }) =>
          write({
            id,
            ok: false,
            error: {
              message: String(err?.message ?? err),
              code: typeof err?.code === 'string' ? err.code : undefined,
              status: typeof err?.status === 'number' ? err.status : undefined,
            },
          }),
      );
      inFlight.add(p);
      void p.finally(() => inFlight.delete(p));
    };

    const onLine = (line: string) => {
      // Killed: lines still buffered from the same chunk are not acted on.
      if (failure) return;
      let m: {
        id?: unknown;
        call?: unknown;
        args?: unknown;
        done?: unknown;
        ok?: unknown;
        error?: unknown;
        runner?: unknown;
      };
      try {
        m = JSON.parse(line);
      } catch {
        return kill('the job wrote a line that is not a message');
      }
      if (m === null || typeof m !== 'object')
        return kill('the job wrote a line that is not a message');
      // A file's or a stream's bytes count apart from the channel (ADR 0031).
      const carried = !Array.isArray(m.args)
        ? undefined
        : m.call === 'files.put'
          ? m.args[0]
          : m.call === 'tcp.write'
            ? m.args[1]
            : m.call === 'mail.send' && Array.isArray(m.args[1])
              ? m.args[1].join('')
              : undefined;
      const payload = typeof carried === 'string' ? carried.length : 0;
      payloadBytes += payload;
      stdoutBytes += Buffer.byteLength(line) + 1 - payload;
      if (payloadBytes > RUNNER_LIMITS.payloadBytes) {
        return kill(`more than ${RUNNER_LIMITS.payloadBytes} bytes of file and stream payload`);
      }
      if (stdoutBytes > RUNNER_LIMITS.stdoutBytes) {
        return kill(`more than ${RUNNER_LIMITS.stdoutBytes} bytes on stdout`);
      }
      if (proc.remote && m.runner && typeof m.runner === 'object') {
        // The last one wins: the runner's own comes after the child's stdout ends.
        const s = m.runner as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
        reported = { failure: str(s.failure), how: str(s.how), stderr: str(s.stderr) };
        return;
      }
      if (m.done === true) {
        if (ended) return kill('the job ended twice');
        ended = true;
        const result =
          m.ok === true ? { ok: true as const } : { error: String(m.error ?? 'failed') };
        // Calls in flight finish first; one sent after `done` is refused below.
        void Promise.allSettled([...inFlight]).then(() => {
          outcome = result;
          proc.end();
        });
        return;
      }
      if (ended) return kill('the job called the engine after it ended');
      if (
        typeof m.id !== 'number' ||
        !(HOST_CALLS as readonly unknown[]).includes(m.call) ||
        !Array.isArray(m.args)
      ) {
        return kill('the job sent a malformed host call');
      }
      if (m.call === 'tcp.read' || m.call === 'tcp.write') {
        if (++streamCalls > RUNNER_LIMITS.streamCalls) {
          return kill(`more than ${RUNNER_LIMITS.streamCalls} tcp reads and writes in one run`);
        }
      } else if (++calls > RUNNER_LIMITS.hostCalls) {
        return kill(`more than ${RUNNER_LIMITS.hostCalls} host calls in one run`);
      }
      answer(m.id, m.call as HostCall, m.args);
    };

    void (async () => {
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of proc.stdout) {
        // Counted per line, in `onLine`; a line still being read is bounded here.
        const text = decoder.decode(chunk, { stream: true });
        let from = 0;
        for (let nl = text.indexOf('\n'); nl >= 0 && !failure; nl = text.indexOf('\n', from)) {
          const line = buf + text.slice(from, nl);
          buf = '';
          from = nl + 1;
          if (line) onLine(line);
        }
        buf += text.slice(from);
        if (buf.length > RUNNER_LIMITS.lineBytes) {
          kill(`a line of more than ${RUNNER_LIMITS.lineBytes} bytes on stdout`);
          break;
        }
      }
    })();

    const code = Buffer.from(r.code).toString('base64');
    write({ job: r.job, input: r.input, timezone: r.timezone, code });

    void proc.exited.then(async (st) => {
      clearTimeout(timer);
      r.signal?.removeEventListener('abort', onAbort);
      // Bounded: the child is gone, and a stalled call must not hold the slot forever.
      await Promise.race([Promise.allSettled([...inFlight]), Bun.sleep(10_000)]);
      const stderr = (reported?.stderr ?? st.stderr).slice(-RUNNER_LIMITS.stderrTail).trim();
      const tail = stderr ? ` — stderr: ${stderr}` : '';
      const why = failure ?? reported?.failure ?? st.failure;
      if (why) return reject(new Error(`${why}${tail}`));
      if (outcome && 'ok' in outcome) return resolve();
      if (outcome) return reject(new Error(`${outcome.error}${tail}`));
      reject(new Error(`the job process ${reported?.how ?? st.how} before it ended${tail}`));
    });
  });
}

/** Resident size of `pid` in KiB, from /proc; null when it cannot be read. */
function rssKb(pid: number): number | null {
  try {
    const m = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}
