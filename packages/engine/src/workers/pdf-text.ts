/**
 * HTML reduced to the text the PDF draws, with headings marked as
 * `__H<level>__…__END__` lines. Its own module so it can be tested without a worker.
 */
export function htmlToText(html: string): string {
  return (
    html
      .replace(/<!--[\s\S]*?-->/g, '')
      // The head is about the page, not on it. Its closing tag may be left out.
      .replace(/<head(?:\s[^>]*)?>[\s\S]*?<\/head>/gi, '')
      .replace(/<title[^>]*>[\s\S]*?<\/title>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      // Only a table inside a cell comes here (`htmlToBlocks` takes the others): its
      // rows are lines and its cells stand apart, however the HTML is indented.
      .replace(/<\/t[dh]>\s*(?=<t[dh][\s>])/gi, '    ')
      .replace(/\s*(?:<\/?tr\b[^>]*>\s*)+/gi, '\n')
      .replace(/\s*<li[^>]*>\s*/gi, '\n• ')
      .replace(/\s*<\/([ou]l|table)>\s*/gi, '\n\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<\/div>/gi, '\n')
      // Before the closing heading tags could be read as anything else.
      .replace(
        /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
        (_: string, level: string, content: string) =>
          `\n__H${level}__${content
            .replace(/<[^>]+>/g, '')
            .replace(/\s+/g, ' ')
            .trim()}__END__\n`,
      )
      .replace(/<[^>]+>/g, '')
      .replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, decodeEntity)
      .replace(/\t/g, '    ')
      // What takes no room on paper: control and format characters (a soft hyphen, a
      // zero-width space, a byte order mark), a carriage return, an emoji's selector.
      .replace(/(?!\n)(?:\p{Cc}|\p{Cf}|\p{Variation_Selector})/gu, '')
      // Spaces of other widths, which the font may not have.
      .replace(/(?!\n)[\p{Zs}\p{Zl}\p{Zp}]/gu, ' ')
      // The indentation of the HTML is no line of its own.
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      // A letter and its accent written as two characters are one, as the font has it.
      .normalize('NFC')
      .trim()
  );
}

export interface Cell {
  /** As `htmlToText` answers it: lines, headings marked. */
  text: string;
  bold: boolean;
  align: 'left' | 'center' | 'right';
  /** The first of the columns it takes, and how many. */
  column: number;
  span: number;
}
export type Block =
  | { kind: 'text'; text: string }
  /** `header`: how many of the first rows are headings, drawn again on each page. */
  | { kind: 'table'; rows: Cell[][]; columns: number; header: number };

/** HTML as what the PDF draws, in order: text, and tables with their cells in columns. */
export function htmlToBlocks(html: string): Block[] {
  const source = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head(?:\s[^>]*)?>[\s\S]*?<\/head>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  const blocks: Block[] = [];
  const text = (part: string) => {
    const t = htmlToText(part);
    if (t) blocks.push({ kind: 'text', text: t });
  };

  // Depth 1 is the table being read; one inside a cell is that cell's text.
  let depth = 0;
  let from = 0;
  let rows: RawCell[][] = [];
  let open: { attributes: string; heading: boolean; from: number } | null = null;
  const closeCell = (end: number) => {
    if (!open) return;
    if (rows.length === 0) rows.push([]);
    rows[rows.length - 1]!.push({ ...open, html: source.slice(open.from, end) });
    open = null;
  };
  const closeTable = () => {
    const table = layOut(rows);
    if (table) blocks.push(table);
    rows = [];
  };

  const tag = /<(\/?)(table|caption|tr|td|th)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  for (const m of source.matchAll(tag)) {
    const closing = m[1] === '/';
    const name = m[2]!.toLowerCase();
    const end = m.index + m[0].length;
    if (name === 'table') {
      if (!closing) {
        depth++;
        if (depth === 1) text(source.slice(from, m.index));
      } else if (depth > 0) {
        depth--;
        if (depth === 0) {
          closeCell(m.index);
          closeTable();
          from = end;
        }
      }
    } else if (depth === 1) {
      if (name === 'caption') {
        if (closing) text(source.slice(from, m.index));
        from = end;
        continue;
      }
      closeCell(m.index);
      if (closing) continue;
      if (name === 'tr') rows.push([]);
      else open = { attributes: m[3]!, heading: name === 'th', from: end };
    }
  }
  if (depth > 0) {
    closeCell(source.length);
    closeTable();
  } else text(source.slice(from));
  return blocks;
}

interface RawCell {
  attributes: string;
  heading: boolean;
  html: string;
}

/** Each cell given its columns, past the ones a cell above still takes. */
function layOut(raw: RawCell[][]): Block | null {
  /** Per column, how many more rows a cell above it takes. */
  const taken: number[] = [];
  const rows = raw
    .filter((cells) => cells.length > 0)
    .map((cells) => {
      let column = 0;
      const row = cells.map((cell): Cell => {
        while (taken[column]) column++;
        const number = (name: string) => {
          const m = new RegExp(`\\b${name}\\s*=\\s*["']?(\\d{1,3})`, 'i').exec(cell.attributes);
          return Math.min(Math.max(Number(m?.[1] ?? 1), 1), 100);
        };
        const span = number('colspan');
        const down = number('rowspan');
        const first = column;
        // One more than the rows below: the row being read takes one off at its end.
        for (; column < first + span; column++) taken[column] = down;
        const align =
          /\btext-align\s*:\s*(right|center)/i.exec(cell.attributes) ??
          /\balign\s*=\s*["']?(right|center)/i.exec(cell.attributes);
        return {
          text: htmlToText(cell.html),
          bold: cell.heading || /^\s*<(b|strong)\b[^>]*>[\s\S]*<\/\1>\s*$/i.test(cell.html),
          align: (align?.[1]?.toLowerCase() as 'right' | 'center' | undefined) ?? 'left',
          column: first,
          span,
        };
      });
      for (let c = 0; c < taken.length; c++) taken[c] = Math.max((taken[c] ?? 0) - 1, 0);
      return { row, heading: cells.every((c) => c.heading) };
    });
  if (rows.length === 0) return null;
  const body = rows.findIndex((r) => !r.heading);
  return {
    kind: 'table',
    rows: rows.map((r) => r.row),
    columns: taken.length,
    header: body === -1 ? 0 : body,
  };
}

/** The named entities a template carries; any other name is left as written. */
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  euro: '€',
  pound: '£',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  sect: '§',
  middot: '·',
  bull: '•',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  times: '×',
};

/** One pass over the text, so `&amp;lt;` is the text `&lt;` and not a tag. */
function decodeEntity(whole: string, hex?: string, decimal?: string, name?: string): string {
  if (name) return ENTITIES[name] ?? whole;
  const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}
