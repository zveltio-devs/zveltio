/**
 * A value of the wrong kind is refused by its field type. `Number()` made NaN of
 * a word and a `numeric` column stored it; `Boolean` read any word as false; a
 * number sent to a date or an address reached Postgres and answered 500.
 */
import { describe, expect, it } from 'bun:test';
import { registerCoreFieldTypes } from '../../field-types/index.js';
import { FieldTypeRegistry } from '../../lib/data/field-type-registry.js';

const r = new FieldTypeRegistry();
registerCoreFieldTypes(r);
const refusal = (type: string, v: unknown) => r.validate(type, v, { name: 'f', type } as never);

describe('a value of the wrong kind is refused', () => {
  it.each(['number', 'integer', 'float', 'smallint', 'real', 'decimal'])('%s', (type) => {
    for (const bad of ['abc', '2020-01-01', true, [], [1], {}, Number.NaN, Infinity, ' ']) {
      expect(refusal(type, bad)).not.toBeNull();
    }
    for (const ok of [5, '5', -1, '', null, undefined, 5n]) expect(refusal(type, ok)).toBeNull();
  });

  it('a whole number field refuses a fraction', () => {
    expect(refusal('smallint', 1300.75)).toBe('Must be an integer');
    expect(refusal('integer', '1.5')).toBe('Must be an integer');
  });

  it('boolean refuses what is neither true nor false', async () => {
    for (const bad of ['yes', 5, {}, []]) expect(refusal('boolean', bad)).not.toBeNull();
    expect(await r.deserialize('boolean', '1')).toBe(true);
    expect(await r.deserialize('boolean', '0')).toBe(false);
    expect(await r.deserialize('boolean', 'TRUE')).toBe(true);
  });

  it.each(['date', 'datetime', 'time', 'uuid', 'inet', 'interval', 'xml'])(
    '%s refuses a number and a boolean',
    (type) => {
      expect(refusal(type, 5)).toBe('Must be text');
      expect(refusal(type, true)).toBe('Must be text');
      expect(refusal(type, new Date())).toBeNull();
    },
  );

  it('text still takes a number', () => {
    expect(refusal('text', 5)).toBeNull();
  });

  it('money takes an amount, as a number or as text, and no currency', async () => {
    expect(refusal('money', 1300.75)).toBeNull();
    expect(refusal('money', '1300.75')).toBeNull();
    expect(refusal('money', '$1,300.75')).not.toBeNull();
    expect(refusal('money', true)).not.toBeNull();
    expect(await r.deserialize('money', '1300.75')).toBe(1300.75);
    expect(await r.deserialize('money', '')).toBeNull();
  });

  it('a json string is read back as it was written', () => {
    expect(r.serialize('json', 's')).toBe('s');
    expect(r.serialize('json', '5')).toBe('5');
  });

  it('file and image refuse text, tags refuse what is not a list of texts', async () => {
    expect(refusal('file', 'a.png')).toBe('Must be a file object');
    expect(refusal('image', { url: 'x' })).toBeNull();
    expect(refusal('tags', 5)).toBe('Must be a list of texts');
    expect(refusal('tags', [{ a: 1 }])).toBe('Must be a list of texts');
    expect(await r.deserialize('tags', '')).toEqual([]);
  });

  it('slug refuses an object and takes a number', async () => {
    expect(refusal('slug', { a: 1 })).toBe('Must be text');
    expect(await r.deserialize('slug', 5)).toBe('5');
  });
});
