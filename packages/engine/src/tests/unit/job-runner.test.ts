/**
 * The job runner (ADR 0022, ADR 0062 d6), a real Bun process per run under its
 * loader: what the child is refused by the kernel (Landlock, the seccomp
 * filter), how each ceiling ends a run, and that every call reaches the engine
 * only as a message `call` answers. Every case runs twice: as the engine's
 * child (`process`), and across the extension runner (`runner`, ADR 0023
 * decision 2) — `routeConnection` on a socket in this process, the code
 * `zveltio ext-runner` serves with, minus the uid drop and the outer socket ban
 * its wrap adds (ext-runner-{standalone,compose,systemd}.sh prove those). Linux
 * with Landlock only: elsewhere jobs wait (`jobsWait`), and so do these.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn } from 'bun';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fromBase64Strict,
  RUNNER_BOOTSTRAP,
  RUNNER_LIMITS,
  jobPlacement,
  parseJobHeader,
  runJobProcess,
  jobsWait,
  runnerAnswers,
  serveJobConnection,
  type HostCall,
} from '../../lib/extensions/job-runner.js';
import { routeConnection } from '../../lib/ext-runner.js';
import { landlockAbi } from '../../lib/socket-ban.js';
import { cgroupLimitAvailable } from '../../lib/edge-functions/subprocess-runner.js';

let transport: 'process' | 'runner' = 'process';
const sockDir = mkdtempSync(join(tmpdir(), 'zv-job-runner-test-'));
const sock = join(sockDir, 'runner.sock');
let server: Server;
/** What the runner's wrap was asked for, per job connection. */
const wrapped: { argv: string[]; addressSpace?: boolean }[] = [];
let wrapThrows = false;
let released = 0;
const saved = {
  transport: process.env.ZVELTIO_EXT_TRANSPORT,
  socket: process.env.ZVELTIO_EXT_RUNNER_SOCKET,
  env: process.env.NODE_ENV,
};
function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
const code = (src: string) => new TextEncoder().encode(src);
const job = (body: string) => code(`export default { j: async (input, host) => { ${body} } };`);

async function run(
  src: Uint8Array,
  opts: {
    call?: (n: HostCall, a: unknown[]) => Promise<unknown>;
    memoryMb?: number;
    timeoutSeconds?: number;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  try {
    process.env.ZVELTIO_EXT_TRANSPORT = transport;
    await runJobProcess({
      extName: 'acme/jobs',
      code: src,
      job: 'j',
      input: { n: 1 },
      timezone: 'Europe/Bucharest',
      memoryMb: opts.memoryMb ?? 64,
      timeoutSeconds: opts.timeoutSeconds ?? 10,
      signal: opts.signal,
      call: opts.call ?? (async () => null),
    });
    return 'ok';
  } catch (err) {
    return (err as Error).message;
  }
}

const jailed = process.platform === 'linux' && landlockAbi() > 0;
// What a job asks of the kernel, through FFI as hostile native code would.
const ffi = `const { dlopen, FFIType: T, ptr, read } = await import('bun:ffi');
  const { symbols: c } = dlopen('libc.so.6', {
    open: { args: [T.ptr, T.i32], returns: T.i32 },
    socket: { args: [T.i32, T.i32, T.i32], returns: T.i32 },
    getrlimit: { args: [T.i32, T.ptr], returns: T.i32 },
    kill: { args: [T.i32, T.i32], returns: T.i32 },
    syscall: { args: [T.i64, T.i64, T.i64, T.i64, T.i64], returns: T.i64 },
    __errno_location: { returns: T.ptr },
  });
  const errno = () => read.i32(c.__errno_location(), 0);
  const nr = (x64, arm64) => (process.arch === 'x64' ? x64 : arm64);
  const res = (v) => (Number(v) >= 0 ? 'ok' : 'errno ' + errno());`;

beforeAll(async () => {
  server = createServer((conn) =>
    routeConnection(conn, {
      // An extension's channel is piped to its program unchanged; `cat` echoes it.
      workerArgv: ['cat'],
      childEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      wrap: (argv, opts) => {
        wrapped.push({ argv, addressSpace: opts?.addressSpace });
        if (wrapThrows) throw new Error('setpriv: not found');
        return { argv, release: () => void released++ };
      },
      serveEdge: (c) => c.destroy(),
      serveJob: serveJobConnection,
    }),
  );
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  process.env.ZVELTIO_EXT_RUNNER_SOCKET = sock;
}, 120_000);

afterAll(async () => {
  restore('ZVELTIO_EXT_TRANSPORT', saved.transport);
  restore('ZVELTIO_EXT_RUNNER_SOCKET', saved.socket);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(sockDir, { recursive: true, force: true });
});

for (const t of ['process', 'runner'] as const) {
  describe(`over ${t}`, () => {
    beforeAll(() => {
      transport = t;
    });

    describe('a job reaches nothing but the engine', () => {
      const fs = `const fs = await import('node:fs');`;
      const refused: [string, string, RegExp][] = [
        [
          'fetch to any host',
          `await fetch('http://1.1.1.1/');`,
          /EACCES|Unable to connect|FailedToOpenSocket/,
        ],
        ['a name lookup', `await fetch('https://example.com/');`, /EAI_|EACCES|DNS/],
        [
          'a raw socket',
          `const net = await import('node:net');
           await new Promise((res, rej) => net.createConnection(5432, '127.0.0.1').on('connect', res).on('error', rej));`,
          /EACCES/,
        ],
        [
          'native code (FFI) a socket or a file',
          `${ffi} throw new Error('socket ' + c.socket(2, 1, 0) + ' errno ' + errno() + ', open ' + c.open(ptr(Buffer.from('/etc/passwd\\0')), 0) + ' errno ' + errno());`,
          /^socket -1 errno 13, open -1 errno 13$/,
        ],
        [
          'the environment',
          `throw new Error('env: ' + Object.keys(process.env).join(','));`,
          /^env: BUN_BE_BUN$/,
        ],
        ['any read', `${fs} fs.readFileSync('/etc/passwd');`, /EACCES/],
        ['a listing', `${fs} fs.readdirSync('/');`, /EACCES/],
        [
          'the engine process',
          `${fs} fs.readFileSync('/proc/' + process.ppid + '/environ');`,
          /EACCES/,
        ],
        ['a write', `${fs} fs.writeFileSync('/tmp/zv-job-write', 'x');`, /EACCES/],
        ['a subprocess', `Bun.spawnSync(['/bin/sh', '-c', 'true']);`, /EACCES/],
        ['a child process', `(await import('node:child_process')).execSync('true');`, /EACCES/],
        ['a package import', `await import('lodash');`, /Cannot find package/],
        [
          'an https: import',
          `await import('https://deno.land/std/version.ts');`,
          /ENOENT|Cannot find/,
        ],
      ];
      for (const [what, body, why] of refused) {
        it.skipIf(!jailed)(
          `refuses ${what}`,
          async () => {
            expect(await run(job(body))).toMatch(why);
          },
          20_000,
        );
      }

      // The filter, on every kernel (Landlock scopes signals only from ABI 6):
      // EACCES is the filter's; Landlock's own refusal would be EPERM.
      it.skipIf(!jailed)(
        'signals nothing but itself',
        async () => {
          const out = await run(
            job(`${ffi}
            const own = process.pid;
            throw new Error([
              res(c.kill(process.ppid, 0)), res(c.kill(0, 0)), res(c.kill(-1, 0)),
              res(c.syscall(nr(200, 130), own, 0, 0, 0)), // tkill
              res(c.syscall(nr(234, 131), process.ppid, process.ppid, 0, 0)), // tgkill
              res(c.syscall(424, 3, 0, 0, 0)), // pidfd_send_signal
              res(c.kill(own, 0)), res(c.syscall(nr(234, 131), own, own, 0, 0)),
            ].join(','));`),
          );
          expect(out).toBe('errno 13,errno 13,errno 13,errno 13,errno 13,errno 13,ok,ok');
        },
        20_000,
      );

      it.skipIf(!jailed)(
        'reaches into no other process: ptrace, process_vm_*, pidfd',
        async () => {
          const out = await run(
            job(`${ffi}
            const p = process.ppid;
            const buf = new Uint8Array(16);
            const iov = new BigUint64Array([BigInt(ptr(buf)), 16n]);
            throw new Error([
              res(c.syscall(nr(101, 117), 16, p, 0, 0)), // ptrace(PTRACE_ATTACH)
              res(c.syscall(nr(310, 270), p, BigInt(ptr(iov)), 1, BigInt(ptr(iov)))), // process_vm_readv
              res(c.syscall(nr(311, 271), p, BigInt(ptr(iov)), 1, BigInt(ptr(iov)))), // process_vm_writev
              res(c.syscall(434, p, 0, 0, 0)), // pidfd_open
              res(c.syscall(438, 0, 0, 0, 0)), // pidfd_getfd
            ].join(','));`),
          );
          expect(out).toBe('errno 13,errno 13,errno 13,errno 13,errno 13');
        },
        20_000,
      );

      it.skipIf(!jailed)(
        'runs under RLIMIT_CPU at twice its timeout, and keeps threads',
        async () => {
          const out = await run(
            job(`${ffi}
            const lim = new BigUint64Array(2);
            if (c.getrlimit(0, ptr(lim)) !== 0) throw new Error('getrlimit');
            await new Promise((r) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(1)']))); w.onmessage = r; });
            // A collection stops the other threads, which signals them (tgkill to its own pid).
            for (let i = 0; i < 20; i++) { const a = []; for (let j = 0; j < 2e4; j++) a.push({ j }); Bun.gc(true); }
            throw new Error('cpu ' + lim[0] + ' ' + lim[1]);`),
            { timeoutSeconds: 7 },
          );
          expect(out).toBe('cpu 14 14');
        },
        20_000,
      );

      it.skipIf(!jailed)(
        'answers host calls, returns their errors with code and status, and logs to stderr',
        async () => {
          const seen: [string, unknown[]][] = [];
          const out = await run(
            job(`
        console.log('a log line is not a message');
        const row = await host.collections.read('c', 'id-1');
        if (row.v !== 1 || host.timezone !== 'Europe/Bucharest' || input.n !== 1) throw new Error('lost');
        try { await host.collections.insert('nope', {}); } catch (e) {
          if (e.code !== 'refused' || e.status !== 403) throw new Error('lost the code');
        }
        await host.collections.update('c', 'id-1', { v: 2 }, { expect: { v: [1] } });
      `),
            {
              call: async (n, a) => {
                seen.push([n, a]);
                if (a[0] === 'nope')
                  throw Object.assign(new Error('no'), { code: 'refused', status: 403 });
                return { v: 1 };
              },
            },
          );
          expect(out).toBe('ok');
          expect(seen.map(([n]) => n)).toEqual([
            'collections.read',
            'collections.insert',
            'collections.update',
          ]);
          expect(seen[2]![1]).toEqual(['c', 'id-1', { v: 2 }, { expect: { v: [1] } }]);
        },
        20_000,
      );

      it.skipIf(!jailed)(
        'fails a run that throws, naming why',
        async () => {
          expect(await run(job(`throw new Error('the remote said no');`))).toBe(
            'the remote said no',
          );
          expect(await run(code('export default {};'))).toMatch(/exports no job "j"/);
        },
        20_000,
      );

      it.skipIf(!jailed)(
        'kills a run that writes anything but a message on the channel',
        async () => {
          expect(
            await run(job(`process.stdout.write('{"id":"x"}\\n'); await new Promise(() => {});`)),
          ).toMatch(/malformed host call/);
        },
        20_000,
      );

      it.skipIf(!jailed)(
        'kills a run past 1,000 host calls',
        async () => {
          expect(
            await run(
              job(`for (let i = 0; i < 1100; i++) await host.collections.read('c', String(i));`),
            ),
          ).toMatch(/more than 1000 host calls/);
        },
        30_000,
      );
    });

    describe.skipIf(!jailed)('each ceiling ends the run', () => {
      it('heap past memoryMb', async () => {
        expect(await run(job(`const a = []; for (;;) a.push(new Array(1e4).fill(1));`))).toMatch(
          /killed|exited|memory/,
        );
      }, 30_000);

      it('ArrayBuffers past memoryMb, which the heap limit does not count', async () => {
        expect(
          await run(
            job(
              `const a = []; for (let i = 0; i < 64; i++) a.push(new Uint8Array(32 << 20).fill(1));`,
            ),
          ),
          // On the runner nothing but its RSS watchdog can see the process.
        ).toMatch(t === 'runner' ? /exceeded the memory limit of 64 MB/ : /memory|SIGKILL/);
      }, 30_000);

      it('the wall clock, also for a loop that never yields', async () => {
        const t = performance.now();
        expect(await run(job(`for (;;) {}`), { timeoutSeconds: 2 })).toMatch(/timeout of 2s/);
        expect(performance.now() - t).toBeLessThan(6000);
      }, 20_000);

      it("a file's bytes cross the channel apart from its 16 MiB of stdout (ADR 0031)", async () => {
        let got = -1;
        const out = await run(
          job(`
            const f = await host.files.put(new Uint8Array(20 << 20).fill(7));
            const back = await host.files.get(f.id);
            if (back.bytes.length !== 20 << 20 || back.bytes[12345] !== 7) throw new Error('lost the bytes');
          `),
          {
            memoryMb: 512,
            timeoutSeconds: 30,
            call: async (n, a) => {
              if (n !== 'files.put')
                return { id: 'f1', bytes: Buffer.alloc(20 << 20, 7).toString('base64') };
              got = Buffer.from(a[0] as string, 'base64').length;
              return { id: 'f1' };
            },
          },
        );
        expect(out).toBe('ok');
        expect(got).toBe(20 << 20);
      }, 60_000);

      it('a line past 48 MiB, and payloads past their own ceiling', async () => {
        expect(
          await run(
            job(
              `for (let i = 0; i < 50; i++) await new Promise((r) => process.stdout.write(new Uint8Array(1 << 20).fill(97), r));`,
            ),
            { timeoutSeconds: 30 },
          ),
        ).toMatch(/a line of more than 50331648 bytes/);
        const saved = RUNNER_LIMITS.payloadBytes;
        RUNNER_LIMITS.payloadBytes = 1 << 20;
        try {
          expect(
            await run(
              job(`for (let i = 0; i < 4; i++) await host.files.put(new Uint8Array(300 << 10));`),
            ),
          ).toMatch(/more than 1048576 bytes of file and stream payload/);
        } finally {
          RUNNER_LIMITS.payloadBytes = saved;
        }
      }, 60_000);

      // ADR 0032: a job never deletes stored files; the call is unknown, as any other.
      it('files.delete is answered as an unknown call', async () => {
        const asked: string[] = [];
        const out = await run(
          job(`
            if (host.files.delete !== undefined) throw new Error('host.files.delete exists');
            process.stdout.write(JSON.stringify({ id: 99, call: 'files.delete', args: ['x'] }) + '\\n');
            await new Promise((r) => setTimeout(r, 2000));
          `),
          {
            call: async (n) => {
              asked.push(n);
              return null;
            },
          },
        );
        expect(out).toMatch(/malformed host call/);
        expect(asked).toEqual([]);
      }, 20_000);

      it('unload', async () => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 300);
        expect(await run(job(`await new Promise(() => {});`), { signal: ac.signal })).toMatch(
          /unloaded/,
        );
      }, 20_000);
    });
  });
}

// The `process` transport puts a job in a `systemd-run --user --scope` when it
// can (its memory ceiling). systemd-run execs the job in place, so the pid the
// engine kills at the timeout is the job's own, inside the scope.
describe.skipIf(!jailed || !cgroupLimitAvailable())('a job in its own scope (development)', () => {
  it('is killed at its timeout, not left running in the scope', async () => {
    transport = 'process';
    let pid = 0;
    let cgroup = '';
    // Blocked without spending CPU (RLIMIT_CPU would end a spin) and deaf to
    // stdin's end (which ends an idle job): only the kill can stop it.
    const out = await run(
      job(`await host.collections.insert('c', { pid: process.pid });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`),
      {
        timeoutSeconds: 2,
        call: async (_n, a) => {
          pid = (a[1] as { pid: number }).pid;
          cgroup = readFileSync(`/proc/${pid}/cgroup`, 'utf8');
          return null;
        },
      },
    );
    expect(out).toMatch(/timeout of 2s/);
    expect(cgroup).toMatch(/\/run-[^/]+\.scope$/m);
    const running = () => {
      try {
        return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
      } catch {
        return false;
      }
    };
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      alive = running();
      if (alive) await Bun.sleep(50);
    }
    expect(alive).toBe(false);
  }, 20_000);
});

describe('payload bytes (ADR 0031)', () => {
  it('are canonical base64 or refused, never decoded into other bytes', () => {
    expect([...fromBase64Strict('aGk=', 'x')]).toEqual([104, 105]);
    for (const bad of ['a@b=', 'aGk', 'aG k=', 'aGk=aGk=']) {
      expect(() => fromBase64Strict(bad, 'files.put: bytes')).toThrow(/must be base64/);
    }
  });
});

describe('the process itself', () => {
  it('a child whose stdin closes exits', async () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const child = spawn({
      cmd: [process.execPath, '-e', RUNNER_BOOTSTRAP],
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'ignore',
      env: { BUN_BE_BUN: '1' },
    });
    const code = b64('export default { j: () => new Promise(() => {}) };');
    child.stdin.write(`${JSON.stringify({ job: 'j', input: {}, timezone: 'UTC', code })}\n`);
    child.stdin.end();
    const exited = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(5000).then(() => false),
    ]);
    if (!exited) child.kill('SIGKILL');
    expect(exited).toBe(true);
  }, 20_000);
});

describe('the runner side', () => {
  it('reads the job header, and nothing else', () => {
    expect(parseJobHeader('JOB 128 60')).toEqual({ memoryMb: 128, timeoutSeconds: 60 });
    for (const bad of [
      'JOB 0 60',
      'JOB 128',
      'JOB -1 60',
      'JOB 12345 60',
      'EDGE 128 60',
      'JOB 1 1 ',
    ])
      expect(parseJobHeader(bad)).toBeNull();
  });

  it.skipIf(!jailed)(
    'spawns the job through the wrap, its loader last, with no address-space limit',
    async () => {
      wrapped.length = 0;
      transport = 'runner';
      expect(await run(job(''), { timeoutSeconds: 7 })).toBe('ok');
      expect(wrapped).toHaveLength(1);
      expect(wrapped[0]!.addressSpace).toBe(false);
      const [bin, flag, loader, ...rest] = wrapped[0]!.argv;
      expect([bin, flag]).toEqual([process.execPath, '-e']);
      expect(loader).toContain('landlock_restrict_self');
      expect(rest).toEqual([process.execPath, '-e', RUNNER_BOOTSTRAP]);
    },
    20_000,
  );

  it.skipIf(!jailed)(
    'a spawn that throws ends the run at once, saying why, and gives the uid back',
    async () => {
      transport = 'runner';
      wrapThrows = true;
      released = 0;
      const t0 = performance.now();
      try {
        expect(await run(job(''), { timeoutSeconds: 30 })).toMatch(
          /the runner could not start the job: setpriv: not found/,
        );
      } finally {
        wrapThrows = false;
      }
      expect(performance.now() - t0).toBeLessThan(5000);
      // The wrap threw before handing out a uid; one that runs gives it back on exit.
      expect(await run(job(''))).toBe('ok');
      // The uid comes back when the process exits, after the run has answered.
      for (let i = 0; i < 100 && released < 1; i++) await Bun.sleep(20);
      expect(released).toBe(1);
    },
    20_000,
  );

  it('asks the runner without waiting for one that is down', async () => {
    process.env.ZVELTIO_EXT_TRANSPORT = 'runner';
    expect(await runnerAnswers('acme/jobs')).toBe('up');
    process.env.ZVELTIO_EXT_RUNNER_SOCKET = join(sockDir, 'gone.sock');
    try {
      const t0 = performance.now();
      expect(await runnerAnswers('acme/jobs')).toBe('down');
      expect(performance.now() - t0).toBeLessThan(1000);
    } finally {
      process.env.ZVELTIO_EXT_RUNNER_SOCKET = sock;
    }
  });

  it('starts a runner that does not answer only for a waiting job, every time one waits (ADR 0062 d3)', async () => {
    process.env.ZVELTIO_EXT_TRANSPORT = 'runner';
    process.env.ZVELTIO_EXT_RUNNER_SOCKET = join(sockDir, 'idle.sock');
    let starts = 0;
    const started = () => starts++;
    try {
      // Stopped for idleness, nothing queued: left stopped.
      expect(await runnerAnswers('acme/idle', async () => false, started)).toBe('idle');
      await Bun.sleep(20);
      expect(starts).toBe(0);
      // A job waits: started, and again for the next one after an idle stop,
      // not 30 s later (the shared socket's start resolves at once here).
      for (let i = 1; i <= 2; i++) {
        expect(await runnerAnswers('acme/idle', async () => true, started)).toBe('down');
        for (let t = 0; t < 50 && starts < i; t++) await Bun.sleep(10);
        expect(starts).toBe(i);
      }
    } finally {
      process.env.ZVELTIO_EXT_RUNNER_SOCKET = sock;
    }
  });

  it.skipIf(!jailed)(
    'a job line forged by the child is a malformed message on the engine',
    async () => {
      transport = 'process';
      expect(await run(job(`process.stdout.write('{"runner":{}}\\n');`))).toMatch(
        /malformed host call/,
      );
    },
    20_000,
  );
});

describe('production', () => {
  it("never runs a job as the engine's child: on `process` it waits", () => {
    process.env.NODE_ENV = 'production';
    try {
      process.env.ZVELTIO_EXT_TRANSPORT = 'process';
      expect(() => jobPlacement()).toThrow(/only on the extension runner/);
      delete process.env.ZVELTIO_EXT_TRANSPORT;
      expect(jobPlacement()).toBe('runner');
    } finally {
      restore('NODE_ENV', saved.env);
    }
  });

  it('jobs wait, saying why, where the kernel enforces no Landlock (ADR 0062 d6)', () => {
    process.env.ZVELTIO_EXT_TRANSPORT = 'runner';
    expect(jobsWait()).toEqual(jailed ? null : expect.stringContaining('no Landlock'));
  });
});
