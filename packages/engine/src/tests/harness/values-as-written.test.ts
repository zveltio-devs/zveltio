/**
 * A value is read the way it was written. A `geometry` answered the column's
 * binary form in hexadecimal, and on the pg driver an `interval` answered
 * `{"days":1}` for `1 day`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `written_${Date.now()}`;

const POINT = { type: 'Point', coordinates: [26.1025, 44.4268] };
const RING = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 0],
];
const SHAPES = [
  POINT,
  { type: 'Point', coordinates: [1, 2, 3] },
  { type: 'Point', coordinates: [] },
  {
    type: 'LineString',
    coordinates: [
      [0.1, 0.2],
      [3, 4],
    ],
  },
  {
    type: 'Polygon',
    coordinates: [
      RING,
      [
        [1, 0.5],
        [2, 0.5],
        [2, 1],
        [1, 0.5],
      ],
    ],
  },
  {
    type: 'MultiPoint',
    coordinates: [
      [1, 2],
      [3, 4],
    ],
  },
  {
    type: 'MultiLineString',
    coordinates: [
      [
        [0, 0],
        [1, 1],
      ],
      [
        [2, 2],
        [3, 3],
      ],
    ],
  },
  { type: 'MultiPolygon', coordinates: [[RING]] },
  {
    type: 'GeometryCollection',
    geometries: [
      POINT,
      {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      },
    ],
  },
];

d('a value is read as it was written', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';
  let postgis = false;

  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const make = (name: string, type: string) =>
    DDLManager.createCollection(db, {
      name,
      fields: [{ name: 'v', type, required: false, unique: false, indexed: false }],
    } as never);

  /** Written, then read by every door; what was read is taken back unchanged. */
  async function roundTrip(collection: string, values: unknown[]) {
    const base = `/api/data/${collection}`;
    for (const v of values) {
      const made = await call(base, 'POST', { v });
      expect(made.status).toBe(201);
      const { id } = made.body;
      expect(made.body.v).toEqual(v);
      expect((await call(`${base}/${id}`)).body.v).toEqual(v);
      expect((await call(`${base}/${id}`, 'PATCH', { v })).status).toBe(200);
      const list = (query: string) => call(`${base}?limit=100${query}`);
      for (const query of ['', `&as_of=${new Date().toISOString()}`]) {
        const { body } = await list(query);
        expect(body.records.find((r: { id: string }) => r.id === id)?.v).toEqual(v);
      }
    }
  }

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    const has = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'postgis'`.execute(db);
    postgis = has.rows[0]!.n > 0;
  });

  afterAll(async () => {
    for (const t of ['interval', 'geometry']) {
      await DDLManager.dropCollection(db, `${C}_${t}`, { force: true }).catch(() => {});
    }
  });

  it('an interval is text', async () => {
    await make(`${C}_interval`, 'interval');
    await roundTrip(`${C}_interval`, ['1 day', '02:00:00', '1 year 2 mons 3 days 04:05:06.7']);
  });

  it('a geometry is GeoJSON', async () => {
    if (!postgis) return;
    await make(`${C}_geometry`, 'geometry');
    await roundTrip(`${C}_geometry`, SHAPES);

    // The text form is taken too, and what is not a shape is refused.
    const base = `/api/data/${C}_geometry`;
    const text = await call(base, 'POST', { v: 'SRID=4326;POINT(26.1025 44.4268)' });
    expect(text.body.v).toEqual(POINT);
    expect((await call(base, 'POST', { v: { a: 1 } })).status).toBe(422);
    expect((await call(base, 'POST', { v: 'elsewhere' })).status).toBe(422);
    // GeoJSON has no curve: the text form, which a write takes back.
    const curve = await call(base, 'POST', { v: 'CIRCULARSTRING(0 0,1 1,2 0)' });
    expect(curve.status).toBe(201);
    expect(curve.body.v).toMatch(/^[0-9A-F]+$/);
  });
});
