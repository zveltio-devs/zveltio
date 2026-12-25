import { describe, expect, it } from 'vitest';
import { shownValue } from './engine.js';

describe('shownValue', () => {
  it('reads the instants every record carries as instants, though no schema lists them', () => {
    const row = { created_at: '2026-12-25T02:37:45.133Z', note: '2026-12-25T02:37:45.133Z' };
    expect(shownValue(row, 'created_at', null, new Map()).type).toBe('datetime');
    expect(shownValue(row, 'note', null, new Map()).type).toBeUndefined();
  });

  it('draws a computed field as what its formula gives (ADR 0089)', () => {
    const types = new Map([['late', { type: 'computed', options: { result: 'boolean' } }]]);
    expect(shownValue({ late: true }, 'late', null, types).type).toBe('boolean');
  });
});
