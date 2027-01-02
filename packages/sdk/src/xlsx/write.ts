import { zip } from './zip.js';

/** Text as XML content or an attribute: the five signs, and none of the characters XML 1.0 has no place for. */
export const xmlText = (v: unknown) =>
  String(v ?? '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what is taken out
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/**
 * What one cell holds. A number, a yes/no, a date (`YYYY-MM-DD`) and a date
 * with a time (`YYYY-MM-DDTHH:mm:ss`, no zone: a workbook has none) are cells
 * of their kind. Text is text, never a formula.
 */
export type XlsxCell =
  string | number | boolean | { date: string } | { dateTime: string } | { time: string } | null;

/** A column: its title, its width in characters, and `amount` for two decimals. */
export type XlsxColumn = [title: string, width: number, format?: 'amount'];
export type XlsxSheet = { name: string; columns: XlsxColumn[]; rows: XlsxCell[][] };

/** The longest text one cell may hold; a program refuses a workbook with a longer one. */
export const XLSX_MAX_TEXT = 32_767;

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006';
const letter = (i: number): string =>
  (i > 25 ? letter(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));

/** Day 25,569 of a workbook is 1970-01-01. */
const EPOCH = 25_569;
const DAY = 86_400_000;
// Styles by place in styles.xml.
const S = { text: 0, title: 1, amount: 2, date: 3, dateTime: 4, time: 5 };

/** `_x0041_` in a cell means a character by its number: a text that says it means itself. */
const cellText = (v: string) => xmlText(v).replace(/_(?=x[0-9A-F]{4}_)/g, '_x005F_');

function sheetXml(s: XlsxSheet): string {
  const cell = (v: XlsxCell, ref: string, col: number, title: boolean): string => {
    if (v === null || v === '') return '';
    const number = (n: number, style: number) => `<c r="${ref}" s="${style}"><v>${n}</v></c>`;
    if (typeof v === 'number')
      return number(v, s.columns[col]?.[2] === 'amount' ? S.amount : S.text);
    if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`;
    if (typeof v === 'object') {
      if ('date' in v) return number(Date.parse(`${v.date}T00:00:00Z`) / DAY + EPOCH, S.date);
      if ('dateTime' in v) return number(Date.parse(`${v.dateTime}Z`) / DAY + EPOCH, S.dateTime);
      return number(Date.parse(`1970-01-01T${v.time}Z`) / DAY, S.time);
    }
    if (v.length > XLSX_MAX_TEXT)
      throw new RangeError(`${ref}: a cell holds at most ${XLSX_MAX_TEXT} characters.`);
    return `<c r="${ref}" s="${title ? S.title : S.text}" t="inlineStr"><is><t xml:space="preserve">${cellText(v)}</t></is></c>`;
  };
  const row = (cells: XlsxCell[], n: number, title = false) =>
    `<row r="${n}">${cells.map((c, i) => cell(c, `${letter(i)}${n}`, i, title)).join('')}</row>`;
  const titles = s.columns.map(([t]) => t);
  return `${HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${s.columns
    .map(([, w], i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join(
      '',
    )}</cols><sheetData>${row(titles, 1, true)}${s.rows.map((r, i) => row(r, i + 2)).join('')}</sheetData><autoFilter ref="A1:${letter(titles.length - 1)}${s.rows.length + 1}"/></worksheet>`;
}

/**
 * An Excel workbook dated `on` (`YYYY-MM-DD`): one table a sheet, its titles
 * bold in a first row that stays in place, with a filter on each column.
 */
export const writeXlsx = async (sheets: XlsxSheet[], on: string): Promise<Uint8Array> =>
  zip(
    [
      {
        name: '[Content_Types].xml',
        bytes: `${HEAD}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
      },
      {
        name: '_rels/.rels',
        bytes: `${HEAD}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      },
      {
        name: 'xl/workbook.xml',
        bytes: `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${xmlText(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        bytes: `${HEAD}<Relationships xmlns="${PKG}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
      },
      {
        name: 'xl/styles.xml',
        bytes: `${HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="3"><numFmt numFmtId="164" formatCode="dd\\.mm\\.yyyy"/><numFmt numFmtId="165" formatCode="dd\\.mm\\.yyyy\\ hh:mm:ss"/><numFmt numFmtId="166" formatCode="hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="6"><xf xfId="0"/><xf xfId="0" fontId="1" applyFont="1"/><xf xfId="0" numFmtId="4" applyNumberFormat="1"/><xf xfId="0" numFmtId="164" applyNumberFormat="1"/><xf xfId="0" numFmtId="165" applyNumberFormat="1"/><xf xfId="0" numFmtId="166" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
      },
      ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, bytes: sheetXml(s) })),
    ],
    on,
  );
