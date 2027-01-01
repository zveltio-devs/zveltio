/** A worker's own process ends when the engine stops it, whatever the bundle does with signals. */
import { expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnProcessRunner } from '../../lib/worker-extension-transport.js';

it('stops a child that ignores SIGTERM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zv-worker-kill-'));
  const pidFile = join(dir, 'pid');
  const script = join(dir, 'stubborn.js');
  await Bun.write(
    script,
    `process.on('SIGTERM', () => {});
     await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
     setInterval(() => {}, 1000);`,
  );
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const until = async (done: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 100 && !(await done()); i++) await Bun.sleep(50);
  };
  let pid = 0;
  try {
    const child = spawnProcessRunner(script, {});
    await until(async () => {
      pid = Number(
        await Bun.file(pidFile)
          .text()
          .catch(() => ''),
      );
      return pid > 0;
    });
    expect(alive(pid)).toBe(true);
    child.terminate();
    await until(() => !alive(pid));
    expect(alive(pid)).toBe(false);
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
