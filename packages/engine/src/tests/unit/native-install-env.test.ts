/**
 * scripts/install.sh hands a native install to install/install.sh through sudo,
 * which empties the environment. `--version X --mode native` therefore installed
 * the latest release, and ZVELTIO_DOMAIN or ZVELTIO_TLS did nothing.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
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
    const passed =
      /sudo --preserve-env=([A-Z_,]+) \\\n\s*bash \/tmp\/zveltio-native-install\.sh/.exec(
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
});
