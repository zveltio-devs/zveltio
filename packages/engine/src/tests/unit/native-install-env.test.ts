/**
 * scripts/install.sh hands a native install to install/install.sh through sudo,
 * which empties the environment. `--version X --mode native` therefore installed
 * the latest release, and ZVELTIO_DOMAIN or ZVELTIO_TLS did nothing.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  it('refuses a system whose polkit cannot name a unit, and only warns an installation made there', () => {
    const script = read('install/install.sh');
    const from = script.indexOf('OLD_POLKIT=""');
    const check = script.slice(from, script.indexOf('# ── Native mode needs systemd', from));
    const dir = mkdtempSync(join(tmpdir(), 'zv-native-os-'));
    const run = (id: string, version: string) => {
      const r = Bun.spawnSync([
        'bash',
        '-c',
        `set -euo pipefail; warn() { echo "warn $*"; }; error() { echo "error $*"; }
OS_ID=${id} OS_VERSION=${version} ZVELTIO_DIR='${dir}'
${check}
echo on`,
      ]);
      return [r.exitCode, r.stdout.toString().split(' ')[0]!.trim()];
    };
    try {
      for (const [id, v] of [
        ['ubuntu', '22.04'],
        ['debian', '11'],
      ] as const)
        expect(run(id, v)).toEqual([1, 'error']);
      for (const [id, v] of [
        ['ubuntu', '24.04'],
        ['ubuntu', '26.04'],
        ['debian', '12'],
        ['debian', '13'],
        ['debian', ''],
      ] as const)
        expect(run(id, v)).toEqual([0, 'on']);
      writeFileSync(join(dir, '.version'), 'v3.0.0-beta.154');
      expect(run('ubuntu', '22.04')).toEqual([0, 'warn']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('gives a running instance its new name and leaves the rest of .env', () => {
    const script = read('install/install.sh');
    const from = script.indexOf('_set_env() {');
    const rename = script.slice(from, script.indexOf('# =====', from));
    const dir = mkdtempSync(join(tmpdir(), 'zv-native-rename-'));
    const renamed = (cors: string, rpId = '', theirs = '') => {
      const kept = 'FIELD_ENCRYPTION_KEYS=k2:bb,k1:aa\nRATE_LIMIT_ALLOWLIST=10.0.0.1\n';
      writeFileSync(
        join(dir, '.env'),
        `HOST=127.0.0.1\nZVELTIO_DOMAIN=\nBETTER_AUTH_URL=https://10.0.0.9\nCORS_ORIGINS=${cors}\n${kept}${rpId && `PASSKEY_RP_ID=${rpId}\n`}`,
      );
      const run = Bun.spawnSync([
        'bash',
        '-c',
        `set -euo pipefail; success() { :; }; warn() { said=$1; }; install_caddy() { echo caddy; _CADDYFILE_IS_THEIRS=${theirs}; }; systemctl() { echo "$*"; }
_keep_env() { grep -E "^$1=" '${dir}/.env' | head -1 | cut -d= -f2- || true; }
ZVELTIO_DIR='${dir}' ZVELTIO_TLS=caddy ZVELTIO_DOMAIN=zv.internal ENGINE_HOST=127.0.0.1
TRUSTED_PROXY_VALUE=true PUBLIC_URL=https://zv.internal
${rename}
said=; change_site_name; [[ -z "$said" ]] || echo "$said" > '${dir}/said'`,
      ]);
      expect(run.stderr.toString()).toBe('');
      expect(run.stdout.toString()).toBe('caddy\nrestart zveltio\n');
      const env = readFileSync(join(dir, '.env'), 'utf8');
      expect(env).toContain(`BETTER_AUTH_URL=https://zv.internal\n`);
      expect(env).toContain('ZVELTIO_DOMAIN=zv.internal\n');
      expect(env).toContain(kept);
      rp = /^PASSKEY_RP_ID=(.*)$/m.exec(env)?.[1];
      return /^CORS_ORIGINS=(.*)$/m.exec(env)?.[1];
    };
    let rp: string | undefined;
    try {
      expect(renamed('https://10.0.0.9')).toBe('https://zv.internal');
      expect(renamed('https://a.example,https://10.0.0.9,https://b.example')).toBe(
        'https://a.example,https://zv.internal,https://b.example',
      );
      expect(renamed('https://a.example')).toBe('https://a.example,https://zv.internal');
      expect(renamed('')).toBe('https://zv.internal');
      expect(rp).toBeUndefined();
      // The relying party the operator set: moved with the name, kept when it covers it.
      renamed('', 'old.example');
      expect(rp).toBe('zv.internal');
      renamed('', 'v.internal');
      expect(rp).toBe('zv.internal');
      renamed('', 'internal');
      expect(rp).toBe('internal');
      // A Caddyfile of the operator's own does not serve the new name yet.
      expect(existsSync(join(dir, 'said'))).toBe(false);
      renamed('', '', '1');
      expect(readFileSync(join(dir, 'said'), 'utf8')).toContain('once your Caddyfile has');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // A running engine ends the installer unless the name is another.
    expect(script).toMatch(
      /_OLD_DOMAIN" != "\$ZVELTIO_DOMAIN" \]\]; then\s+change_site_name\s+exit 0/,
    );
  });
});
