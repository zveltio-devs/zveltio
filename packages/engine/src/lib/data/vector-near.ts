/**
 * `near` on a `vector` field (ADR 0082): the list's rows ordered by cosine
 * distance to a query vector or to another record's, nearest first.
 *
 * Exact, with no index: every row the caller may read is compared, so a row
 * rule can never leave a page short the way it can over an approximate index.
 */

import { type RawBuilder, sql } from 'kysely';
import type { CollectionField } from './types.js';

export const DEFAULT_DIMENSIONS = 1536;
/** pgvector's limit for a `vector` column. */
export const MAX_DIMENSIONS = 16_000;

export const vectorDimensions = (field: { options?: unknown }): number =>
  Number(
    (field.options as { dimensions?: unknown } | null | undefined)?.dimensions ??
      DEFAULT_DIMENSIONS,
  );

/** Why `dimensions` is not a vector column's, or null. */
export function dimensionsRefusal(field: { type: string; options?: unknown }): string | null {
  const d = (field.options as { dimensions?: unknown } | null | undefined)?.dimensions;
  if (field.type !== 'vector' || d === undefined || d === null) return null;
  return Number.isInteger(d) && (d as number) >= 1 && (d as number) <= MAX_DIMENSIONS
    ? null
    : `dimensions of a vector field must be a whole number, 1 to ${MAX_DIMENSIONS}`;
}

/** The `vector` fields among `fields`, each with its dimensions. */
export const vectorCols = (fields: CollectionField[]): Map<string, number> =>
  new Map(fields.filter((f) => f.type === 'vector').map((f) => [f.name, vectorDimensions(f)]));

/** Why `v` is not a vector of `dims` numbers a float4 can hold, or null. */
export function vectorRefusal(v: unknown, dims: number): string | null {
  if (
    !Array.isArray(v) ||
    !v.every((n) => typeof n === 'number' && Number.isFinite(Math.fround(n)))
  )
    return `Must be a list of ${dims} numbers`;
  return v.length === dims ? null : `Must have ${dims} dimensions, not ${v.length}`;
}

export interface VectorNear {
  field: string;
  target: { record: string } | { vector: number[] };
  /** Rows further than this cosine distance (0 to 2) are left out. */
  max?: number;
  /** Ranked together with `search`: a row that either finds (ADR 0098). */
  blend?: true;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

/** Little-endian float32s in base64url: 1536 of them fit a URL, their JSON does not. */
function decodeVector(text: string): number[] | null {
  if (!BASE64URL_RE.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length === 0 || bytes.length % 4 !== 0) return null;
  return Array.from({ length: bytes.length / 4 }, (_, i) => bytes.readFloatLE(i * 4));
}

/**
 * A `near` value, checked: a record id, or `{ record | vector, max? }`. The
 * error, else the condition.
 */
export function parseVectorNear(field: string, dims: number, raw: unknown): VectorNear | string {
  const bad = (why: string) => `Malformed 'near' on '${field}': ${why}`;
  const given = typeof raw === 'string' ? { record: raw } : raw;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    return bad('a record id, or {"record" or "vector", "max", "blend"}');
  }
  const { record, vector, max, blend, ...rest } = given as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || (record === undefined) === (vector === undefined)) {
    return bad('exactly one of "record" and "vector", "max" and "blend"');
  }
  if (max !== undefined && (typeof max !== 'number' || !(max >= 0 && max <= 2))) {
    return bad('"max" is a cosine distance, 0 to 2');
  }
  if (blend !== undefined && typeof blend !== 'boolean') return bad('"blend" is true or false');
  const limit = { ...(max === undefined ? {} : { max }), ...(blend ? { blend } : {}) };
  if (record !== undefined) {
    if (typeof record !== 'string' || !UUID_RE.test(record)) return bad('"record" is a record id');
    return { field, target: { record }, ...limit };
  }
  const numbers = typeof vector === 'string' ? decodeVector(vector) : vector;
  const refusal = vectorRefusal(numbers, dims);
  if (refusal) return bad(`"vector" ${refusal.charAt(0).toLowerCase()}${refusal.slice(1)}`);
  // Cosine distance to a zero vector is undefined: every row would tie.
  if ((numbers as number[]).every((n) => Math.fround(n) === 0)) return bad('"vector" is all zeros');
  return { field, target: { vector: numbers as number[] }, ...limit };
}

/** The distance expression, for the select, the order and the `max` filter. */
export const distanceTo = (field: string, vector: number[]): RawBuilder<number> =>
  sql<number>`(${sql.ref(field)} <=> ${`[${vector.join(',')}]`}::vector)`;

/** The keys a row's distance and blended score are answered under: no field name starts with `_`. */
export const DISTANCE_KEY = '_distance';
export const SCORE_KEY = '_score';

/** How many rows words and meaning each put forward for a blended list. */
export const BLEND_DEPTH = 200;
/**
 * Reciprocal rank fusion's constant, the one of its paper: it keeps one first
 * place from outweighing two good ones.
 */
export const BLEND_K = 60;
