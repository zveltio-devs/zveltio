import { describe, expect, it, vi } from 'vitest';
import { cell, fromInput, inputKind, isWritable, toInput } from '@zveltio/ui/fields';

describe('workspace field mapping', () => {
  it('writes no relation, computed value or read-only column', () => {
    expect(isWritable({ type: 'text' })).toBe(true);
    expect(isWritable({ type: 'text', readonly: true })).toBe(false);
    for (const type of ['o2m', 'm2m', 'm2a', 'computed']) expect(isWritable({ type })).toBe(false);
  });

  it('sends an emptied input as null, not an empty string', () => {
    expect(fromInput(inputKind('integer'), '', 'qty')).toBeNull();
    expect(fromInput(inputKind('text'), '  ', 'title')).toBeNull();
    expect(fromInput(inputKind('date'), '', 'due')).toBeNull();
  });

  it('types numbers and JSON, and names the field it cannot read', () => {
    expect(fromInput('number', '4.5', 'qty')).toBe(4.5);
    expect(() => fromInput('number', 'four', 'qty')).toThrow('qty');
    expect(fromInput('json', '{"a":1}', 'meta')).toEqual({ a: 1 });
    expect(() => fromInput('json', '{a', 'meta')).toThrow('meta');
    expect(fromInput('checkbox', false, 'done')).toBe(false);
  });

  it('round-trips a timestamp through the local datetime input', () => {
    const stored = '2026-10-27T18:30:42.000Z';
    expect(fromInput('datetime-local', toInput('datetime-local', stored), 't')).toBe(stored);
  });

  it('fills the datetime input with the local wall clock, not UTC', () => {
    // CI runs in UTC, where the round trip above holds without any offset.
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-120);
    try {
      expect(toInput('datetime-local', '2026-10-27T18:30:42.000Z')).toBe('2026-10-27T20:30:42');
    } finally {
      offset.mockRestore();
    }
  });

  it('puts money, vectors and files into inputs that can hold them', () => {
    expect(toInput(inputKind('money'), '-$1,234.50')).toBe('-1234.50');
    expect(toInput(inputKind('decimal'), '12345678901234567890.12')).toBe(
      '12345678901234567890.12',
    );
    expect(JSON.parse(String(toInput(inputKind('vector'), [1, 2])))).toEqual([1, 2]);
    expect(JSON.parse(String(toInput(inputKind('file'), { id: 'f' })))).toEqual({ id: 'f' });
  });

  it('shows objects as JSON and cuts long text', () => {
    expect(cell({ a: 1 })).toBe('{"a":1}');
    expect(cell(null)).toBe('');
    expect(cell('x'.repeat(100))).toHaveLength(80);
  });
});
