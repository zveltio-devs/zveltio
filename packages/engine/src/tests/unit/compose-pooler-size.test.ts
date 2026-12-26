/**
 * PgDog runs in session mode, so an engine connection holds a server connection
 * for as long as it is open. A pool smaller than the engine's own leaves the
 * rest waiting until "checkout timeout", and the engine never answers.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../../../../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');
// The most connections an engine gives itself.
const ENGINE_POOL_CEILING = Number(
  /const MAX_AUTO = (\d+);/.exec(read('packages/engine/src/db/pool-autosize.ts'))?.[1],
);

describe('PgDog has a server connection for every engine connection', () => {
  it.each(['docker-compose.yml', 'scripts/generate-compose.sh'])('%s', (file) => {
    const sizes = [...read(file).matchAll(/default_pool_size = (\d+)/g)].map((m) => Number(m[1]));
    expect(ENGINE_POOL_CEILING).toBeGreaterThan(0);
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(ENGINE_POOL_CEILING);
  });
});
