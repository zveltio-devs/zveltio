/**
 * `maintenance_mode` and `allowed_file_types` (`lib/service-settings.ts`): both
 * were saved and nothing read them.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import {
  registerSignInProviders,
  unregisterSignInProviders,
} from '../../lib/extensions/sign-in.js';
import { problemOnError } from '../../lib/problem.js';
import { refreshServiceSettings } from '../../lib/service-settings.js';
import {
  extensionAuthGate,
  registerExtensionPublicRoutes,
  unregisterExtensionPublicRoutes,
} from '../../middleware/extension-auth-gate.js';
import { maintenanceGate } from '../../middleware/maintenance.js';
import {
  createGodSession,
  createMemberSession,
  forgetInstalled,
  getTestApp,
  harnessAvailable,
  markInstalled,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('service settings', () => {
  let app: Hono;
  let db: Database;
  let god: string;
  let member: string;

  const clear = async () => {
    await db
      .deleteFrom('zv_settings')
      .where('key', 'in', ['maintenance_mode', 'allowed_file_types'])
      .execute();
    await refreshServiceSettings(db);
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    member = (await createMemberSession(app, db)).cookie;
  });
  afterEach(clear);
  afterAll(async () => {
    if (db) await clear();
  });

  const save = (key: string, value: unknown) =>
    app.request(`/api/settings/${key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: JSON.stringify({ value }),
    });
  const get = (path: string, cookie?: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers: { ...headers, ...(cookie ? { cookie } : {}) } });

  it('maintenance answers 503 to everyone but an instance administrator', async () => {
    expect((await get('/api/me', member)).status).toBe(200);
    expect((await save('maintenance_mode', true)).status).toBe(200);

    for (const res of [
      await get('/api/me', member),
      await get('/api/collections'),
      await get('/api/collections', undefined, { 'X-API-Key': 'zvk_nothing' }),
      await get('/ext/nothing/here', member),
    ]) {
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('60');
      expect(((await res.json()) as { code: string }).code).toBe('maintenance');
    }
    expect((await get('/api/collections', god)).status).toBe(200);

    expect((await save('maintenance_mode', false)).status).toBe(200);
    expect((await get('/api/me', member)).status).toBe(200);
  });

  it('leaves open what gets an administrator back in, and what a page and a probe ask', async () => {
    await save('maintenance_mode', true);
    const shown = await get('/api/settings/public');
    expect(shown.status).toBe(200);
    expect(((await shown.json()) as { maintenance_mode: boolean }).maintenance_mode).toBe(true);
    for (const path of [
      '/api/auth/get-session',
      '/api/health',
      '/health',
      '/api/sign-in/providers',
    ]) {
      expect((await get(path)).status, path).toBe(200);
    }
    const recovery = await app.request('/api/permissions/bootstrap', { method: 'POST' });
    expect(recovery.status).not.toBe(503);
  });

  it("an extension's public route stays open only where the extension signs people in", async () => {
    await save('maintenance_mode', true);
    const auth = { api: { getSession: async () => null } };
    const names = ['test/sso', 'test/shop'];
    const ext = new Hono();
    ext.onError(problemOnError);
    ext.use('/ext/*', extensionAuthGate(auth as never, db));
    ext.use('/ext/*', maintenanceGate(auth));
    ext.all('/ext/*', (c) => c.text('in'));
    await markInstalled(db, ...names);
    for (const name of names)
      registerExtensionPublicRoutes(name, [{ method: 'GET', path: '/open/*', access: 'public' }]);
    registerSignInProviders('test/sso', [
      { id: 'sso', label: 'SSO', kind: 'redirect', route: '/open/start' },
    ]);
    try {
      expect((await ext.request('/ext/test/sso/open/callback')).status).toBe(200);
      expect((await ext.request('/ext/test/shop/open/cart')).status).toBe(503);
    } finally {
      unregisterSignInProviders('test/sso');
      await forgetInstalled(db, ...names);
      for (const name of names) unregisterExtensionPublicRoutes(name);
    }
  });

  it('takes only the listed file types, at both upload doors', async () => {
    const send = (name: string) => {
      const form = new FormData();
      form.set('file', new File(['hello'], name));
      return app.request('/api/storage/upload', {
        method: 'POST',
        headers: { cookie: god },
        body: form,
      });
    };
    const open = (name: string) =>
      app.request('/api/storage/uploads', {
        method: 'POST',
        headers: {
          cookie: god,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': '5',
          'Upload-Metadata': `filename ${Buffer.from(name).toString('base64')}`,
        },
      });

    expect((await save('allowed_file_types', ['txt'])).status).toBe(200);
    for (const door of [send, open]) {
      for (const name of ['run.exe', 'noextension', 'txt', 'a.txt.exe']) {
        const res = await door(name);
        expect(res.status, name).toBe(415);
        expect(await res.text()).toContain('Allowed: txt');
      }
      expect((await door('NOTE.TXT')).status).toBe(201);
    }
    expect((await save('allowed_file_types', [])).status).toBe(200);
    expect((await send('run.exe')).status).toBe(201);
  });

  it('refuses a value it could not apply', async () => {
    expect((await save('maintenance_mode', 'yes')).status).toBe(400);
    for (const bad of ['pdf', ['.pdf'], ['PDF'], [1]]) {
      expect((await save('allowed_file_types', bad)).status).toBe(400);
    }
  });
});
