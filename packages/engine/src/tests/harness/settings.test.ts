/**
 * Phase C — /api/settings (routes/settings.ts public + admin upsert paths).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { decryptField } from '../../lib/data/index.js';
import { setSmtpSettings } from '../../lib/email.js';
import { SMTP_PASS_AAD } from '../../lib/mail-settings.js';
import { toJsonb } from '../../lib/jsonb.js';
import { effectiveTimeZone } from '../../lib/tenancy/index.js';
import { refreshTuning, seedTuningFromEnv, TUNING, tuning } from '../../lib/tuning.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const KEY = `site_name_harness_${Date.now()}`;

d('settings routes (in-process)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
  });

  afterAll(async () => {
    if (db) {
      await db
        .deleteFrom('zv_settings')
        .where('key', 'in', [
          'site_name',
          'smtp_pass',
          'company_name',
          'smtp_host',
          'query_cache_ttl_seconds',
          'request_log_sample_rate',
          'request_log_retention_days',
          'max_upload_size_mb',
        ])
        .execute()
        .catch(() => {});
      await refreshTuning(db).catch(() => {});
      setSmtpSettings(null);
    }
  });

  it('GET /api/settings/public returns whitelisted public settings', async () => {
    // Three rows, one per guard: public and whitelisted (served), public but
    // not whitelisted (a secret someone flagged public), whitelisted but not
    // public. Only the first may come back.
    await sql`
      INSERT INTO zv_settings (key, value, is_public, updated_at) VALUES
        ('site_name', ${JSON.stringify(KEY)}::jsonb, true, now()),
        ('smtp_pass', '"leaked-if-served"'::jsonb, true, now()),
        ('company_name', '"private-co"'::jsonb, false, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, is_public = EXCLUDED.is_public
    `.execute(db);

    const res = await app.request('/api/settings/public');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.site_name).toBe(KEY);
    expect(body).not.toHaveProperty('smtp_pass');
    expect(body).not.toHaveProperty('company_name');
    expect(typeof body.registration_enabled).toBe('boolean');
    // ADR 0043: always present, so a front end never guesses a tile host.
    expect(body.map_tiles).toEqual({
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '© OpenStreetMap contributors',
    });
    process.env.ZVELTIO_MAP_TILES = 'off';
    try {
      const off = (await (await app.request('/api/settings/public')).json()) as Record<
        string,
        unknown
      >;
      expect(off).toHaveProperty('map_tiles', null);
    } finally {
      delete process.env.ZVELTIO_MAP_TILES;
    }

    await sql`DELETE FROM zv_settings WHERE key IN ('smtp_pass', 'company_name')`.execute(db);
  });

  it('refuses a key nothing reads, rather than store it without effect', async () => {
    for (const key of [
      'api_rate_limit',
      'audit_log_retention_days',
      'default_collection_permissions',
      'primary_color',
      'rate_limiting',
      's3_bucket_public',
      's3_public_url',
      'session_max_age_days',
    ]) {
      const res = await app.request(`/api/settings/${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ value: 1 }),
      });
      expect(res.status, key).toBe(400);
    }
  });

  it('never returns a secret setting in plaintext, on any read or write path', async () => {
    const secret = `hunter2-${Date.now()}`;
    const put = await app.request('/api/settings/smtp_pass', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ value: secret }),
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { value: unknown }).value).toBe('********');

    const list = await app.request('/api/settings', { headers: { cookie } });
    expect(((await list.json()) as Record<string, unknown>).smtp_pass).toBe('********');

    // The single-key read handed back the plaintext the list had stopped
    // disclosing.
    const one = await app.request('/api/settings/smtp_pass', { headers: { cookie } });
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ key: 'smtp_pass', value: '********' });

    // Saving the form unchanged sends the mask back; that must not overwrite
    // the stored secret with eight asterisks.
    const resave = await app.request('/api/settings/smtp_pass', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ value: '********' }),
    });
    expect(resave.status).toBe(200);
    const stored = await sql<{ value: unknown }>`
      SELECT value FROM zv_settings WHERE key = 'smtp_pass'
    `.execute(db);
    // Sealed at rest, under the row it lives in.
    expect(stored.rows[0]?.value).not.toBe(secret);
    expect(await decryptField(String(stored.rows[0]?.value), SMTP_PASS_AAD)).toBe(secret);

    // A non-secret key still reads back as itself.
    await app.request('/api/settings/smtp_host', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ value: 'smtp.example.test' }),
    });
    const host = await app.request('/api/settings/smtp_host', { headers: { cookie } });
    expect(await host.json()).toEqual({ key: 'smtp_host', value: 'smtp.example.test' });
  });

  it('GET /api/settings lists all settings for admins', async () => {
    const res = await app.request('/api/settings', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body).toBe('object');
  });

  it('PUT /api/settings/:key upserts a writable setting', async () => {
    const res = await app.request('/api/settings/site_name', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ value: KEY, is_public: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; value: string };
    expect(body.success).toBe(true);
    expect(body.value).toBe(KEY);
  });

  it('PATCH /api/settings/bulk updates multiple writable keys', async () => {
    const res = await app.request('/api/settings/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ timezone: 'UTC', language: 'en' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; updated: string[] };
    expect(body.success).toBe(true);
    expect(body.updated).toContain('timezone');
  });

  it('what the settings form saves is what every page reads: language, zone and date format', async () => {
    const bulk = (body: unknown) =>
      app.request('/api/settings/bulk', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
    const mine = ['language', 'timezone', 'date_format'];
    const before = await sql<{ key: string; value: unknown; is_public: boolean }>`
      SELECT key, value, is_public FROM zv_settings WHERE key = ANY(${mine}::text[])`.execute(db);
    await sql`DELETE FROM zv_settings WHERE key = ANY(${mine}::text[])`.execute(db);
    try {
      const saved = { language: 'ro', timezone: 'Europe/Bucharest', date_format: 'eu' };
      expect((await bulk(saved)).status).toBe(200);
      const open = await (await app.request('/api/settings/public')).json();
      expect(open).toMatchObject(saved);
      expect(await effectiveTimeZone(db, null)).toBe('Europe/Bucharest');

      expect((await bulk({ timezone: 'Mars/Base' })).status).toBe(400);
      expect((await bulk({ timezone: '' })).status).toBe(200);
      expect((await bulk(null)).status).toBe(400);
      const put = await app.request('/api/settings/timezone', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ value: 'EST5' }),
      });
      expect(put.status).toBe(400);
    } finally {
      await sql`DELETE FROM zv_settings WHERE key = ANY(${mine}::text[])`.execute(db);
      for (const r of before.rows) {
        await sql`INSERT INTO zv_settings (key, value, is_public)
                  VALUES (${r.key}, ${toJsonb(r.value)}, ${r.is_public})`.execute(db);
      }
    }
  });

  it('rejects writes to readonly settings keys', async () => {
    const res = await app.request('/api/settings/auth_secret', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ value: 'nope' }),
    });
    expect(res.status).toBe(403);
  });

  // ADR 0067: a live tuning setting is range-checked on both write paths and
  // takes effect in this instance on the write, not at the next reload.
  it('checks a tuning setting and applies it at once', async () => {
    const put = (value: unknown) =>
      app.request('/api/settings/query_cache_ttl_seconds', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ value }),
      });
    for (const bad of [-1, 3601, 2.5, 'ten', null]) expect((await put(bad)).status).toBe(400);
    expect(tuning('query_cache_ttl_seconds')).toBe(10);
    expect((await put(0)).status).toBe(200);
    expect(tuning('query_cache_ttl_seconds')).toBe(0);

    const bulk = (body: object) =>
      app.request('/api/settings/bulk', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
    expect((await bulk({ request_log_sample_rate: 2 })).status).toBe(400);
    expect((await bulk({ request_log_sample_rate: 0.5 })).status).toBe(200);
    expect(tuning('request_log_sample_rate')).toBe(0.5);
  });

  it('lists the tuning settings in force with their ranges, to an administrator only', async () => {
    const res = await app.request('/api/settings/tuning', { headers: { cookie } });
    expect(res.status).toBe(200);
    const { settings } = (await res.json()) as { settings: { key: string; value: number }[] };
    expect(settings.map((s) => s.key).sort()).toEqual(Object.keys(TUNING).sort());
    // One nobody wrote answers its default, one written above its value.
    expect(settings.find((s) => s.key === 'max_ext_body_size_mb') as unknown).toEqual({
      key: 'max_ext_body_size_mb',
      value: 100,
      default: 100,
      min: 1,
      max: 10240,
      integer: true,
    });
    expect(settings.find((s) => s.key === 'request_log_sample_rate')?.value).toBe(0.5);
    expect((await app.request('/api/settings/tuning')).status).toBe(401);
  });

  // An upgrade keeps what the operator configured: the old variable seeds the
  // setting once, never over a row an administrator wrote.
  it('carries a still-set old variable into the setting once', async () => {
    await db
      .deleteFrom('zv_settings')
      .where('key', 'in', ['request_log_retention_days', 'max_upload_size_mb'])
      .execute();
    await seedTuningFromEnv(db, { REQUEST_LOG_RETENTION_DAYS: '0', MAX_UPLOAD_BYTES: '104857601' });
    await refreshTuning(db);
    expect(tuning('request_log_retention_days')).toBe(0);
    expect(tuning('max_upload_size_mb')).toBe(101);
    await seedTuningFromEnv(db, { REQUEST_LOG_RETENTION_DAYS: '90' });
    await refreshTuning(db);
    expect(tuning('request_log_retention_days')).toBe(0);
  });
});
