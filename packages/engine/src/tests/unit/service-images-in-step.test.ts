/**
 * SeaweedFS is named in the compose file, the generated compose, the native
 * installer and CI, Bun in package.json and the Dockerfile. Dependabot raises
 * only the compose file and the Dockerfile; this says what to raise with them.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../../../../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
const versions = (file: string, pattern: RegExp) => [
  ...new Set([...read(file).matchAll(pattern)].map((m) => m[1]!)),
];

describe('service versions', () => {
  it('SeaweedFS is the same version everywhere', () => {
    const image = /chrislusf\/seaweedfs:([\w.]+)/g;
    const [version, ...others] = versions('docker-compose.yml', image);
    expect(version).toBeDefined();
    expect(others).toEqual([]);
    expect(versions('scripts/generate-compose.sh', image)).toEqual([version!]);
    expect(versions('install/install.sh', /SWFS_VER="([\d.]+)"/g)).toEqual([version!]);
    expect(
      versions('.github/workflows/ci.yml', /seaweedfs\/releases\/download\/([\d.]+)\//g),
    ).toEqual([version!]);
  });

  it('the image is built on the Bun of package.json, pinned by digest', () => {
    const { packageManager } = JSON.parse(read('package.json')) as { packageManager: string };
    const bases = versions('Dockerfile', /^FROM .*?(oven\/bun:\S+)/gm);
    expect(bases).toHaveLength(1);
    expect(bases[0]).toMatch(
      new RegExp(`^oven/bun:${packageManager.replace('bun@', '')}-alpine@sha256:[0-9a-f]{64}$`),
    );
  });
});
