import { expect, it } from 'vitest';
import { slugify } from './slug.js';

it('makes a collection name out of a title in any of our languages', () => {
  expect(slugify('Lucrări în curs')).toBe('lucrari_in_curs');
  expect(slugify(' Șantiere / Țevi ')).toBe('santiere_tevi');
  expect(slugify('Árvíztűrő')).toBe('arvizturo');
  expect(slugify('2026 Orders')).toBe('orders');
  expect(slugify('№')).toBe('');
});
