// install.sh and update.sh are downloaded one without the other, so each has
// its own copy of the Valkey build. An update that builds an older one than the
// installer, or checks another sum, is what this catches.
import { expect, it } from 'bun:test';
import { join } from 'node:path';

const root = join(import.meta.dir, '../../../../..');
const block = async (script: string) =>
  (await Bun.file(join(root, 'install', script)).text()).match(
    /# >>> valkey from source[\s\S]*# <<< valkey from source/,
  )?.[0];

it('builds the same Valkey from the installer and from the updater', async () => {
  const installer = await block('install.sh');
  expect(installer).toContain('sha256sum -c');
  expect(await block('update.sh')).toBe(installer as string);
});

it('builds again only what is older', async () => {
  const code = (await block('update.sh')) as string;
  const current = (have: string) =>
    Bun.spawnSync([
      'bash',
      '-euo',
      'pipefail',
      '-c',
      `${code.replaceAll('/usr/local/bin/valkey-server', 'fake')}
       fake() { ${have ? `echo "Valkey server v=${have} sha=0:0 malloc=x"` : 'return 127'}; }
       VALKEY_VER=8.0.14; valkey_is_current`,
    ]).exitCode === 0;
  expect(['', '8.0.2', '8.0.14', '8.1.0'].map(current)).toEqual([false, false, true, true]);
});
