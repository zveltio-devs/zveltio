/**
 * ADR 0069: the engine's one registry credential, `ZVELTIO_REGISTRY_DOWNLOAD_TOKEN`, goes
 * to the registry and nowhere else. A catalogue entry may name a `download_url`
 * on another origin; the token must not follow it there.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { REGISTRY_URL, downloadExtension } from '../../lib/extensions/extension-download.js';

const originalFetch = globalThis.fetch;
const savedToken = process.env.ZVELTIO_REGISTRY_DOWNLOAD_TOKEN;
let seen: { url: string; auth: string | null }[] = [];

beforeEach(() => {
  seen = [];
  process.env.ZVELTIO_REGISTRY_DOWNLOAD_TOKEN = 'zv-download-token';
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
    return new Response('stop here', { status: 500 });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (savedToken === undefined) delete process.env.ZVELTIO_REGISTRY_DOWNLOAD_TOKEN;
  else process.env.ZVELTIO_REGISTRY_DOWNLOAD_TOKEN = savedToken;
});

const entry = (download_url?: string) =>
  ({ name: 'paid/ext', version: '1.0.0', download_url }) as never;

async function firstRequest(download_url?: string) {
  await downloadExtension(entry(download_url), '/tmp/zveltio-token-test').catch(() => {});
  return seen[0];
}

describe('ZVELTIO_REGISTRY_DOWNLOAD_TOKEN', () => {
  it('is sent as a bearer token to the registry', async () => {
    const req = await firstRequest();
    expect(req.url.startsWith(REGISTRY_URL)).toBe(true);
    expect(req.auth).toBe('Bearer zv-download-token');
  });

  it('is not sent to a download_url on another origin', async () => {
    const req = await firstRequest('https://elsewhere.example/a.zip');
    expect(req.url).toBe('https://elsewhere.example/a.zip');
    expect(req.auth).toBeNull();
  });

  it('sends nothing when unset', async () => {
    delete process.env.ZVELTIO_REGISTRY_DOWNLOAD_TOKEN;
    expect((await firstRequest()).auth).toBeNull();
  });
});
