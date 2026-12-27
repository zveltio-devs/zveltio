/**
 * scripts/install.sh hands a native install to install/install.sh through sudo,
 * which empties the environment. `--version X --mode native` therefore installed
 * the latest release, and ZVELTIO_DOMAIN or ZVELTIO_TLS did nothing.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../../../../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

/** Read with a default, but not settings: /etc/os-release, the shell, a systemd unit's own. */
const NOT_SETTINGS = new Set(['ID', 'VERSION_ID', 'OS_ID', 'HOME', 'RUNTIME_DIRECTORY']);

describe('native install through scripts/install.sh', () => {
  it('passes sudo every setting install/install.sh reads', () => {
    const settings = new Set(
      [...read('install/install.sh').matchAll(/\$\{([A-Z][A-Z0-9_]*)(?::-|\+x)/g)]
        .map((m) => m[1]!)
        .filter((name) => !NOT_SETTINGS.has(name)),
    );
    expect(settings.has('ZVELTIO_VERSION')).toBe(true);
    const passed = /sudo --preserve-env=([A-Z_,]+) \\\n\s*bash "\$NATIVE_INSTALLER"/.exec(
      read('scripts/install.sh'),
    )?.[1];
    expect(new Set(passed?.split(','))).toEqual(settings);
  });

  it('installs the Bun the release was tested with', () => {
    const { packageManager } = JSON.parse(read('package.json')) as { packageManager: string };
    expect(read('install/install.sh')).toContain(
      `bash -s bun-v${packageManager.replace('bun@', '')}\n`,
    );
  });

  it('a second run keeps the passwords of the running Valkey and PostgreSQL', () => {
    const script = read('install/install.sh');
    const from = script.indexOf('gen_secret() {');
    const keeps = script.slice(from, script.indexOf('# ── Front end: who terminates TLS', from));
    const dir = mkdtempSync(join(tmpdir(), 'zv-native-rerun-'));
    const passwords = (env: string) => {
      writeFileSync(join(dir, '.env'), env);
      const run = Bun.spawnSync([
        'bash',
        '-c',
        `set -euo pipefail; info() { :; }; ZVELTIO_USER=zveltio ZVELTIO_DIR='${dir}'
${keeps}
echo "$VALKEY_PASSWORD $POSTGRES_PASSWORD"`,
      ]);
      expect(run.stderr.toString()).toBe('');
      return run.stdout.toString().trim().split(' ');
    };
    try {
      expect(
        passwords(
          'DATABASE_URL=postgresql://zveltio:db1@127.0.0.1:5432/zveltio\nVALKEY_URL=redis://:cache1@127.0.0.1:6379\n',
        ),
      ).toEqual(['cache1', 'db1']);
      // Another server's password is not for the ones installed here.
      const fresh = passwords('VALKEY_URL=redis://:theirs@cache.example.com:6379\n');
      expect(fresh.map((p) => p.length)).toEqual([64, 64]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The settings are written again before this, and only a restart reads them.
    expect(script).not.toMatch(/systemctl start valkey/);
  });
});
