import { describe, expect, it } from 'vitest';
import {
  type LayoutRow,
  defaultWrites,
  freeName,
  layoutBody,
  layoutOf,
  layoutRow,
} from './frame.js';

const row = (id: string, name: string, is_default = false): LayoutRow =>
  layoutRow({ id, name, is_default }) as LayoutRow;

describe('layoutRow', () => {
  it('fills every key and keeps the default flag', () => {
    expect(layoutRow({ id: 'l1', name: 'Wide', width: 'wide', is_default: true })).toEqual({
      id: 'l1',
      name: 'Wide',
      is_default: true,
      show_header: true,
      width: 'wide',
      sidebar: 'none',
      sections_before: [],
      sections_after: [],
    });
  });

  it('is null for a row with no id, or for something that is no row', () => {
    expect(layoutRow({ name: 'x' })).toBeNull();
    expect(layoutRow(null)).toBeNull();
    expect(layoutRow([])).toBeNull();
  });
});

describe('layoutOf (as the public site picks it)', () => {
  const a = row('a', 'A');
  const b = row('b', 'B', true);
  const c = row('c', 'C', true);

  it('the layout the page names', () => {
    expect(layoutOf([a, b], 'a')).toBe(a);
  });

  it('else the site default, the first by name when two say so', () => {
    expect(layoutOf([a, c, b], null)).toBe(b);
    expect(layoutOf([a, b], 'not-of-this-site')).toBe(b);
  });

  it('else the built-in layout', () => {
    expect(layoutOf([a], null)).toBeNull();
    expect(layoutOf([], undefined)).toBeNull();
  });
});

describe('defaultWrites keeps one default per site', () => {
  const list = [row('a', 'A', true), row('b', 'B'), row('c', 'C', true)];

  it('sets the one, clears every other, and writes only what changes', () => {
    expect(defaultWrites(list, 'b')).toEqual([
      { id: 'a', is_default: false },
      { id: 'b', is_default: true },
      { id: 'c', is_default: false },
    ]);
    expect(defaultWrites(list, 'a')).toEqual([{ id: 'c', is_default: false }]);
  });

  it('null clears them all', () => {
    expect(defaultWrites(list, null)).toEqual([
      { id: 'a', is_default: false },
      { id: 'c', is_default: false },
    ]);
  });
});

describe('freeName', () => {
  it('takes the base, else the next free number (names are unique per site)', () => {
    expect(freeName([], 'Layout')).toBe('Layout');
    expect(freeName([row('a', 'Layout'), row('b', 'Layout 2')], 'Layout')).toBe('Layout 3');
  });
});

describe('layoutBody', () => {
  it('writes the fields the panel edits, not the sections (reusable sections are slice d)', () => {
    expect(Object.keys(layoutBody(row('a', 'A'))).sort()).toEqual([
      'is_default',
      'name',
      'show_header',
      'sidebar',
      'width',
    ]);
  });
});
