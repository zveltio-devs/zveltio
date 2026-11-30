// ADR 0062 d6: Landlock is asked of the runner, where the job runs, not of the
// engine. A runner whose seccomp profile refuses landlock_create_ruleset (a
// runner container with a stricter profile than the engine's) failed every run
// the engine claimed for it; now it says so over its socket, and that
// extension's jobs wait, named in `runner_jobs_wait`.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { jobsWait, runnerAnswers } from '../../lib/extensions/job-runner.js';
import { landlockAbi } from '../../lib/socket-ban.js';

const EXT_RUNNER = join(import.meta.dir, '../../lib/ext-runner.ts');

// seccomp: landlock_create_ruleset (444) → EPERM, everything else allowed.
const insn = (code: number, jt: number, jf: number, k: number) => {
  const b = Buffer.alloc(8);
  b.writeUInt16LE(code, 0);
  b.writeUInt8(jt, 2);
  b.writeUInt8(jf, 3);
  b.writeUInt32LE(k >>> 0, 4);
  return b;
};
const REFUSE_LANDLOCK = Buffer.concat([
  insn(0x20, 0, 0, 0),
  insn(0x15, 0, 1, 444),
  insn(0x06, 0, 0, 0x00050000 | 1),
  insn(0x06, 0, 0, 0x7fff0000),
]).toString('base64');

/** A runner's connection handling in its own process, optionally under that profile. */
function startRunner(sock: string, refuseLandlock: boolean): Subprocess<'ignore', 'pipe', 'pipe'> {
  const profile = refuseLandlock
    ? `const { dlopen, FFIType: T, ptr } = require('bun:ffi');
const { symbols: c } = dlopen('libc.so.6', { prctl: { args: [T.i32, T.u64, T.u64, T.u64, T.u64], returns: T.i32 } });
const prog = Buffer.from('${REFUSE_LANDLOCK}', 'base64');
const fprog = new BigUint64Array([BigInt(prog.length / 8), BigInt(ptr(prog))]);
if (c.prctl(38, 1, 0, 0, 0) !== 0 || c.prctl(22, 2, BigInt(ptr(fprog)), 0, 0) !== 0) process.exit(9);
`
    : '';
  return Bun.spawn(
    [
      process.execPath,
      '-e',
      `${profile}const { routeConnection } = await import(${JSON.stringify(EXT_RUNNER)});
require('node:net').createServer((c) => routeConnection(c, { workerArgv: ['false'], childEnv: {}, wrap: (argv) => ({ argv }), serveEdge: (x) => x.destroy() }))
  .listen(${JSON.stringify(sock)}, () => console.log('up'));`,
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  );
}

async function listening(p: Subprocess<'ignore', 'pipe', 'pipe'>): Promise<void> {
  const reader = p.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  if (!new TextDecoder().decode(value).includes('up')) {
    throw new Error(`runner did not start: ${await new Response(p.stderr).text()}`);
  }
}

describe.skipIf(process.platform !== 'linux' || landlockAbi() < 1)(
  'Landlock, asked of the runner (ADR 0062 d6)',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'zv-runner-status-'));
    const saved = {
      transport: process.env.ZVELTIO_EXT_TRANSPORT,
      socket: process.env.ZVELTIO_EXT_RUNNER_SOCKET,
    };
    const runners: Subprocess<'ignore', 'pipe', 'pipe'>[] = [];

    beforeAll(() => {
      process.env.ZVELTIO_EXT_TRANSPORT = 'runner';
    });

    afterAll(() => {
      for (const r of runners) r.kill();
      for (const [k, v] of [
        ['ZVELTIO_EXT_TRANSPORT', saved.transport],
        ['ZVELTIO_EXT_RUNNER_SOCKET', saved.socket],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    it('waits for the jobs of a runner whose profile refuses Landlock, naming it', async () => {
      const sock = join(dir, 'strict.sock');
      const runner = startRunner(sock, true);
      runners.push(runner);
      await listening(runner);
      process.env.ZVELTIO_EXT_RUNNER_SOCKET = sock;
      // The engine itself has Landlock: only the runner's answer can say wait.
      expect(await runnerAnswers('strict-ext', async () => false)).toBe('wait');
      const wait = jobsWait();
      expect(wait).toContain("strict-ext's runner: this kernel enforces no Landlock");
      expect(wait).toContain('EPERM');
    });

    it('runs the jobs of a runner that has it, and forgets the wait', async () => {
      const sock = join(dir, 'plain.sock');
      const runner = startRunner(sock, false);
      runners.push(runner);
      await listening(runner);
      process.env.ZVELTIO_EXT_RUNNER_SOCKET = sock;
      expect(await runnerAnswers('strict-ext', async () => false)).toBe('up');
      expect(jobsWait()).toBeNull();
    });
  },
);
