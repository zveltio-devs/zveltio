/**
 * `/api/x/` redirects to `/api/x` with a RELATIVE Location.
 *
 * Behind a TLS-terminating proxy (Caddy, ADR 0070) the engine sees
 * `http://host/...`; an absolute Location built from that sent an https Studio
 * page to http, which the browser blocked as mixed content (Storage: "Failed
 * to fetch").
 */
import { describe, expect, it } from 'bun:test';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('trailing-slash redirect', () => {
  it('keeps the scheme the browser used: Location is a path, query kept', async () => {
    const { app } = await getTestApp();
    const res = await app.request('http://192.168.1.10/api/storage/?page=2', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('/api/storage?page=2');
  });
});
