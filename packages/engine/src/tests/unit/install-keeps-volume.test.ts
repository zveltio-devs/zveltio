/**
 * scripts/install.sh, run for real up to its download step, as CI's compose
 * check runs it, with a `docker` that records what it is asked. An install that
 * finds the PostgreSQL volume of an earlier one stops; it never removes it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../../../../..');
const dir = mkdtempSync(join(tmpdir(), 'zv-install-volume-'));
const script = join(dir, 'install.sh');
const calls = join(dir, 'calls');

beforeAll(() => {
  const [upToDownload, rest] = readFileSync(join(ROOT, 'scripts/install.sh'), 'utf8').split(
    '# ── Download fișiere',
  );
  expect(rest).toBeDefined();
  writeFileSync(script, upToDownload!);
  mkdirSync(join(dir, 'bin'));
  const docker = join(dir, 'bin/docker');
  writeFileSync(
    docker,
    `#!/bin/bash
echo "$*" >> "${calls}"
case "$1 $2" in
  "volume inspect") [[ "$3" == "$VOLUME" ]] ;;
  "volume ls") echo "$VOLUME" ;;
esac
`,
  );
  chmodSync(docker, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function install(target: string, volume: string) {
  rmSync(calls, { force: true });
  const at = join(dir, target);
  const run = Bun.spawnSync(
    ['bash', script, '--version', '0.0.0', '--mode', 'docker', '--unattended', '--dir', at],
    {
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        HOME: dir,
        TERM: 'xterm',
        VOLUME: volume,
      },
    },
  );
  return {
    code: run.exitCode,
    said: run.stdout.toString() + run.stderr.toString(),
    asked: readFileSync(calls, 'utf8'),
    wroteEnv: existsSync(join(at, '.env')),
  };
}

describe('scripts/install.sh and the PostgreSQL volume of an earlier install', () => {
  it('stops, names the volume and leaves it', () => {
    const r = install('My.App', 'myapp_postgres_data');
    expect(r.code).toBe(1);
    expect(r.said).toContain('myapp_postgres_data');
    expect(r.wroteEnv).toBe(false);
    expect(r.asked).not.toContain('volume rm');
  });

  it.each(['zveltio_postgres_data', 'postgres_data'])(
    'installs beside the volume of something else (%s) and leaves it',
    (volume) => {
      const r = install(`other-${volume}`, volume);
      expect(r.said).not.toContain('Installation stopped');
      expect(r.code).toBe(0);
      expect(r.wroteEnv).toBe(true);
      expect(r.asked).not.toContain('volume rm');
    },
  );
});
