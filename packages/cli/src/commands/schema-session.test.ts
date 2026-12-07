/**
 * `schema` and `generate-types` run as the `zveltio login` session (the admin
 * routes refuse every API key), with the step-up window handled as `tenant` does.
 */
import { afterAll, afterEach, beforeAll, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineUrlOf, saveSession } from '../lib/engine-session.js';
import { generateTypesCommand } from './generate-types.js';
import { schemaApplyCommand, schemaPullCommand } from './schema.js';

const realFetch = globalThis.fetch;
const saved = {
  XDG: process.env.XDG_CONFIG_HOME,
  KEY: process.env.ZVELTIO_API_KEY,
  E: process.env.ENGINE_URL,
  Z: process.env.ZVELTIO_URL,
};
let dir: string;
const URL_ = 'https://e.test';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'zv-schema-session-'));
  process.env.XDG_CONFIG_HOME = dir;
});
afterAll(() => {
  for (const [k, v] of [
    ['XDG_CONFIG_HOME', saved.XDG],
    ['ZVELTIO_API_KEY', saved.KEY],
    ['ENGINE_URL', saved.E],
    ['ZVELTIO_URL', saved.Z],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const exit = () =>
  spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('exit');
  }) as never);

it('engineUrlOf: --url, then ENGINE_URL, then ZVELTIO_URL', () => {
  process.env.ENGINE_URL = 'https://a.test';
  process.env.ZVELTIO_URL = 'https://b.test';
  expect(engineUrlOf('https://c.test')).toBe('https://c.test');
  expect(engineUrlOf()).toBe('https://a.test');
  delete process.env.ENGINE_URL;
  expect(engineUrlOf()).toBe('https://b.test');
  delete process.env.ZVELTIO_URL;
  expect(engineUrlOf()).toBe('http://localhost:3000');
});

it('pull sends the session, never the API key', async () => {
  process.env.ZVELTIO_API_KEY = 'zv_key';
  saveSession(URL_, 'sess');
  let auth = '';
  globalThis.fetch = (async (_u: unknown, init: RequestInit = {}) => {
    auth = new Headers(init.headers).get('authorization') ?? '';
    return new Response(JSON.stringify({ files: {} }));
  }) as unknown as typeof fetch;
  spyOn(console, 'log').mockImplementation(() => {});
  await schemaPullCommand({ dir: join(dir, 'out'), url: URL_ });
  expect(auth).toBe('Bearer sess');
});

it('with only an API key and no session, names `zveltio login`, no request made', async () => {
  process.env.ZVELTIO_API_KEY = 'zv_key';
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response('{}');
  }) as unknown as typeof fetch;
  const err = spyOn(console, 'error').mockImplementation(() => {});
  const ex = exit();
  await expect(
    generateTypesCommand(undefined, { url: 'https://nosession.test' }),
  ).rejects.toThrow();
  ex.mockRestore();
  const out = err.mock.calls.flat().join('\n');
  expect(out).toContain('zveltio login');
  expect(called).toBe(false);
});

it('apply retries with a step-up token after step_up_required', async () => {
  saveSession(URL_, 'sess');
  const seen: Array<string | null> = [];
  const files = join(dir, 'schema');
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    const h = new Headers(init.headers);
    if (path === '/api/admin/schema/plan')
      return new Response(
        JSON.stringify({ steps: [{ change: '+', target: 'a', action: 'create' }] }),
      );
    if (path === '/api/auth/step-up/options')
      return new Response(JSON.stringify({ method: 'totp', totp: true }));
    if (path === '/api/auth/step-up/verify') {
      expect(JSON.parse(String(init.body))).toEqual({ action: 'config', code: '123456' });
      return new Response(JSON.stringify({ token: 'step' }));
    }
    seen.push(h.get('x-zveltio-step-up'));
    return seen.length === 1
      ? new Response(JSON.stringify({ code: 'step_up_required' }), { status: 403 })
      : new Response(JSON.stringify({ steps: [{}] }));
  }) as unknown as typeof fetch;
  spyOn(console, 'log').mockImplementation(() => {});
  await schemaApplyCommand({ dir: files, url: URL_, yes: true, totp: '123456' });
  expect(seen).toEqual([null, 'step']);
});
