/**
 * scripts/install.sh, run whole with a `docker` and a `curl` that record what
 * they are asked. An install stopped after its administrator was made is
 * finished by running it again: `create-god` refuses a second administrator, so
 * the run that finds one goes on without it.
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

const INSTALL = join(import.meta.dir, '../../../../../scripts/install.sh');
const dir = mkdtempSync(join(tmpdir(), 'zv-install-resume-'));
const at = join(dir, 'zveltio');
/** The administrator the database holds; no file, none. */
const god = join(dir, 'god');
const portTaken = join(dir, 'port-taken');
const calls = join(dir, 'calls');

const command = (name: string, body: string) => {
  const file = join(dir, 'bin', name);
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
};

beforeAll(() => {
  mkdirSync(join(dir, 'bin'));
  command(
    'docker',
    `echo "$*" >> "${calls}"
case "$*" in
  "volume inspect"*) exit 1 ;;
  *"role = 'god'"*) cat "${god}" 2>/dev/null; exit 0 ;;
  *create-god*)
    if [[ -f "${god}" ]]; then echo "create-god refused" >&2; exit 1; fi
    cat >/dev/null; echo "\${@: -1}" > "${god}" ;;
  *"up -d engine") [[ ! -f "${portTaken}" ]] ;;
esac`,
  );
  command('curl', 'while [[ $# -gt 0 ]]; do [[ "$1" == "-o" ]] && : > "$2"; shift; done');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function install() {
  rmSync(calls, { force: true });
  const run = Bun.spawnSync(
    ['bash', INSTALL, '--version', '0.0.0', '--mode', 'docker', '--unattended', '--dir', at],
    { env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, TERM: 'xterm' } },
  );
  return {
    code: run.exitCode,
    said: run.stdout.toString() + run.stderr.toString(),
    asked: readFileSync(calls, 'utf8'),
  };
}

describe('scripts/install.sh after an install that stopped half way', () => {
  it('makes the administrator once, and the second run starts the engine', () => {
    writeFileSync(portTaken, '');
    const first = install();
    expect(first.code).not.toBe(0);
    expect(first.asked).toContain('create-god');
    expect(existsSync(join(at, '.zveltio-install.json'))).toBe(false);

    rmSync(portTaken);
    const second = install();
    expect({ code: second.code, said: second.said }).toMatchObject({ code: 0 });
    expect(second.asked).not.toContain('create-god');
    expect(second.said).toContain('admin@zveltio.local');
    expect(second.asked).toContain('up -d engine');
    expect(existsSync(join(at, '.zveltio-install.json'))).toBe(true);
  });
});
