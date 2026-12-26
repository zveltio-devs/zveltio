import { describe, expect, it, vi } from 'vitest';
import {
  cell,
  choices,
  fieldText,
  filterOps,
  fromInput,
  inputKind,
  isWritable,
  localized,
  toInput,
  vectorSize,
} from '@zveltio/ui/fields';

describe('workspace field mapping', () => {
  it('names the records an m2a field links to, those the reader may read (ADR 0090)', () => {
    const about = { name: 'about', type: 'm2a' };
    const words = { locale: 'en', yes: 'Yes', no: 'No' };
    const record = {
      about: [{ collection: 'invoices', id: '1' }],
      about_expanded: [{ collection: 'invoices', id: '1', record: { _label: 'INV-1' } }],
    };
    expect(fieldText(about, record, words)).toBe('INV-1');
    expect(fieldText(about, { ...record, about_expanded: [] }, words)).toBe('');
    expect(filterOps(about)).toEqual(['is_null', 'is_not_null']);
  });

  it('reads a computed field as what its formula gives (ADR 0089)', () => {
    const due = { name: 'due', type: 'computed', options: { result: 'date' } };
    expect(filterOps(due)).toEqual(filterOps({ type: 'date' }));
    expect(filterOps({ type: 'computed' })).toEqual(filterOps({ type: 'number' }));
    expect(isWritable(due)).toBe(false);
  });

  it('writes no relation, computed value or read-only column', () => {
    expect(isWritable({ type: 'text' })).toBe(true);
    expect(isWritable({ type: 'text', readonly: true })).toBe(false);
    for (const type of ['o2m', 'm2m', 'computed']) expect(isWritable({ type })).toBe(false);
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

  it('puts money, exact amounts and files into inputs that can hold them', () => {
    expect(toInput(inputKind('money'), '-1234.50')).toBe('-1234.50');
    expect(toInput(inputKind('decimal'), '12345678901234567890.12')).toBe(
      '12345678901234567890.12',
    );
    expect(JSON.parse(String(toInput(inputKind('file'), { id: 'f' })))).toEqual({ id: 'f' });
  });

  it('types and shows a list of words with commas, and reads it back as a list', () => {
    const kind = inputKind('tags');
    expect(toInput(kind, ['a', 'b c'])).toBe('a, b c');
    expect(fromInput(kind, 'a, , b c,', 'tags')).toEqual(['a', 'b c']);
    expect(fromInput(kind, ' ', 'tags')).toBeNull();
    const words = { locale: 'en', yes: 'Yes', no: 'No' };
    expect(fieldText({ name: 'tags', type: 'tags' }, { tags: ['a', 'b c'] }, words)).toBe('a, b c');
    expect(filterOps({ type: 'tags' })).toEqual(['is_null', 'is_not_null']);
  });

  it('types a vector as numbers with commas, takes a pasted list, and refuses what is none', () => {
    const kind = inputKind('vector');
    expect(toInput(kind, [0.1, -2, 3e-7])).toBe('0.1, -2, 3e-7');
    for (const typed of ['0.1, -2, 3e-7', '[0.1,-2,3e-7]', '0.1 -2\n3e-7'])
      expect(fromInput(kind, typed, 'v'), typed).toEqual([0.1, -2, 3e-7]);
    expect(fromInput(kind, ' ', 'v')).toBeNull();
    for (const typed of ['0.1, x', '[]', '{"a":1}', '1e999'])
      expect(() => fromInput(kind, typed, 'v'), typed).toThrow('v');
    expect([vectorSize({ options: { dimensions: 3 } }), vectorSize({ options: null })]).toEqual([
      3, 1536,
    ]);
    expect(filterOps({ type: 'vector' })).toEqual(['is_null', 'is_not_null']);
  });

  it('types a place as a map writes it, and refuses what is none', () => {
    const kind = inputKind('location');
    expect(toInput(kind, { lat: 44.4268, lng: 26.1025 })).toBe('44.4268, 26.1025');
    for (const typed of ['44.4268, 26.1025', ' 44.4268 26.1025 ', '44.4268;26.1025'])
      expect(fromInput(kind, typed, 'at')).toEqual({ lat: 44.4268, lng: 26.1025 });
    for (const typed of ['44.4', '91, 0', '0, 181', 'Bucharest', '44,4, 26,1'])
      expect(() => fromInput(kind, typed, 'at'), typed).toThrow('at');
    const words = { locale: 'en', yes: 'Yes', no: 'No' };
    const row = { at: { lat: 1, lng: -2.5 }, docs: [{ id: 'a', name: 'a.pdf' }, { id: 'b' }] };
    expect(fieldText({ name: 'at', type: 'location' }, row, words)).toBe('1, -2.5');
    expect(fieldText({ name: 'docs', type: 'file' }, row, words)).toBe('a.pdf, b');
  });

  it('shows objects as JSON and cuts long text', () => {
    expect(cell({ a: 1 })).toBe('{"a":1}');
    expect(cell(null)).toBe('');
    expect(cell('x'.repeat(100))).toHaveLength(80);
  });
});

describe('a collection in the reader language', () => {
  it('takes the translation, then the author label, then the name as words', () => {
    const c = localized(
      {
        name: 'work_orders',
        display_name: 'work_orders',
        fields: [
          { name: 'due_date', type: 'date', label: null },
          { name: 'qty', type: 'integer', label: 'Quantity' },
          { name: 'org_id', type: 'm2o', options: { related_collection: 'orgs' } },
          { name: 'site', type: 'text', translations: { de: { label: 'Standort' } } },
        ],
      },
      'de-AT',
    );
    expect(c.display_name).toBe('Work orders');
    expect(c.fields.map((f) => f.label)).toEqual(['Due date', 'Quantity', 'Org', 'Standort']);
  });

  it('writes a value as a reader reads it', () => {
    const words = { locale: 'ro', yes: 'Da', no: 'Nu' };
    const link = { name: 'org', type: 'm2o', options: { related_collection: 'organizations' } };
    const status = {
      name: 'status',
      type: 'enum',
      options: { values: ['draft', 'sent'] },
      translations: { ro: { values: { draft: 'Ciornă' } } },
    };
    const record = {
      org: 'o1',
      org_expanded: { id: 'o1', _label: 'Acme' },
      status: 'draft',
      paid: false,
      due: '2026-10-27',
    };
    expect(fieldText(link, record, words)).toBe('Acme');
    expect(fieldText(link, { org: 'o1', org_expanded: null }, words)).toBe('o1');
    // No `name` or `title`: called as the pickers call it, not by its id.
    const byText = { id: 'o1', numar: 'FAC-1', _label: '226f4015' };
    expect(fieldText(link, { org: 'o1', org_expanded: byText }, words)).toBe('FAC-1');
    expect(fieldText(status, record, words)).toBe('Ciornă');
    expect(fieldText({ name: 'paid', type: 'boolean' }, record, words)).toBe('Nu');
    expect(fieldText({ name: 'due', type: 'date' }, record, words)).toBe('27.10.2026');
    // The organization's format and zone, whatever the reader's.
    const at = { at: '2026-10-27T22:30:00.000Z', due: '2026-10-27' };
    const org = { ...words, timezone: 'Europe/Bucharest', dateFormat: 'eu' };
    expect(fieldText({ name: 'at', type: 'datetime' }, at, org)).toBe('28/10/2026, 00:30');
    expect(fieldText({ name: 'due', type: 'date' }, at, org)).toBe('27/10/2026');
    expect(choices(status, 'en')).toEqual([
      { value: 'draft', label: 'draft' },
      { value: 'sent', label: 'sent' },
    ]);
  });

  it('offers no typed value on a relation', () => {
    expect(filterOps({ type: 'm2o' })).toEqual(['is_null', 'is_not_null']);
    expect(filterOps({ type: 'enum' })).toEqual(['eq', 'neq', 'is_null', 'is_not_null']);
  });
});
