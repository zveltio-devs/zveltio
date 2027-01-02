// A path nothing serves is a page only when it is read. A POST that got the
// app's shell with a 200 told `extension dev` that the engine had reloaded.
import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('a write to a path that does not exist', () => {
  let app: Hono;
  beforeAll(async () => {
    ({ app } = await getTestApp());
  });

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    it(`${method} answers 404 with a problem, never a page`, async () => {
      const res = await app.request('/no-such-path', { method });
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('json');
    });
  }
});
