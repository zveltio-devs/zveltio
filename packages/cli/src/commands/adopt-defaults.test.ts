import { describe, expect, it } from 'bun:test';
import { checkedValues, fieldDefault, readDefault } from './adopt-defaults.js';
import { mysqlDefault } from './adopt.js';

describe('adopt: a default as the catalog writes it', () => {
  it.each([
    ["'active'::text", { value: 'active' }],
    ["'it''s'::character varying(20)", { value: "it's" }],
    ["'-1'::integer", { value: '-1' }],
    ["'{}'::jsonb", { value: '{}' }],
    ['((0))', { value: '0' }],
    ["(N'nou')", { value: 'nou' }],
    ['(-1)', { value: '-1' }],
    ["b'1'", { value: '1' }],
    ['TRUE', { value: 'TRUE' }],
    ['NULL::character varying', null],
    ['', null],
    [null, null],
    ["(('a')+('b'))", { expr: "('a')+('b')" }],
    ["nextval('s'::regclass)", { expr: "nextval('s'::regclass)" }],
  ])('%s', (raw, want) => expect(readDefault(raw)).toEqual(want));

  it('MySQL writes a constant bare, MariaDB as SQL', () => {
    const my = (dflt: string | null, extra = '', data_type = 'varchar') =>
      mysqlDefault({ dflt, extra, data_type }, false);
    expect(my('active')).toEqual({ value: 'active' });
    expect(my('uuid()', 'DEFAULT_GENERATED')).toEqual({ expr: 'uuid()' });
    expect(my('CURRENT_TIMESTAMP', '', 'datetime')).toEqual({ expr: 'CURRENT_TIMESTAMP' });
    expect(my("b'1'", '', 'bit')).toEqual({ value: '1' });
    expect(my(null)).toBeNull();
    const maria = { dflt: "'active'", extra: '', data_type: 'varchar' };
    expect(mysqlDefault(maria, true)).toEqual({ value: 'active' });
  });
});

describe('adopt: the field default it becomes', () => {
  it.each([
    [{ value: 'active' }, 'text', 'active'],
    [{ value: '7' }, 'text', '7'],
    [{ value: '7' }, 'integer', 7],
    [{ value: '7.5' }, 'integer', undefined],
    [{ value: '0.10' }, 'decimal', '0.10'],
    [{ value: '1' }, 'boolean', true],
    [{ value: 'maybe' }, 'boolean', undefined],
    [{ expr: 'getdate()' }, 'datetime', 'now()'],
    [{ expr: 'CURRENT_TIMESTAMP(3)' }, 'datetime', 'now()'],
    [{ expr: 'CURRENT_DATE' }, 'date', 'current_date'],
    [{ expr: 'now()' }, 'text', undefined],
    [{ value: '{}' }, 'json', undefined],
    // The engine reads these as SQL, not as the word.
    [{ value: 'true' }, 'text', undefined],
  ])('%j on %s', (d, type, want) => expect(fieldDefault(d, type)).toBe(want as never));

  it('a choice takes only one of its values', () => {
    expect(fieldDefault({ value: 'a' }, 'enum', { values: ['a'] })).toBe('a');
    expect(fieldDefault({ value: 'c' }, 'enum', { values: ['a'] })).toBeUndefined();
  });
});

describe('adopt: CHECK (col IN (…))', () => {
  it('reads what PostgreSQL makes of it', () => {
    expect(checkedValues("CHECK ((status = ANY (ARRAY['a'::text, 'it''s, b'::text])))")).toEqual({
      column: 'status',
      values: ['a', "it's, b"],
    });
    expect(
      checkedValues(
        "CHECK (((kind)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[])))",
      ),
    ).toEqual({ column: 'kind', values: ['a', 'b'] });
  });

  it('leaves every other rule alone', () => {
    for (const def of [
      'CHECK ((n > 0))',
      "CHECK (((status = ANY (ARRAY['a'::text, 'b'::text])) OR (n > 0)))",
      "CHECK ((status = ANY (ARRAY['a'::text, lower('B'::text)])))",
      'CHECK ((n = ANY (ARRAY[1, 2])))',
    ])
      expect(checkedValues(def)).toBeNull();
  });
});
