// ADR 0062 d6 (owner 2026-11-30): the install warns when isolated extension jobs
// cannot run here, and goes on. `ext-runner setup` (install.sh, update.sh) and
// `ext-runner check-landlock` (the Docker entrypoint) print the same line.
import { describe, expect, it, spyOn } from 'bun:test';
import { join } from 'node:path';
import { checkLandlock, landlockWarning } from '../../lib/ext-runner.js';

const ENTRY = join(import.meta.dir, '../../binary-entry.ts');

describe('the install-time Landlock warning', () => {
  it('names the kernel fix for a kernel without Landlock', () => {
    const w = landlockWarning({
      abi: 0,
      why: 'this kernel enforces no Landlock: built in but not enabled: add "landlock" to the lsm= boot parameter (EOPNOTSUPP)',
      cause: 'kernel',
    });
    expect(w).toContain('isolated extension jobs');
    expect(w).toContain('will not run on this host');
    expect(w).toContain('lsm=landlock');
    expect(w).toContain('The install continues');
    expect(w).toContain('runner_jobs_wait');
  });

  it('does not send a libc failure to the boot parameters', () => {
    const w = landlockWarning({
      abi: 0,
      why: 'libc.so.6 cannot be loaded through bun:ffi (x)',
      cause: 'libc',
    });
    expect(w).toContain('cannot load its libc');
    expect(w).not.toContain('lsm=');
  });

  it('says nothing to warn about where jobs can run, and never throws', () => {
    expect(landlockWarning({ abi: 6, why: null, cause: null })).toBeNull();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      checkLandlock({ abi: 0, why: 'this kernel enforces no Landlock: x', cause: 'kernel' });
      expect(warn).toHaveBeenCalledTimes(1);
      checkLandlock({ abi: 8, why: null, cause: null });
      expect(log.mock.calls.at(-1)?.[0]).toContain('Landlock ABI 8');
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  // The entrypoint's command, on a host where the probe really finds Landlock
  // absent: a seccomp filter answers landlock_create_ruleset with EPERM, as a
  // container profile without it does.
  it.skipIf(process.platform !== 'linux')(
    '`ext-runner check-landlock` and `setup` warn where a seccomp profile refuses Landlock',
    () => {
      // seccomp: landlock_create_ruleset (444) → EPERM, everything else allowed.
      const insn = (code: number, jt: number, jf: number, k: number) => {
        const b = Buffer.alloc(8);
        b.writeUInt16LE(code, 0);
        b.writeUInt8(jt, 2);
        b.writeUInt8(jf, 3);
        b.writeUInt32LE(k >>> 0, 4);
        return b;
      };
      const prog = Buffer.concat([
        insn(0x20, 0, 0, 0),
        insn(0x15, 0, 1, 444),
        insn(0x06, 0, 0, 0x00050000 | 1),
        insn(0x06, 0, 0, 0x7fff0000),
      ]).toString('base64');
      const deny = `const { dlopen, FFIType: T, ptr } = require('bun:ffi');
const { symbols: c } = dlopen('libc.so.6', { prctl: { args: [T.i32, T.u64, T.u64, T.u64, T.u64], returns: T.i32 } });
const prog = Buffer.from('${prog}', 'base64');
const fprog = new BigUint64Array([BigInt(prog.length / 8), BigInt(ptr(prog))]);
if (c.prctl(38, 1, 0, 0, 0) !== 0 || c.prctl(22, 2, BigInt(ptr(fprog)), 0, 0) !== 0) process.exit(9);
const run = (...a) => { const r = Bun.spawnSync([process.execPath, ${JSON.stringify(ENTRY)}, 'ext-runner', ...a], { stderr: 'pipe', stdout: 'pipe' }); return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() }; };
process.stdout.write(JSON.stringify({ check: run('check-landlock'), setup: run('setup', '--engine-user', 'zv_no_such_user_d6', '--dir', '/nonexistent') }));`;
      const r = Bun.spawnSync([process.execPath, '-e', deny], { stdout: 'pipe', stderr: 'pipe' });
      type Ran = { code: number; out: string };
      const got = JSON.parse(r.stdout.toString()) as { check: Ran; setup: Ran };
      // The entrypoint's command: the warning, and exit 0.
      expect(got.check.code).toBe(0);
      expect(got.check.out).toContain('WARNING: isolated extension jobs');
      expect(got.check.out).toContain('refused by a seccomp profile (EPERM)');
      // install.sh and update.sh's `setup`: the same warning before anything
      // else (here it then stops at a user that does not exist, not at Landlock).
      expect(got.setup.out).toContain('WARNING: isolated extension jobs');
      expect(got.setup.out).toContain('no such user: zv_no_such_user_d6');
      // And without the filter, on this host, it says jobs can run.
      const ok = Bun.spawnSync([process.execPath, ENTRY, 'ext-runner', 'check-landlock'], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout.toString() + ok.stderr.toString()).toMatch(
        /Landlock ABI \d+: isolated extension jobs can run here/,
      );
    },
    30_000,
  );
});
