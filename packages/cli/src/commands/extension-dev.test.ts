import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundleOutputs } from '../lib/bundle-sources.js';
import { postDev, postReload, resignSteps } from './extension-dev.js';

describe('extension dev: a signed directory is packed and signed again before reload', () => {
  const withDir = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'zv-ext-dev-'));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('unsigned directory: nothing to redo', () => {
    withDir((dir) => expect(resignSteps(dir)).toBeNull());
  });

  test('signed directory: pack, then sign with the key that signed it', () => {
    withDir((dir) => {
      writeFileSync(
        join(dir, 'signature.json'),
        JSON.stringify({ keyId: 'op-1', tier: 'private' }),
      );
      expect(resignSteps(dir)).toEqual([
        ['extension', 'pack', '--dir', dir],
        ['extension', 'sign', '--dir', dir, '--key-id', 'op-1'],
      ]);
    });
  });

  test('signature.json without a keyId is refused, not signed with a default key', () => {
    withDir((dir) => {
      writeFileSync(join(dir, 'signature.json'), '{}');
      expect(() => resignSteps(dir)).toThrow(/names no keyId/);
    });
  });
});

describe('extension dev: only the endpoint can say that it reloaded', () => {
  const answering = async (res: () => Response, fn: (url: string) => Promise<void>) => {
    const server = Bun.serve({ port: 0, fetch: res });
    try {
      await fn(`http://localhost:${server.port}`);
    } finally {
      server.stop(true);
    }
  };

  test('a page with a 200 is not a reload', () =>
    answering(
      () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }),
      async (url) =>
        expect(await postReload(url, 'a')).toEqual({ ok: false, status: 200, body: null }),
    ));

  test('a JSON 404 is not the endpoint either', () =>
    answering(
      () => Response.json({ error: 'Not found' }, { status: 404 }),
      async (url) => expect((await postReload(url, 'a')).body).toBeNull(),
    ));

  test('its own answers are read as they are', async () => {
    await answering(
      () => Response.json({ ok: true, name: 'a' }),
      async (url) => expect((await postReload(url, 'a')).ok).toBe(true),
    );
    await answering(
      () => Response.json({ ok: false, error: 'not loaded' }, { status: 500 }),
      async (url) =>
        expect(await postReload(url, 'a')).toMatchObject({
          ok: false,
          status: 500,
          body: { error: 'not loaded' },
        }),
    );
  });
});

describe('extension run-job', () => {
  test('posts the name and the job to its own endpoint', async () => {
    let seen: unknown;
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        seen = [new URL(req.url).pathname, await req.json()];
        return Response.json({ ok: true, queued: 2 });
      },
    });
    try {
      const url = `http://localhost:${server.port}/`;
      const answer = await postDev(url, 'run_job', { name: 'a/b', job: 'beat' });
      expect(answer).toEqual({ ok: true, status: 200, body: { ok: true, queued: 2 } });
      expect(seen).toEqual(['/__zveltio_dev_run_job', { name: 'a/b', job: 'beat' }]);
    } finally {
      server.stop(true);
    }
  });
});

describe('extension dev: what pack writes is not an edit', () => {
  test('both bundles are outputs', () => {
    expect(bundleOutputs('/x')).toEqual(['/x/engine/index.js', '/x/engine/jobs.js']);
  });
});
