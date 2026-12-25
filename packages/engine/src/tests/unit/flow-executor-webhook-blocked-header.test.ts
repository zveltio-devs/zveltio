/**
 * flow-executor.ts — webhook step strips blocked credential-injection headers
 * and fails on an HTTP error.
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type { Database } from '../../db/index.js';
import { CannedDb } from './fixtures/canned-db.js';

const { _internalForTests } = await import('../../lib/flows/flow-executor.js');
const { executeStep } = _internalForTests;

describe('executeStep — webhook', () => {
  let originalFetch: typeof fetch;
  let warnSpy: ReturnType<typeof spyOn>;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    warnSpy.mockRestore();
  });

  it('drops Authorization from custom headers and warns', async () => {
    originalFetch = globalThis.fetch;
    warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    let sent: Headers | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      return { ok: true, status: 200 };
    }) as unknown as typeof fetch;

    const { output } = await executeStep(
      new CannedDb().kysely as unknown as Database,
      {
        type: 'webhook',
        config: {
          url: 'https://example.com/hooks/flow',
          method: 'POST',
          headers: {
            Authorization: 'Bearer stolen',
            'X-Forwarded-Host': 'internal',
            Forwarded: 'host=internal;proto=http',
            'X-Forwarded-Proto': 'http',
            'X-Api-Key': 'receiver-key',
            'X-Zveltio-Signature': 'forged',
            'X-Custom': 'ok',
          },
          body: { ok: true },
        },
      },
      {},
      {},
    );

    expect(output.ok).toBe(true);
    // The header is gone from the request itself, not merely warned about.
    expect(sent?.get('Authorization')).toBeNull();
    expect(sent?.get('X-Forwarded-Host')).toBeNull();
    expect(sent?.get('Forwarded')).toBeNull();
    expect(sent?.get('X-Forwarded-Proto')).toBeNull();
    expect(sent?.get('X-Zveltio-Signature')).toBeNull();
    // The same list as a webhook delivery: a key for the author's own receiver passes.
    expect(sent?.get('X-Api-Key')).toBe('receiver-key');
    expect(sent?.get('X-Custom')).toBe('ok');
    expect(warnSpy.mock.calls.some((c: unknown[]) => String(c[0]).includes('Blocked header'))).toBe(
      true,
    );
  });

  it('fails the step when the receiver answers with an HTTP error', async () => {
    originalFetch = globalThis.fetch;
    warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    for (const status of [304, 405, 503]) {
      globalThis.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch;
      await expect(
        executeStep(
          new CannedDb().kysely as unknown as Database,
          { type: 'webhook', config: { url: 'https://example.com/hooks/flow' } },
          {},
          {},
        ),
      ).rejects.toThrow(`answered HTTP ${status}`);
    }
  });
});
