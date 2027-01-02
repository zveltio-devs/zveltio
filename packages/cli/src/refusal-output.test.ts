/** A command that refuses prints its reason, without the CLI's source around the throw. */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

function run(...args: string[]): { code: number; err: string } {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, 'index.ts'), ...args], {
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { code: p.exitCode ?? -1, err: p.stderr.toString() };
}

describe('a refused command', () => {
  it('says why in one line and exits 1', () => {
    for (const args of [
      ['keys', 'export', 'no-such-key'],
      ['extension', 'pack', '--dir', '/no/such/extension'],
    ]) {
      const { code, err } = run(...args);
      expect(code).toBe(1);
      expect(err).toStartWith('❌ ');
      expect(err.trim().split('\n')).toHaveLength(1);
    }
  });
});
