import type { XlsxCell } from './write.js';
import { unzip, ZipError } from './zip.js';

const DAY = 86_400_000;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** XML text as the reader sees it: `&amp;`, `&#10;`, and Excel's own `_x000D_`. */
const plain = (s: string) =>
  s
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) => {
      if (name) return ENTITIES[name] ?? whole;
      const code = hex ? Number.parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/_x([0-9A-F]{4})_/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Places a sheet may take, blank ones too: a few bytes can name the last column of every row. */
const MAX_PLACES = 20_000_000;

type Attrs = (name: string) => string | undefined;

/**
 * Walks the tags of `xml` in order: `open` with a tag's name (without its
 * namespace prefix, which some programs write) and attributes, `text` with what
 * stands between two tags, `close`. A workbook has no doctype and no entity of
 * its own, so nothing here resolves one.
 */
function walk(
  xml: string,
  on: { open(tag: string, attrs: Attrs): void; text?(s: string): void; close?(tag: string): void },
): void {
  let at = 0;
  for (;;) {
    const lt = xml.indexOf('<', at);
    if (lt < 0) return;
    if (lt > at) on.text?.(plain(xml.slice(at, lt)));
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt);
      if (end < 0) return;
      on.text?.(xml.slice(lt + 9, end));
      at = end + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    const gt = xml.indexOf('>', lt);
    if (gt < 0) return;
    at = gt + 1;
    const closing = xml[lt + 1] === '/';
    const body = xml.slice(lt + (closing ? 2 : 1), xml[gt - 1] === '/' ? gt - 1 : gt);
    const space = body.search(/\s/);
    const full = space < 0 ? body : body.slice(0, space);
    const tag = full.slice(full.indexOf(':') + 1);
    if (closing) {
      on.close?.(tag);
      continue;
    }
    const rest = space < 0 ? '' : body.slice(space);
    on.open(tag, (name) => {
      const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(rest);
      return m ? plain(m[1] ?? m[2] ?? '') : undefined;
    });
    if (xml[gt - 1] === '/') on.close?.(tag);
  }
}

type Kind = 'number' | 'date' | 'dateTime' | 'time';

/** What a number format shows: the built-in ones by their id, the others by their code. */
function kindOf(id: number, code: string | undefined): Kind {
  if (code === undefined) {
    if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return 'date';
    if (id === 22) return 'dateTime';
    return (id >= 18 && id <= 21) || (id >= 45 && id <= 47) ? 'time' : 'number';
  }
  // Only the first section, without quoted text, escaped signs, colours and locales; `[h]` stays.
  const shown = (code.split(';')[0] as string)
    .replace(/"[^"]*"|\\.|_.|\*./g, '')
    .replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '')
    .replace(/general/gi, '');
  const time = /[hs]/i.test(shown);
  const date = /[yd]/i.test(shown) || (!time && /m/i.test(shown));
  return date ? (time ? 'dateTime' : 'date') : time ? 'time' : 'number';
}

/** The kind of each cell style, by its place in styles.xml. */
function stylesOf(xml: string): Kind[] {
  const codes = new Map<number, string>();
  const kinds: Kind[] = [];
  let inCells = false;
  walk(xml, {
    open(tag, attrs) {
      if (tag === 'numFmt') codes.set(Number(attrs('numFmtId')), attrs('formatCode') ?? '');
      else if (tag === 'cellXfs') inCells = true;
      else if (tag === 'xf' && inCells) {
        const id = Number(attrs('numFmtId') ?? 0);
        kinds.push(kindOf(id, codes.get(id)));
      }
    },
    close(tag) {
      if (tag === 'cellXfs') inCells = false;
    },
  });
  return kinds;
}

/** The shared texts, each the runs of its `si` joined, without the reading aids (`rPh`). */
function sharedOf(xml: string): string[] {
  const out: string[] = [];
  let text = '';
  let inText = false;
  let aid = false;
  walk(xml, {
    open(tag) {
      if (tag === 'si') text = '';
      else if (tag === 'rPh') aid = true;
      else if (tag === 't') inText = !aid;
    },
    text(s) {
      if (inText) text += s;
    },
    close(tag) {
      if (tag === 't') inText = false;
      else if (tag === 'rPh') aid = false;
      else if (tag === 'si') out.push(text);
    },
  });
  return out;
}

/** `BC12` is column 54. */
function columnOf(ref: string): number {
  let n = 0;
  for (const c of ref) {
    const code = c.charCodeAt(0) - 64;
    if (code < 1 || code > 26) break;
    n = n * 26 + code;
  }
  return n - 1;
}

function dated(serial: number, kind: Kind, from1904: boolean): XlsxCell {
  // To the second: a serial is a fraction of a day, and 09:30 comes back as 09:29:59.9999.
  const s = Math.round(serial * 86_400);
  if (kind === 'time') {
    if (s < 0) return serial;
    const two = (n: number) => String(Math.floor(n)).padStart(2, '0');
    const time = `${two(s / 3600)}:${two((s / 60) % 60)}:${two(s % 60)}`;
    // A day or more is a length of time (`[h]:mm`), not a time of the day.
    return s < 86_400 ? { time } : time;
  }
  // Excel counts a 29 February 1900 that never was: before it, a day is one more.
  const day = from1904 ? s / 86_400 + 1462 : s / 86_400 < 60 ? s / 86_400 + 1 : s / 86_400;
  const at = new Date(Math.round((day - 25_569) * DAY));
  if (Number.isNaN(at.getTime()) || at.getUTCFullYear() > 9999) return serial;
  const iso = at.toISOString();
  return kind === 'date' ? { date: iso.slice(0, 10) } : { dateTime: iso.slice(0, 19) };
}

/** The file a relationship of `xl/workbook.xml` names: relative to `xl/`, or from the root. */
const partOf = (target: string) =>
  target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;

/**
 * The first sheet a person sees in an `.xlsx`, row by row, each cell as its
 * kind. A row or a cell left out of the file is empty here, so a row's place is
 * its number in the workbook. A formula is its last computed value.
 *
 * Throws a `ZipError` for bytes that are not a workbook, are damaged, or unpack
 * to more than `maxBytes`.
 */
export async function readXlsx(
  bytes: Uint8Array,
  options: { maxBytes: number },
): Promise<XlsxCell[][]> {
  const zip = unzip(bytes, options.maxBytes);
  const part = async (name: string) => {
    const b = await zip.read(name);
    return b ? new TextDecoder().decode(b) : null;
  };
  const book = await part('xl/workbook.xml');
  if (!book) throw new ZipError('Not an Excel workbook.');

  let sheetId: string | undefined;
  let firstId: string | undefined;
  let from1904 = false;
  walk(book, {
    open(tag, attrs) {
      if (tag === 'workbookPr') from1904 = /^(1|true)$/.test(attrs('date1904') ?? '');
      if (tag !== 'sheet') return;
      const id = attrs('(?:\\w+:)id');
      firstId ??= id;
      if ((attrs('state') ?? 'visible') === 'visible') sheetId ??= id;
    },
  });
  const targets = new Map<string, string>();
  let shared = 'xl/sharedStrings.xml';
  let styles = 'xl/styles.xml';
  walk((await part('xl/_rels/workbook.xml.rels')) ?? '', {
    open(tag, attrs) {
      if (tag !== 'Relationship') return;
      const target = partOf(attrs('Target') ?? '');
      const type = attrs('Type') ?? '';
      targets.set(attrs('Id') ?? '', target);
      if (type.endsWith('/sharedStrings')) shared = target;
      else if (type.endsWith('/styles')) styles = target;
    },
  });
  const sheet = await part(targets.get(sheetId ?? firstId ?? '') ?? 'xl/worksheets/sheet1.xml');
  if (sheet === null) throw new ZipError('The workbook has no sheet of cells.');
  const texts = sharedOf((await part(shared)) ?? '');
  const kinds = stylesOf((await part(styles)) ?? '');

  const rows: XlsxCell[][] = [];
  let row: XlsxCell[] = [];
  let column = -1;
  let places = 0;
  let type = 'n';
  let kind: Kind = 'number';
  let value = '';
  let reading = false;
  let aid = false;
  const cell = (): XlsxCell => {
    if (type === 's') return texts[Number(value)] ?? null;
    if (type === 'b') return value === '1' || value === 'true';
    if (type === 'd') return value.length > 10 ? { dateTime: value.slice(0, 19) } : { date: value };
    if (type !== 'n') return value;
    if (value.trim() === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return value;
    // Fifteen digits are what Excel keeps and shows; the rest is the binary's own noise.
    return kind === 'number' ? Number(n.toPrecision(15)) : dated(n, kind, from1904);
  };
  walk(sheet, {
    open(tag, attrs) {
      if (tag === 'row') {
        const n = Number(attrs('r') ?? rows.length + 1);
        // The last row a workbook can have; a larger number is not a place to fill up to.
        if (!(n > rows.length && n <= 1_048_576)) throw new ZipError('The sheet is damaged.');
        while (rows.length < n - 1) rows.push([]);
        row = [];
        column = -1;
      } else if (tag === 'c') {
        const ref = attrs('r');
        column = ref ? columnOf(ref) : column + 1;
        if (column < 0 || column > 16_383) throw new ZipError('The sheet is damaged.');
        type = attrs('t') ?? 'n';
        kind = kinds[Number(attrs('s') ?? 0)] ?? 'number';
        value = '';
      } else if (tag === 'rPh') aid = true;
      else if (tag === 'v' || tag === 't') reading = !aid;
    },
    text(s) {
      if (reading) value += s;
    },
    close(tag) {
      if (tag === 'v' || tag === 't') reading = false;
      else if (tag === 'rPh') aid = false;
      else if (tag === 'c') {
        while (row.length < column) row.push(null);
        row[column] = cell();
      } else if (tag === 'row') {
        places += row.length;
        if (places > MAX_PLACES) throw new ZipError('The sheet is too large.');
        rows.push(row);
      }
    },
  });
  return rows;
}
