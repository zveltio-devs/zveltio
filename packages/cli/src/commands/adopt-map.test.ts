import { describe, expect, it } from 'bun:test';
import { mapPgType, mapSqliteType } from './adopt-map.js';

const pg = (udt: string, formatType = udt, extra: object = {}) =>
  mapPgType({ udt, formatType, typtype: 'b', ...extra });

describe('mapPgType', () => {
  it.each([
    ['int2', 'smallint'],
    ['int4', 'integer'],
    ['int8', 'integer'],
    ['numeric', 'decimal'],
    ['float4', 'real'],
    ['float8', 'float'],
    ['bool', 'boolean'],
    ['uuid', 'uuid'],
    ['timestamp', 'datetime'],
    ['timestamptz', 'datetime'],
    ['jsonb', 'json'],
    ['text', 'text'],
    ['bytea', 'bytea'],
    ['inet', 'inet'],
    ['tstzrange', 'tstzrange'],
    ['_text', 'tags'],
  ])('%s -> %s without changing type', (udt, type) => {
    const m = pg(udt);
    expect(m.type).toBe(type);
    expect(m.changes).toBe(false);
  });

  it('money and non-text arrays change type', () => {
    expect(pg('money')).toMatchObject({ type: 'decimal', changes: true });
    expect(pg('_int4', 'integer[]')).toMatchObject({ type: 'json', changes: true });
  });

  it('maps varchar/char to what the engine stores', () => {
    expect(pg('varchar', 'character varying(40)')).toMatchObject({
      type: 'varchar',
      changes: false,
      note: 'length 40 not enforced',
    });
    expect(pg('bpchar', 'character(1)')).toMatchObject({ type: 'char', changes: false });
    expect(pg('bpchar', 'character(3)')).toMatchObject({ type: 'varchar', changes: true });
  });

  it('enum carries its values; domain maps its base and reports the lost CHECK', () => {
    expect(
      mapPgType({ udt: 'mood', formatType: 'mood', typtype: 'e', enumValues: ['a', 'b'] }),
    ).toMatchObject({
      type: 'enum',
      options: { values: ['a', 'b'] },
    });
    const d = mapPgType({
      udt: 'pos',
      formatType: 'pos',
      typtype: 'd',
      baseUdt: 'int4',
      baseFormatType: 'integer',
    });
    expect(d.type).toBe('integer');
    expect(d.note).toContain('CHECK is lost');
  });

  it('point converts to location; composite, multirange, unknown have no counterpart', () => {
    // no coordinate system: converts only when the person accepts the x=lng, y=lat reading
    expect(pg('point')).toMatchObject({ type: 'location', changes: true });
    expect(pg('point').note).toContain('x read as longitude');
    expect(mapPgType({ udt: 'pair', formatType: 'pair', typtype: 'c' }).type).toBeNull();
    expect(mapPgType({ udt: 'int4multirange', formatType: 'x', typtype: 'm' }).type).toBeNull();
    expect(pg('oid').type).toBeNull();
    expect(pg('citext').type).toBeNull();
  });
});

describe('mapSqliteType', () => {
  it.each([
    ['INTEGER', 'integer'],
    ['BIGINT', 'integer'],
    ['VARCHAR(20)', 'text'],
    ['CLOB', 'text'],
    ['BLOB', 'bytea'],
    ['DOUBLE PRECISION', 'float'],
    ['REAL', 'float'],
    ['DECIMAL(10,2)', 'decimal'],
    ['BOOLEAN', 'boolean'],
    ['DATETIME', 'datetime'],
    ['DATE', 'date'],
    ['NUMERIC', 'decimal'],
    ['', null],
  ])('%s -> %s', (declared, type) => {
    expect(mapSqliteType(declared).type).toBe(type);
  });
});
