/**
 * `status`, `version` and `migrate` against a fake engine named by the
 * environment: `--url` carried a default, so `ENGINE_URL` was never read, and
 * `version` and `migrate` called routes that need a session without one.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let databaseDown = false;
let auth: string | null = null;
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/api/health') {
      return Response.json(
        { status: databaseDown ? 'degraded' : 'ok' },
        { status: databaseDown ? 503 : 200 },
      );
    }
    auth = req.headers.get('authorization');
    if (auth !== 'Bearer sess') return Response.json({ detail: 'Unauthorized' }, { status: 401 });
    if (pathname === '/api/admin/migrate')
      return Response.json({ success: true, applied: 2, schema_version: 130 });
    if (pathname === '/api/health/version')
      return Response.json({
        engine: '9.9.9',
        runtime: 'Bun',
        platform: 'linux',
        schema: { current: 1, maximum: 3, pending: 2, upToDate: false },
      });
    if (pathname === '/api/health/update-check')
      return Response.json({ current: '9.9.9', latest: '9.9.9', has_update: false });
    if (pathname === '/api/health/deep')
      return Response.json(
        {
          status: 'degraded',
          version: '9.9.9',
          checks: {
            db: { ok: true, critical: true, durationMs: 1 },
            storage: { ok: false, critical: false, durationMs: 2, error: 'no bucket' },
          },
        },
        { status: 503 },
      );
    return new Response('?', { status: 404 });
  },
});
const signedIn = mkdtempSync(join(tmpdir(), 'zv-address-'));
const signedOut = mkdtempSync(join(tmpdir(), 'zv-address-'));
const origin = `http://localhost:${server.port}`;
mkdirSync(join(signedIn, 'zveltio'));
writeFileSync(join(signedIn, 'zveltio', 'credentials.json'), JSON.stringify({ [origin]: 'sess' }));
afterAll(() => {
  server.stop(true);
  for (const dir of [signedIn, signedOut]) rmSync(dir, { recursive: true, force: true });
});

// Async spawn: the fake engine lives in this process.
async function zveltio(home: string, ...args: string[]) {
  const { DATABASE_URL: _d, ZVELTIO_URL: _z, ...env } = process.env;
  const proc = Bun.spawn(['bun', join(import.meta.dir, '../index.ts'), ...args], {
    env: { ...env, ENGINE_URL: `${origin}/`, XDG_CONFIG_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  return { code: await proc.exited, out };
}

describe('the engine named by ENGINE_URL', () => {
  test('status: the subsystems for a signed-in administrator, the verdict for anyone', async () => {
    const full = await zveltio(signedIn, 'status');
    expect(full.out).toContain('9.9.9');
    expect(full.out).toContain('no bucket');
    expect(full.code).toBe(0); // storage is optional
    const bare = await zveltio(signedOut, 'status');
    expect(bare.out).toContain('HEALTHY');
    expect(bare.out).toContain('zveltio login');
    databaseDown = true;
    const down = await zveltio(signedOut, 'status', '--json');
    databaseDown = false;
    expect(JSON.parse(down.out)).toEqual({ status: 'degraded' });
    expect(down.code).toBe(1);
  });

  test('version reads the engine as the session, and says when there is none', async () => {
    const ok = await zveltio(signedIn, 'version');
    expect(ok.out).toContain('9.9.9');
    expect(ok.out).toContain('2 pending migration(s)');
    const none = await zveltio(signedOut, 'version');
    expect(none.out).toContain('CLI:');
    expect(none.out).toContain('Not signed in');
  });

  test('migrate runs as the session, and names the direct way without one', async () => {
    const ok = await zveltio(signedIn, 'migrate');
    expect(ok.out).toContain('2 migration(s) applied');
    expect(auth).toBe('Bearer sess');
    const none = await zveltio(signedOut, 'migrate');
    expect(none.code).toBe(1);
    expect(none.out).toContain('--database-url');
  });
});
