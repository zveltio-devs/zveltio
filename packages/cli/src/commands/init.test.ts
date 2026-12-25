// `zveltio init` writes what `docker compose up -d` needs: the release's compose file and an
// `.env` with every key that file refuses to start without. An existing `.env` holds secrets a
// running install depends on, so it is kept.
import { afterAll, beforeAll, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '../index.ts');
const GENERATOR = join(import.meta.dir, '../../../../scripts/generate-compose.sh');
const root = mkdtempSync(join(tmpdir(), 'zv-cli-init-'));
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  const out = join(root, 'release');
  const r = Bun.spawnSync(['bash', GENERATOR, '9.9.9', out]);
  if (r.exitCode !== 0) throw new Error(String(r.stderr));
  server = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/v9.9.9/docker-compose.yml'
        ? new Response(Bun.file(join(out, 'docker-compose.yml')))
        : new Response('', { status: 404 }),
  });
});
afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function init(...args: string[]) {
  const p = Bun.spawn(['bun', CLI, 'init', ...args], {
    cwd: root,
    env: { ...process.env, HOME: root, ZVELTIO_RELEASES_URL: server.url.origin },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  return { code: await p.exited, out };
}
const envOf = (file: string) =>
  Object.fromEntries(
    [...readFileSync(file, 'utf8').matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]),
  );

it("writes the release's compose file and every key it asks for", async () => {
  expect((await init('fresh', '--release', 'v9.9.9', '--port', '3100')).code).toBe(0);
  const compose = readFileSync(join(root, 'fresh/docker-compose.yml'), 'utf8');
  expect(compose).toContain('zveltio-engine:9.9.9');
  const env = envOf(join(root, 'fresh/.env'));
  const required = [...compose.matchAll(/(?<!\$)\$\{(\w+):\?/g)].map((m) => m[1]!);
  expect(required).toContain('POSTGRES_PASSWORD');
  expect(required.filter((key) => !env[key])).toEqual([]);
  expect(env.PORT).toBe('3100');
  expect(env.BETTER_AUTH_URL).toBe('http://localhost:3100');
  expect(statSync(join(root, 'fresh/.env')).mode & 0o777).toBe(0o600);
}, 40_000);

it('keeps an existing .env and writes the new values beside it', async () => {
  mkdirSync(join(root, 'existing'));
  writeFileSync(join(root, 'existing/.env'), 'BETTER_AUTH_SECRET=keepme\n');
  const r = await init('existing', '--release', '9.9.9');
  expect(r.code).toBe(0);
  expect(r.out).toContain('Kept the existing .env');
  expect(readFileSync(join(root, 'existing/.env'), 'utf8')).toBe('BETTER_AUTH_SECRET=keepme\n');
  expect(statSync(join(root, 'existing/.env.generated')).mode & 0o777).toBe(0o600);
}, 40_000);

it('leaves nothing behind when the release does not exist, and refuses a second init', async () => {
  const missing = await init('missing', '--release', '1.2.3');
  expect(missing.code).toBe(1);
  expect(missing.out).toContain('v1.2.3/docker-compose.yml: HTTP 404');
  expect(existsSync(join(root, 'missing'))).toBe(false);
  expect((await init('fresh', '--release', '9.9.9')).code).toBe(1);
}, 40_000);
