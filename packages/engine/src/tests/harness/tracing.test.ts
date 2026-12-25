/**
 * Tracing, as an operator sets it up: the endpoint in the environment, a collector
 * behind it, and a request. No part of the SDK is replaced: with it mocked, the engine
 * passed every test while an import it could not resolve kept tracing off.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { context, propagation, trace } from '@opentelemetry/api';
import type { Hono } from 'hono';
import { DDLManager } from '../../lib/data/index.js';
import type { Database } from '../../db/index.js';
import { safeFetch } from '../../lib/edge-functions/safe-fetch.js';
import { _setPushRetryDelaysForTests, sendPushToUser } from '../../lib/push-notifications.js';
import { initTelemetry, stopTelemetry } from '../../lib/runtime/telemetry.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { CannedDb } from '../unit/fixtures/canned-db.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `traced_${Date.now()}`;
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const CALLER = '00f067aa0ba902b7';

interface Span {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  status?: { code: number; message?: string };
  attributes?: { key: string; value: unknown }[];
}

d('tracing', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  const paths: string[] = [];
  const spans: Span[] = [];
  const before = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const collector = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      const body = (await req.json()) as {
        resourceSpans: { scopeSpans: { spans: Span[] }[] }[];
      };
      for (const r of body.resourceSpans) for (const s of r.scopeSpans) spans.push(...s.spans);
      return Response.json({});
    },
  });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [{ name: 'label', type: 'text', required: true, unique: false, indexed: false }],
    } as never);
  });

  afterAll(async () => {
    await stopTelemetry();
    trace.disable();
    context.disable();
    propagation.disable();
    if (before === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = before;
    await collector.stop(true);
    if (db) await dropTestCollection(db, COLLECTION);
  });

  it("sends a request's spans to the collector, inside the caller's trace", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
    const warn = spyOn(console, 'warn');
    await initTelemetry();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('OpenTelemetry'))).toEqual([]);
    warn.mockRestore();

    const res = await app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        traceparent: `00-${TRACE}-${CALLER}-01`,
      },
      body: JSON.stringify({ label: 'one' }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('traceparent')).toStartWith(`00-${TRACE}-`);
    expect(res.headers.get('content-type')).toContain('json');

    // A call to another server: the host and the status, never the address.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith('https://93.184.215.14/') || String(input).includes('push.apple.com')
        ? new Response('', { status: 503 })
        : realFetch(input, init)) as unknown as typeof fetch;
    try {
      const called = await safeFetch('https://93.184.215.14/hook/s3cret?key=s3cret', {
        method: 'post',
      });
      expect(called.status).toBe(503);
      await expect(safeFetch('http://10.0.0.7/s3cret')).rejects.toThrow();
      const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
        'sign',
        'verify',
      ]);
      const key = Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
      process.env.APNS_KEY = `-----BEGIN PRIVATE KEY-----\n${key.toString('base64')}\n-----END PRIVATE KEY-----`;
      process.env.APNS_KEY_ID = 'ABC1234567';
      process.env.APNS_TEAM_ID = 'TEAM123456';
      process.env.APNS_BUNDLE_ID = 'com.example.app';
      _setPushRetryDelaysForTests([]);
      // Apple reads the device token from the path.
      const devices = new CannedDb();
      devices.when(/zvd_push_tokens/, [{ id: 't1', token: 's3cret', platform: 'apns' }]);
      await sendPushToUser(devices.kysely as unknown as Database, 'u1', { title: 'a', body: 'b' });
    } finally {
      globalThis.fetch = realFetch;
      for (const k of ['KEY', 'KEY_ID', 'TEAM_ID', 'BUNDLE_ID']) delete process.env[`APNS_${k}`];
    }

    // What is not sent yet goes when the engine stops.
    await stopTelemetry();

    expect(new Set(paths)).toEqual(new Set(['/v1/traces']));
    const request = spans.find((s) => s.name === `POST /api/data/${COLLECTION}`);
    expect(request).toMatchObject({ traceId: TRACE, parentSpanId: CALLER });
    const query = spans.find((s) => s.name === `db.query zvd_${COLLECTION}.create`);
    expect(query).toMatchObject({ traceId: TRACE, parentSpanId: request?.spanId });

    const ERROR = 2;
    const call = spans.find((s) => s.name === 'POST 93.184.215.14');
    expect(call?.status?.code).toBe(ERROR);
    expect(call?.attributes).toContainEqual({
      key: 'http.response.status_code',
      value: { intValue: 503 },
    });
    const refused = spans.find((s) => s.name === 'GET 10.0.0.7');
    expect(refused?.status).toEqual({ code: ERROR });
    const push = spans.find((s) => s.name === 'POST api.sandbox.push.apple.com');
    expect(push?.status?.code).toBe(ERROR);
    expect(JSON.stringify([call, refused, push])).not.toContain('s3cret');
  });
});
