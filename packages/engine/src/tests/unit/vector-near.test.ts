/** `near` on a `vector` field (ADR 0082): what a request may say, both forms. */

import { describe, expect, it } from 'bun:test';
import { encodeVector } from '@zveltio/sdk';
import { parseFilters } from '../../lib/data/query-parse.js';
import { dimensionsRefusal, vectorRefusal } from '../../lib/data/vector-near.js';

const ID = '3f0b8f0e-6c39-4f5e-9a39-2a2f7a2d6a11';
const cols = new Set(['embedding', 'other', 'title']);
const dims = new Map([
  ['embedding', 3],
  ['other', 3],
]);
const parse = (q: Record<string, string>, json?: unknown) =>
  parseFilters(q, json ? JSON.stringify(json) : undefined, cols, new Set(), new Set(), dims);
const near = (value: unknown) => parse({}, { embedding: { near: value } });

describe('near on a vector field', () => {
  it('takes a record id, a list of numbers or base64 float32s', () => {
    const byRecord = { ok: true as const, filters: {}, links: {} };
    expect(parse({ 'embedding[near]': ID })).toEqual({
      ...byRecord,
      near: { field: 'embedding', target: { record: ID } },
    });
    expect(near({ record: ID, max: 0.5 })).toEqual({
      ...byRecord,
      near: { field: 'embedding', target: { record: ID }, max: 0.5 },
    });
    const numbers = { field: 'embedding', target: { vector: [1, -0.5, 0.25] } };
    expect(near({ vector: [1, -0.5, 0.25] })).toEqual({ ...byRecord, near: numbers });
    expect(near({ vector: encodeVector([1, -0.5, 0.25]) })).toEqual({ ...byRecord, near: numbers });
  });

  it('refuses anything else', () => {
    for (const bad of [
      'not-an-id',
      7,
      null,
      {},
      { record: ID, vector: [1, 0, 0] },
      { record: ID, limit: 3 },
      { vector: [1, 0] },
      { vector: [1, 0, '0'] },
      { vector: [0, 0, 0] },
      { vector: [1, 0, 1e300] },
      { vector: 'AAAA' },
      { vector: '***' },
      { record: ID, max: -1 },
      { record: ID, max: 2.1 },
    ]) {
      expect(near(bad)).toMatchObject({ ok: false });
    }
    // Decoded NaN: a base64 vector is checked as a list is.
    expect(near({ vector: encodeVector([1, 0, Number.NaN]) })).toMatchObject({ ok: false });
    expect(
      parse({}, { embedding: { near: { record: ID } }, other: { near: { record: ID } } }),
    ).toMatchObject({ ok: false });
    expect(parse({ 'title[near]': ID })).toMatchObject({ ok: false });
  });

  it('leaves the null checks and refuses the other operators', () => {
    expect(parse({ 'embedding[null]': 'true' })).toMatchObject({
      ok: true,
      filters: { embedding: { op: 'null' } },
    });
    for (const op of ['eq', 'gt', 'in', 'within']) {
      expect(parse({ [`embedding[${op}]`]: '1' })).toMatchObject({ ok: false });
      expect(parse({}, { embedding: { [op]: 1 } })).toMatchObject({ ok: false });
    }
  });

  it('fits a 1536-number vector in a URL', () => {
    expect(encodeVector(Array(1536).fill(0.123456789))).toHaveLength(8192);
  });

  it('checks a value and a field against the dimensions', () => {
    expect(vectorRefusal([1, 2, 3], 3)).toBeNull();
    expect(vectorRefusal([1, 2], 3)).toContain('3 dimensions, not 2');
    expect(vectorRefusal([1, 2, null], 3)).toContain('3 numbers');
    expect(dimensionsRefusal({ type: 'vector' })).toBeNull();
    expect(dimensionsRefusal({ type: 'text', options: { dimensions: 0 } })).toBeNull();
    for (const dimensions of [0, 1.5, 16_001, '3']) {
      expect(dimensionsRefusal({ type: 'vector', options: { dimensions } })).not.toBeNull();
    }
  });
});
