import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import {
  fromXlsxDateTime,
  readXlsx,
  toXlsxDateTime,
  unzip,
  writeXlsx,
  type XlsxCell,
  ZipError,
  zip,
} from '../xlsx/index.js';

const MAX = { maxBytes: 10_000_000 };
const text = (b: Uint8Array | null) => new TextDecoder().decode(b as Uint8Array);

/** A workbook with only what `readXlsx` needs, its sheet given as written by some program. */
const book = (sheet: string, more: Record<string, string> = {}) =>
  zip(
    Object.entries({
      'xl/workbook.xml': '<workbook><sheets><sheet name="A" sheetId="1"/></sheets></workbook>',
      'xl/worksheets/sheet1.xml': sheet,
      ...more,
    }).map(([name, bytes]) => ({ name, bytes })),
    '2026-12-28',
  );

describe('writeXlsx and readXlsx', () => {
  it('every kind of cell comes back as it was written', async () => {
    const row: XlsxCell[] = [
      ' Ștefan & "fiii" <1>\n=2+2 _x0041_ ',
      -12.5,
      true,
      false,
      { date: '2024-02-29' },
      { dateTime: '2026-12-28T23:59:59' },
      { time: '09:30:00' },
      null,
      0,
    ];
    const bytes = await writeXlsx(
      [{ name: 'Foaie', columns: row.map((_, i) => [`c${i}`, 12]), rows: [row, [null, 1]] }],
      '2026-12-28',
    );
    const rows = await readXlsx(bytes, MAX);
    expect(rows[0]).toEqual(row.map((_, i) => `c${i}`));
    expect(rows.slice(1)).toEqual([row, [null, 1]]);
  });

  it('a column past Z and an amount column', async () => {
    const wide = Array.from({ length: 60 }, (_, i) => i);
    const bytes = await writeXlsx(
      [{ name: 'S', columns: wide.map((i) => [`k${i}`, 9, 'amount']), rows: [wide] }],
      '2026-12-28',
    );
    expect(await readXlsx(bytes, MAX)).toEqual([wide.map((i) => `k${i}`), wide]);
    expect(text(await unzip(bytes, 1e6).read('xl/worksheets/sheet1.xml'))).toContain(
      '<c r="BH2" s="2"><v>59</v></c>',
    );
  });

  it('refuses a text longer than a cell can hold', async () => {
    const sheet = {
      name: 'S',
      columns: [['a', 9]] as [string, number][],
      rows: [['x'.repeat(32_768)]],
    };
    expect(writeXlsx([sheet], '2026-12-28')).rejects.toThrow('A2: a cell holds at most');
  });
});

describe('readXlsx on workbooks of other programs', () => {
  it('reads the first visible sheet: shared texts, dates, times, a blank row, a formula', async () => {
    const file = await Bun.file(
      join(import.meta.dir, '../../src/tests/fixtures/clients.xlsx'),
    ).bytes();
    expect(await readXlsx(file, MAX)).toEqual([
      ['nume', 'sold', 'de la', 'la ora', 'activ', 'când', 'ore'],
      [
        'Țuică & Co <SRL>',
        1234.5,
        { date: '2026-02-28' },
        { time: '09:30:00' },
        true,
        { dateTime: '2026-12-28T14:05:09' },
        '30:15:00',
      ],
      [],
      [null, 0.3, null],
      [],
      ['unu doi', 2],
    ]);
  });

  it('reads tags with a prefix, cells with no place, phonetic runs, CDATA, and the 1904 calendar', async () => {
    const bytes = await book(
      `<x:worksheet><x:sheetData><x:row><x:c t="s"><x:v>0</x:v></x:c><x:c s="1"><x:v>0</x:v></x:c>
       <x:c t="str"><x:f>A1</x:f><x:v><![CDATA[a<b]]></x:v></x:c><x:c t="e"><x:v>#N/A</x:v></x:c></x:row></x:sheetData></x:worksheet>`,
      {
        'xl/workbook.xml':
          '<x:workbook><x:workbookPr date1904="1"/><x:sheets><x:sheet name="A" r:id="r9"/></x:sheets></x:workbook>',
        'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="r9" Type="x/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
        'xl/sharedStrings.xml':
          '<sst><si><t>東</t><rPh sb="0" eb="1"><t>ヒガシ</t></rPh></si></sst>',
        'xl/styles.xml':
          '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      },
    );
    expect(await readXlsx(bytes, MAX)).toEqual([['東', { date: '1904-01-01' }, 'a<b', '#N/A']]);
  });

  it('counts days as Excel does, over its 29 February 1900 that never was', async () => {
    const days = [1, 59, 61, 2_958_465].map((n) => `<c s="0"><v>${n}</v></c>`).join('');
    const bytes = await book(`<sheetData><row>${days}</row></sheetData>`, {
      'xl/styles.xml': '<cellXfs><xf numFmtId="14"/></cellXfs>',
    });
    expect(await readXlsx(bytes, MAX)).toEqual([
      ['1900-01-01', '1900-02-28', '1900-03-01', '9999-12-31'].map((date) => ({ date })),
    ]);
  });

  it('refuses what is not a workbook, is cut short, or unpacks to more than allowed', async () => {
    const good = await book(`<worksheet><sheetData/></worksheet>${' '.repeat(50_000)}`);
    expect(good.length).toBeLessThan(1000);
    const refused = (bytes: Uint8Array, maxBytes = 1e6) =>
      expect(readXlsx(bytes, { maxBytes })).rejects.toBeInstanceOf(ZipError);
    await refused(new TextEncoder().encode('a,b\n1,2\n'));
    await refused(new Uint8Array(0));
    await refused(good.slice(0, good.length - 30));
    await refused(await zip([{ name: 'a.txt', bytes: 'x' }], '2026-12-28'));
    await refused(good, 40_000);
    await refused(await book('<sheetData><row r="99999999"/></sheetData>'));
    await refused(await book('<sheetData><row r="1"><c r="ZZZZ1"><v>1</v></c></row></sheetData>'));
  });
});

describe('a workbook has no time zone', () => {
  const RO = 'Europe/Bucharest';
  it('an instant is the clock of the zone, and back', () => {
    for (const [instant, zone, wall, back] of [
      ['2026-12-28T07:30:00.000Z', RO, '2026-12-28T09:30:00', '2026-12-28T09:30:00+02:00'],
      ['2026-07-01T21:00:00Z', RO, '2026-07-02T00:00:00', '2026-07-02T00:00:00+03:00'],
      [
        '2026-01-01T02:15:00Z',
        'America/St_Johns',
        '2025-12-31T22:45:00',
        '2025-12-31T22:45:00-03:30',
      ],
      ['2026-01-01T00:00:00Z', 'UTC', '2026-01-01T00:00:00', '2026-01-01T00:00:00+00:00'],
    ] as const) {
      expect(toXlsxDateTime(instant, zone)).toEqual({ dateTime: wall });
      expect(fromXlsxDateTime(wall, zone)).toBe(back);
      expect(Date.parse(back)).toBe(Date.parse(instant));
    }
  });

  it('the hour that comes twice is the first, the one that is skipped moves forward', () => {
    expect(fromXlsxDateTime('2026-10-25T03:30:00', RO)).toBe('2026-10-25T03:30:00+03:00');
    expect(fromXlsxDateTime('2026-10-25T04:30:00', RO)).toBe('2026-10-25T04:30:00+02:00');
    expect(fromXlsxDateTime('2026-03-29T03:30:00', RO)).toBe('2026-03-29T04:30:00+03:00');
  });
});
