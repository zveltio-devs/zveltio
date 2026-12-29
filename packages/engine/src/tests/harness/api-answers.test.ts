/**
 * The answers the API gives, written down in `routes/api-answers.json` (ADR 0097). That each
 * answer fits is checked where the harness asks (testing/answer-watch.ts); here:
 * that no contract route is left out, and how an answer is compared.
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import answers from '../../routes/api-answers.json';
import { buildSpec } from '../../routes/openapi.js';
import {
  breaks,
  fillFromTables,
  mergeShapes,
  misfits,
  shapeOf,
} from '../../testing/answer-shapes.js';
import { contractRoutes } from '../../testing/answer-watch.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

/** Contract routes with no JSON success answer to describe, and why. */
const LEFT_OUT: Record<string, string> = {
  'GET /api/admin/audit/export': 'a CSV file, or lines of JSON',
  'GET /api/admin/types': 'TypeScript',
  'GET /api/admin/types/:collection': 'TypeScript',
  'GET /api/data/:collection/:id/files/:field': 'a redirect to the file',
  'GET /api/openapi.json': 'the document that shows the answers',
  'GET /api/realtime/stream': 'a stream of events',
  'GET /api/storage/:id/transform': 'an image',
  'GET /api/ws': 'a WebSocket',
  'POST /api/storage/uploads': 'headers only (tus)',
  'GET /api/storage/uploads/:id': 'headers only (tus)',
  'PATCH /api/storage/uploads/:id': 'headers only (tus)',
  'DELETE /api/storage/uploads/:id': 'headers only (tus)',
  'POST /api/auth/step-up/check-password': 'no body',
  // Runs pg_dump, which no unit runner has to have; `backup-schedules.test.ts` covers it.
  'POST /api/backup/schedules/:id/trigger': 'needs the PostgreSQL client tools',
};

const d = harnessAvailable() ? describe : describe.skip;

d('the answers of the contract routes', () => {
  let app: Hono;
  beforeAll(async () => {
    ({ app } = await getTestApp());
  });

  it('are written down, or left out for a reason', () => {
    const routes = [...new Set(contractRoutes(app).map((r) => `${r.method} ${r.path}`))].sort();
    expect(routes.length).toBeGreaterThan(200);
    const described = (op: string) => op in answers;
    expect(routes.filter((op) => !described(op) && !(op in LEFT_OUT))).toEqual([]);
    expect(Object.keys(LEFT_OUT).filter((op) => described(op) || !routes.includes(op))).toEqual([]);
    expect(Object.keys(LEFT_OUT).filter((op) => described(op) || !routes.includes(op))).toEqual([]);
  });

  it('are in the OpenAPI document, each with its schema', () => {
    const { paths } = buildSpec() as unknown as {
      paths: Record<string, Record<string, { responses: Record<string, { content?: unknown }> }>>;
    };
    const list = paths['/admin/advisor']?.get?.responses['200']?.content as {
      'application/json': { schema: { properties: Record<string, unknown> } };
    };
    expect(Object.keys(list['application/json'].schema.properties)).toEqual([
      'failed',
      'findings',
      'ranAt',
    ]);
    // Written by hand and seen: the words stay, over the whole answer.
    const health = paths['/health']?.get?.responses['200'] as unknown as typeof list & {
      description: string;
      content: typeof list;
    };
    expect(health.description).toBe('Engine is healthy');
    expect(health.content['application/json'].schema.properties).toMatchObject({
      status: { enum: ['ok', 'degraded'] },
      demo_mode: { type: 'boolean' },
    });
  });
});

describe('how answers are compared', () => {
  const OP = 'GET /api/x';
  const known = shapeOf({ id: 'a', at: '2026-12-27T00:00:00Z', tags: ['x'], n: 1 }, OP);

  it('what was only ever seen empty or null may turn out to hold something', () => {
    expect(misfits(shapeOf({ last: null }, OP), shapeOf({ last: 'a' }, OP))).toEqual([]);
    expect(breaks(shapeOf({ last: null }, OP), shapeOf({ last: 'a' }, OP))).toEqual([]);
    expect(misfits(shapeOf({ rows: [] }, OP), shapeOf({ rows: [{ id: 'a' }] }, OP))).toEqual([]);
  });

  it('a list may hold rows with more than was written down, never with less', () => {
    const rows = shapeOf({ rows: [{ id: 'a' }] }, OP);
    expect(misfits(rows, shapeOf({ rows: [{ id: 'a', note: 'x' }] }, OP))).toEqual([]);
    expect(misfits(rows, shapeOf({ rows: [{ note: 'x' }] }, OP))).toEqual(['rows[].id is missing']);
  });

  it('a field that went, became null or changed type does not fit, nor a new one', () => {
    const why = (v: unknown) => misfits(known, shapeOf(v, OP));
    const whole = { id: 'b', at: '2025-01-01T00:00:00.5Z', tags: [], n: 2 };
    expect(why(whole)).toEqual([]);
    expect(why({ ...whole, n: undefined })).toEqual(['n is missing']);
    expect(why({ ...whole, n: null })).toEqual(['n is null, described as number']);
    expect(why({ ...whole, at: 'yesterday' })).toEqual(['at is not a date-time']);
    expect(why({ ...whole, tags: [1] })).toEqual(['tags[] is number, described as string']);
    expect(why({ ...whole, more: true })).toEqual(['more is not described']);
  });

  it('two answers together allow what either had, and say what that breaks', () => {
    const both = mergeShapes(known, shapeOf({ id: null, tags: [] }, OP));
    expect(both.required).toEqual(['id', 'tags']);
    expect(both.properties?.id).toEqual({ type: ['string', 'null'] });
    expect(breaks(known, both)).toEqual([
      'id may now be null',
      'at may now be missing',
      'n may now be missing',
    ]);
    expect(breaks(both, known)).toEqual([]);
    expect(breaks(known, shapeOf({ id: 'a' }, OP))).toEqual([
      'at is gone',
      'tags is gone',
      'n is gone',
    ]);
  });

  it("a row's columns say what may be null, and what one seen only as null is", () => {
    const row = { id: 'a', name: 'x', note: null, sent_at: null, size: 1 };
    const shape = shapeOf({ rows: [row] }, OP);
    const col = (type: string, nullable: boolean) => ({ type, nullable });
    fillFromTables(shape, {
      zv_other: { id: col('text', true), name: col('text', true) },
      zv_things: {
        id: col('uuid', false),
        name: col('text', true),
        note: col('text', true),
        sent_at: col('timestamp with time zone', true),
      },
    });
    expect(shape.properties?.rows?.items?.properties).toEqual({
      id: { type: 'string' },
      name: { type: ['string', 'null'] },
      note: { type: ['string', 'null'] },
      sent_at: { type: ['string', 'null'], format: 'date-time' },
      size: { type: 'number' },
    });
  });

  it('the document never says a value is always null', () => {
    expect(JSON.stringify(buildSpec().paths)).not.toContain('"type":"null"');
  });

  it("leaves a record's own fields open", () => {
    const op = 'GET /api/data/:collection';
    expect(shapeOf({ records: [{ any: 1 }] }, op).properties?.records).toEqual({
      type: 'array',
      items: { type: 'object', additionalProperties: true },
    });
  });
});
