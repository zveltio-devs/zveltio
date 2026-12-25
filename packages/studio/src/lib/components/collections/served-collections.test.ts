import { describe, expect, it } from 'vitest';
import { servedCollections } from './field-helpers.js';

describe('servedCollections', () => {
  it('leaves out the sign-in tables, which the data API does not serve', () => {
    const list = [{ name: 'contacts' }, { name: 'session', is_system: true }];
    expect(servedCollections(list)).toEqual([{ name: 'contacts' }]);
    expect(servedCollections(undefined)).toEqual([]);
  });
});
