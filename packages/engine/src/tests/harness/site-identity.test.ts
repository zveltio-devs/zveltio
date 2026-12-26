/**
 * The app name, logo and address saved in Settings: served to every page, and
 * used in an invitation. They were saved and nothing read them.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { siteIdentity } from '../../lib/site-identity.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const KEYS = ['app_name', 'logo_url', 'site_url'];

d('name, logo and address of the App', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;
  const savedUrl = process.env.SITE_URL;
  const clear = () => db.deleteFrom('zv_settings').where('key', 'in', KEYS).execute();

  beforeAll(async () => {
    delete process.env.SITE_URL;
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await clear();
  });
  afterAll(async () => {
    if (savedUrl === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = savedUrl;
    if (db) await clear();
  });

  const save = (values: Record<string, unknown>) =>
    app.request('/api/settings/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(values),
    });
  const inviteUrl = async () => {
    const res = await app.request('/api/users/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ email: `site-${crypto.randomUUID()}@test.local` }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { invite_url: string }).invite_url;
  };

  it('are served to a visitor, and the address starts an invitation link', async () => {
    const res = await save({
      app_name: 'Primăria Exemplu',
      logo_url: 'https://cdn.example.com/logo.svg',
      site_url: 'https://app.example.com/',
    });
    expect(res.status).toBe(200);
    const pub = (await (await app.request('/api/settings/public')).json()) as Record<
      string,
      unknown
    >;
    expect(pub.app_name).toBe('Primăria Exemplu');
    expect(pub.logo_url).toBe('https://cdn.example.com/logo.svg');
    expect(await inviteUrl()).toStartWith('https://app.example.com/accept-invite?token=');
    expect((await siteIdentity(db)).name).toBe('Primăria Exemplu');
  });

  it("without either, the engine's own address starts the link", async () => {
    await save({ site_url: '' });
    const saved = process.env.BETTER_AUTH_URL;
    process.env.BETTER_AUTH_URL = 'https://engine.example.com/';
    try {
      expect(await inviteUrl()).toStartWith('https://engine.example.com/accept-invite?');
    } finally {
      if (saved === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = saved;
    }
  });

  it("the environment's SITE_URL wins", async () => {
    process.env.SITE_URL = 'https://env.example.com';
    try {
      expect(await inviteUrl()).toStartWith('https://env.example.com/accept-invite?');
    } finally {
      delete process.env.SITE_URL;
    }
  });

  it('an address a browser would run, or cannot open, is refused', async () => {
    for (const value of ['javascript:alert(1)', 'app.example.com', '//evil.example', 5]) {
      expect((await save({ site_url: value })).status).toBe(400);
      expect((await save({ logo_url: value })).status).toBe(400);
    }
    expect((await save({ logo_url: '/files/logo.svg', site_url: '' })).status).toBe(200);
    expect(await inviteUrl()).toStartWith('http://localhost:3000/accept-invite?');
  });
});
