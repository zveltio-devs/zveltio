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
import { initTelemetry, stopTelemetry } from '../../lib/runtime/telemetry.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLLECTION = `traced_${Date.now()}`;
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const CALLER = '00f067aa0ba902b7';

interface Span {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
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
    // What is not sent yet goes when the engine stops.
    await stopTelemetry();

    expect(new Set(paths)).toEqual(new Set(['/v1/traces']));
    const request = spans.find((s) => s.name === `POST /api/data/${COLLECTION}`);
    expect(request).toMatchObject({ traceId: TRACE, parentSpanId: CALLER });
    const query = spans.find((s) => s.name === `db.query zvd_${COLLECTION}.create`);
    expect(query).toMatchObject({ traceId: TRACE, parentSpanId: request?.spanId });
  });
});
