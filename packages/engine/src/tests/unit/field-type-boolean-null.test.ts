import { describe, expect, it } from 'bun:test';
import { FieldTypeRegistry } from '../../lib/data/field-type-registry.js';
import { registerCoreFieldTypes } from '../../field-types/index.js';

// ADR 0054 adopt data: a nullable boolean written as null was stored as false.
describe('boolean deserialize', () => {
  const r = new FieldTypeRegistry();
  registerCoreFieldTypes(r);

  it('keeps null as null', async () => {
    expect(await r.deserialize('boolean', null)).toBeNull();
    expect(await r.deserialize('boolean', '')).toBeNull();
  });
  it('maps true and false', async () => {
    expect(await r.deserialize('boolean', true)).toBe(true);
    expect(await r.deserialize('boolean', 'true')).toBe(true);
    expect(await r.deserialize('boolean', 1)).toBe(true);
    expect(await r.deserialize('boolean', false)).toBe(false);
    expect(await r.deserialize('boolean', 'false')).toBe(false);
  });
});
