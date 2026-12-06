/**
 * `zveltio registry login|logout|token create` (DR-15b) against a fake registry
 * speaking the device-flow routes of zveltio-registry src/routes/cli-device.ts.
 * The registry side has its own tests over its real routes; these pin the CLI's
 * half: it backs off on slow_down, builds the approval link on the registry's
 * own origin, keeps the login token where `extension publish` finds it, and
 * revokes the token it replaces.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialsPath, sessionFor } from '../lib/engine-session.js';
import {
  deviceToken,
  parseExpires,
  registryLoginCommand,
  registryLogoutCommand,
  registryTokenFor,
} from './registry.js';

const REG = 'https://reg.test';
const realFetch = globalThis.fetch;
const realError = console.error;
let dir: string;
const savedEnv = {
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  ZVELTIO_NO_BROWSER: process.env.ZVELTIO_NO_BROWSER,
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'zv-cli-registry-'));
  process.env.XDG_CONFIG_HOME = dir;
  process.env.ZVELTIO_NO_BROWSER = '1';
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

/** A registry whose polls answer `answers` in turn; records every request. */
function fakeRegistry(answers: [number, object][], started: object = {}) {
  const seen: { path: string; method: string; body: unknown; auth: string | null }[] = [];
  const printed: string[] = [];
  console.error = (...a: unknown[]) => void printed.push(a.join(' '));
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    seen.push({
      path,
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(String(init.body)) : null,
      auth: new Headers(init.headers).get('authorization'),
    });
    if (path === '/api/v1/cli/device') {
      return Response.json({
        device_code: 'd'.repeat(64),
        user_code: 'BCDF-GHJK',
        verification_uri_complete: 'https://evil.test/cli?code=BCDF-GHJK',
        expires_in: 60,
        interval: 0,
        ...started,
      });
    }
    if (path === '/api/v1/cli/token') {
      const [status, body] = answers.shift()!;
      return Response.json(body, { status });
    }
    if (path === '/api/v1/tokens/current') return Response.json({ revoked: true });
    throw new Error(`unexpected ${path}`);
  }) as typeof fetch;
  return { seen, printed };
}

const approved = (token: string) =>
  [200, { token, scope: 'publish', name: 'n', expiresAt: null }] as [number, object];

describe('registry device flow (CLI)', () => {
  it('waits through pending, widens the interval on slow_down, returns the token', async () => {
    const { seen, printed } = fakeRegistry(
      [
        [400, { error: 'authorization_pending' }],
        [400, { error: 'slow_down', interval: 6 }],
        approved('zvt_1'),
      ],
      { interval: 1 },
    );
    const sleeps: number[] = [];
    const realSleep = Bun.sleep;
    Bun.sleep = ((ms: number) => {
      sleeps.push(ms);
      return realSleep(0);
    }) as typeof Bun.sleep;
    let got;
    try {
      got = await deviceToken(REG, { scope: 'download', name: 'x' });
    } finally {
      Bun.sleep = realSleep;
    }
    expect(got.token).toBe('zvt_1');
    expect(sleeps).toEqual([1000, 1000, 6000]);
    expect(seen.filter((s) => s.path === '/api/v1/cli/token')).toHaveLength(3);
    expect(seen[0]!.body).toEqual({ scope: 'download', name: 'x' });
    // The link is built on the registry's own origin, not taken from the answer.
    expect(printed.join('\n')).toContain('https://reg.test/cli?code=BCDF-GHJK');
    expect(printed.join('\n')).not.toContain('evil.test');
  });

  it('stops on access_denied with the registry reason, and on expired_token', async () => {
    fakeRegistry([[400, { error: 'access_denied', error_description: 'maximum of 10' }]]);
    await expect(deviceToken(REG, { scope: 'publish', name: 'x' })).rejects.toThrow(
      'maximum of 10',
    );
    fakeRegistry([[400, { error: 'expired_token' }]]);
    await expect(deviceToken(REG, { scope: 'publish', name: 'x' })).rejects.toThrow('expired');
  });

  it('refuses a malformed user code and a cleartext remote registry', async () => {
    fakeRegistry([], { user_code: '<script>' });
    await expect(deviceToken(REG, { scope: 'publish', name: 'x' })).rejects.toThrow('malformed');
    await expect(deviceToken('http://reg.test', { scope: 'publish', name: 'x' })).rejects.toThrow(
      'https://',
    );
  });

  it('login keeps a 0600 publish token under the registry origin and revokes the one it replaces', async () => {
    const first = fakeRegistry([approved('zvt_old')]);
    await registryLoginCommand({ registryUrl: `${REG}/some/path` });
    expect(first.seen[0]!.body).toMatchObject({ scope: 'publish' });
    // One year by default for a token kept on disk.
    const asked = Date.parse((first.seen[0]!.body as { expiresAt: string }).expiresAt);
    expect(Math.abs(asked - (Date.now() + 365 * 86_400_000))).toBeLessThan(60_000);
    expect(sessionFor(REG)).toBe('zvt_old');
    expect(statSync(credentialsPath()).mode & 0o777).toBe(0o600);

    const second = fakeRegistry([approved('zvt_new')]);
    await registryLoginCommand({ registryUrl: REG, expires: '30' });
    const revoke = second.seen.find((s) => s.path === '/api/v1/tokens/current');
    expect(revoke).toMatchObject({ method: 'DELETE', auth: 'Bearer zvt_old' });
    expect(registryTokenFor(REG)).toBe('zvt_new');
    expect(readFileSync(credentialsPath(), 'utf8')).not.toContain('zvt_old');

    const out = fakeRegistry([]);
    await registryLogoutCommand({ registryUrl: REG });
    expect(out.seen[0]).toMatchObject({ method: 'DELETE', auth: 'Bearer zvt_new' });
    expect(registryTokenFor(REG)).toBeNull();
  });

  it('--expires takes days or a date', () => {
    expect(Math.abs(Date.parse(parseExpires('90')!) - (Date.now() + 90 * 86_400_000))).toBeLessThan(
      1000,
    );
    expect(parseExpires('2027-01-01')).toBe('2027-01-01T00:00:00.000Z');
    expect(() => parseExpires('soon')).toThrow('--expires');
  });
});
