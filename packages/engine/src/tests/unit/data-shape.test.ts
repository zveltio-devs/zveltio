/**
 * Response-shaping helpers (lib/data/shape.ts) — the CRUD serialization boundary.
 * Pure/deterministic paths: normalizeFields, serializeRecord, resolveExpand,
 * computeEtag, and applyExpand's no-op guards. (The DB fetch inside applyExpand
 * is exercised by the crud/relations integration tests.)
 */

import { beforeAll, describe, it, expect } from 'bun:test';
import {
  computeEtag,
  normalizeFields,
  serializeRecord,
  serializeSnapshot,
} from '../../lib/data/shape.js';
import { applyExpand, resolveExpand } from '../../lib/data/expand.js';
type Any = any;

const def = (fields: Any[]): Any => ({ fields });
/** No column hidden: these tests are about serialization, not masking. */
const ALL = { hidden: new Set<string>(), readOnly: new Set<string>() };

describe('normalizeFields', () => {
  it('returns [] for null/undefined/empty', () => {
    expect(normalizeFields(null)).toEqual([]);
    expect(normalizeFields(undefined)).toEqual([]);
    expect(normalizeFields({ fields: undefined } as Any)).toEqual([]);
  });

  it('parses a JSON-string fields column', () => {
    const parsed = normalizeFields({ fields: '[{"name":"a","type":"text"}]' } as Any);
    expect(parsed).toEqual([{ name: 'a', type: 'text' }]);
  });

  it('returns [] on malformed JSON', () => {
    expect(normalizeFields({ fields: '{not json' } as Any)).toEqual([]);
  });

  it('passes an already-parsed array through', () => {
    const arr = [{ name: 'x', type: 'number' }];
    expect(normalizeFields({ fields: arr } as Any)).toBe(arr);
  });

  it('returns [] when JSON parses to a non-array', () => {
    expect(normalizeFields({ fields: '{"name":"a"}' } as Any)).toEqual([]);
  });
});

describe('serializeRecord', () => {
  it('with no fields, strips internal columns and returns a copy', async () => {
    const rec = { id: '1', title: 'hi', search_vector: 'x', search_text: 'y' };
    const out = await serializeRecord(rec, def([]), ALL);
    expect(out).toEqual({ id: '1', title: 'hi' });
    expect(out).not.toBe(rec); // copy, not mutation
  });

  it('answers a number only when the number holds every digit', async () => {
    const as = async (type: string, v: string) =>
      (await serializeRecord({ n: v }, def([{ name: 'n', type }]), ALL)).n;
    expect(await as('integer', '9007199254740993')).toBe('9007199254740993');
    expect(await as('integer', '9007199254740991')).toBe(9007199254740991);
    expect(await as('integer', '1000000000000000000')).toBe(1000000000000000000);
    expect(await as('decimal', '12345678901234567.89')).toBe('12345678901234567.89');
    expect(await as('decimal', '1250.500000000000000000')).toBe(1250.5);
    expect(await as('decimal', '0.0000001')).toBe(0.0000001);
    expect(await as('number', '-0.10')).toBe(-0.1);
    expect(await as('number', '100.00')).toBe(100);
    expect(await as('number', '0')).toBe(0);
    expect(await as('number', 'NaN')).toBe('NaN');
  });

  it('coerces numeric string values back to numbers', async () => {
    const out = await serializeRecord(
      { id: '1', qty: '42', price: '3.5' },
      def([
        { name: 'qty', type: 'integer' },
        { name: 'price', type: 'decimal' },
      ]),
      ALL,
    );
    expect(out.qty).toBe(42);
    expect(out.price).toBe(3.5);
  });

  it('leaves a non-finite numeric string alone (no NaN coercion)', async () => {
    const out = await serializeRecord(
      { id: '1', qty: 'abc' },
      def([{ name: 'qty', type: 'number' }]),
      ALL,
    );
    expect(out.qty).toBe('abc');
  });

  it('skips null/undefined field values', async () => {
    const out = await serializeRecord(
      { id: '1', qty: null },
      def([{ name: 'qty', type: 'number' }]),
      ALL,
    );
    expect(out.qty).toBeNull();
  });

  it('drops the columns the caller may not read', async () => {
    const out = await serializeRecord(
      { id: '1', title: 't', salary: '9' },
      def([{ name: 'salary', type: 'number' }]),
      { hidden: new Set(['salary']), readOnly: new Set() },
    );
    expect(out).toEqual({ id: '1', title: 't' });
  });

  it('strips internal columns even when fields are defined', async () => {
    const out = await serializeRecord(
      { id: '1', title: 't', search_vector: 'x' },
      def([{ name: 'title', type: 'text' }]),
      ALL,
    );
    expect(out).not.toHaveProperty('search_vector');
  });
});

describe('resolveExpand', () => {
  // A name that is no field is looked for among the collections; there are none.
  const chain: Any = { selectAll: () => chain, orderBy: () => chain, execute: async () => [] };
  const db = { selectFrom: () => chain } as Any;
  const collection = def([
    { name: 'owner', type: 'm2o', options: { related_collection: 'users' } },
    { name: 'ref', type: 'reference', options: { related_collection: 'accounts' } },
    { name: 'plain', type: 'text' },
    { name: 'noRel', type: 'm2o' }, // relation type but no related_collection
  ]);

  it('returns [] without an expand param', async () => {
    expect(await resolveExpand(db, collection, undefined)).toEqual([]);
    expect(await resolveExpand(db, collection, '')).toEqual([]);
  });

  it('resolves only requested relation fields with a target collection', async () => {
    const out = await resolveExpand(db, collection, 'owner,ref,plain,noRel,missing');
    expect(out.map((e) => e.field).sort()).toEqual(['owner', 'ref']);
    const owner = out.find((e) => e.field === 'owner')!;
    expect(owner.targetCollection).toBe('users');
    expect(typeof owner.targetTable).toBe('string');
  });

  it('ignores whitespace and empty entries in the param', async () => {
    const out = await resolveExpand(db, collection, ' owner , , ');
    expect(out.map((e) => e.field)).toEqual(['owner']);
  });

  it('returns [] when the collection has no fields', async () => {
    expect(await resolveExpand(db, def([]), 'owner')).toEqual([]);
  });
});

describe('applyExpand guards', () => {
  it('is a no-op with an empty plan or empty records (never touches db)', async () => {
    const db = {} as Any; // would throw if used
    await expect(applyExpand(db, [{ id: '1' }] as Any, [])).resolves.toBeUndefined();
    await expect(
      applyExpand(db, [], [{ field: 'x', targetCollection: 'y', targetTable: 'zvd_y' }]),
    ).resolves.toBeUndefined();
  });
});

describe('computeEtag', () => {
  it('is a 64-char hex SHA-256', async () => {
    const tag = await computeEtag([{ id: '1' }] as Any);
    expect(tag).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for equal input', async () => {
    const a = await computeEtag([{ id: '1', v: 2 }] as Any);
    const b = await computeEtag([{ id: '1', v: 2 }] as Any);
    expect(a).toBe(b);
  });

  it('changes when the payload changes', async () => {
    const a = await computeEtag([{ id: '1' }] as Any);
    const b = await computeEtag([{ id: '2' }] as Any);
    expect(a).not.toBe(b);
  });
});

describe('serializeSnapshot', () => {
  it('drops a field the collection no longer has, keeps current fields and system columns', async () => {
    // A revision written while the collection still had a `secret` field.
    const snap = { id: 'r1', created_at: '2026-01-01', title: 'kept', secret: '$argon2id$...' };
    const out = await serializeSnapshot(snap, def([{ name: 'title', type: 'text' }]), ALL);
    expect(out).toEqual({ id: 'r1', created_at: '2026-01-01', title: 'kept' });
  });

  it('drops every non-system key once the last field is gone', async () => {
    // The collection's only field was dropped: a definition with no fields is
    // still a definition, not a missing one.
    const snap = { id: 'r1', secret: '$argon2id$...' };
    expect(await serializeSnapshot(snap, def([]), ALL)).toEqual({ id: 'r1' });
  });

  it('passes the copy through when there is no definition to judge by', async () => {
    const snap = { id: 'r1', title: 'x' };
    expect(await serializeSnapshot(snap, null, ALL)).toEqual(snap);
  });
});

describe('serializeRecord password', () => {
  beforeAll(async () => {
    const { registerCoreFieldTypes } = await import('../../field-types/index.js');
    const { fieldTypeRegistry } = await import('../../lib/data/field-type-registry.js');
    if (!fieldTypeRegistry.get('password')) registerCoreFieldTypes(fieldTypeRegistry);
  });

  it('omits a password field whether it is set or not', async () => {
    const d = def([{ name: 'pw', type: 'password' }]);
    expect('pw' in (await serializeRecord({ id: '1', pw: null }, d, ALL))).toBe(false);
    expect('pw' in (await serializeRecord({ id: '1', pw: '$argon2id$x' }, d, ALL))).toBe(false);
  });
});
