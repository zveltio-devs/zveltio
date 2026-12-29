/**
 * HTML's text laid out as a PDF.
 *
 * The fonts are DejaVu Sans, embedded: a PDF's built-in ones have no `ă`, `ș` or `ț`,
 * nor anything else outside Western Europe, and a document with one such letter failed.
 */

import fontkit from '@pdf-lib/fontkit';
import boldFile from 'dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf' with { type: 'file' };
import regularFile from 'dejavu-fonts-ttf/ttf/DejaVuSans.ttf' with { type: 'file' };
import { PDFDocument, type PDFFont } from 'pdf-lib';
import { type Block, type Cell, htmlToBlocks } from './pdf-text.js';

/** In points, portrait. */
const PAGE_SIZES: Record<string, [number, number]> = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  Letter: [612, 792],
  Legal: [612, 1008],
};

/** A till printer's roll, 80 mm wide: one page as long as its text, up to a PDF's longest. */
const ROLL: [number, number] = [226.77, 14_400];

const readFont = (path: string) => Bun.file(path).bytes();
let fontFiles: Promise<[Uint8Array, Uint8Array]> | null = null;

export async function renderPdf(
  html: string,
  options: Record<string, unknown> = {},
): Promise<{ buffer: ArrayBuffer }> {
  const blocks = htmlToBlocks(html);

  const roll = options.pageSize === '80mm';
  const [short, long] = roll ? ROLL : (PAGE_SIZES[options.pageSize as string] ?? PAGE_SIZES.A4!);
  const [width, height] =
    options.orientation === 'landscape' && !roll ? [long, short] : [short, long];
  const margin = typeof options.margin === 'number' ? options.margin : roll ? 12 : 60;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  fontFiles ??= Promise.all([readFont(regularFile), readFont(boldFile)]);
  const [regularBytes, boldBytes] = await fontFiles;
  const regular = await doc.embedFont(regularBytes, { subset: true });
  const bold = await doc.embedFont(boldBytes, { subset: true });

  refuseUndrawable(
    blocks
      .map((b) =>
        b.kind === 'text'
          ? b.text
          : b.rows
              .flat()
              .map((c) => c.text)
              .join('\n'),
      )
      .join('\n'),
    regular,
  );

  let page = doc.addPage([width, height]);
  // The first line hangs from here by its foot; a thin margin has no room for it.
  const top = height - margin - (roll ? 8 : 0);
  const bottom = margin + 20;
  let y = top;
  const nextPage = () => {
    page = doc.addPage([width, height]);
    y = top;
  };
  const draw = (line: string, font: PDFFont, size: number, step: number) => {
    for (const part of wrapText(line, width - margin * 2, size, font)) {
      if (y < bottom) nextPage();
      page.drawText(part, { x: margin, y, size, font });
      y -= step;
    }
  };

  const drawTable = (table: Extract<Block, { kind: 'table' }>) => {
    const fontOf = (cell: Cell, line = '') => (cell.bold || HEADING.test(line) ? bold : regular);
    // Very many columns stand closer, or the space between them alone is too wide.
    const gap = Math.min(CELL_GAP, (width - margin * 2) / (table.columns * 2));
    const widths = columnWidths(table, width - margin * 2, gap, fontOf);
    const left = (column: number) =>
      margin + widths.slice(0, column).reduce((sum, w) => sum + w + gap, 0);
    const rows = table.rows.map((row) =>
      row.map((cell) => {
        const room =
          widths.slice(cell.column, cell.column + cell.span).reduce((sum, w) => sum + w, 0) +
          gap * (cell.span - 1);
        const lines = cell.text.split('\n').flatMap((line) => {
          const font = fontOf(cell, line);
          return wrapText(plain(line), room, CELL_SIZE, font).map((part) => {
            const free = room - font.widthOfTextAtSize(part, CELL_SIZE);
            const shift = cell.align === 'right' ? free : cell.align === 'center' ? free / 2 : 0;
            return { part, font, x: left(cell.column) + Math.max(shift, 0) };
          });
        });
        return { lines };
      }),
    );
    const countOf = (row: (typeof rows)[number]) => Math.max(1, ...row.map((c) => c.lines.length));
    const heightOf = (row: (typeof rows)[number]) => countOf(row) * CELL_STEP + ROW_GAP;
    const header = rows.slice(0, table.header);
    const headerHeight = header.reduce((sum, row) => sum + heightOf(row), 0);
    // A header that would fill the page is drawn once.
    const repeated = headerHeight < (top - bottom) / 3 ? header : [];

    const drawRow = (row: (typeof rows)[number], onNewPage: () => void) => {
      // A row stays whole unless it is longer than a page.
      const needed = heightOf(row) - CELL_STEP - ROW_GAP;
      if (y - needed < bottom && needed <= top - bottom - headerHeight) {
        nextPage();
        onNewPage();
      }
      for (let i = 0; i < countOf(row); i++) {
        if (y < bottom) {
          nextPage();
          onNewPage();
        }
        for (const { lines } of row) {
          const line = lines[i];
          if (line) page.drawText(line.part, { x: line.x, y, size: CELL_SIZE, font: line.font });
        }
        y -= CELL_STEP;
      }
      y -= ROW_GAP;
    };
    const drawHeader = (which: typeof rows) => {
      if (which.length === 0) return;
      for (const row of which) drawRow(row, () => {});
      const at = y + CELL_STEP - 2;
      page.drawLine({
        start: { x: margin, y: at },
        end: { x: width - margin, y: at },
        thickness: 0.5,
      });
      y -= ROW_GAP;
    };

    // The header goes with the first row under it, not alone at the foot of a page.
    const first = rows[table.header];
    if (y < top && first && y - headerHeight - heightOf(first) < bottom) nextPage();
    drawHeader(header);
    for (const row of rows.slice(table.header)) drawRow(row, () => drawHeader(repeated));
  };

  blocks.forEach((block, i) => {
    if (i > 0) y -= 10;
    if (block.kind === 'table') return drawTable(block);
    for (const line of block.text.split('\n')) {
      const level = HEADING.exec(line)?.[1];
      if (level) {
        const [size, step] = level === '1' ? [20, 30] : level === '2' ? [16, 25] : [13, 20];
        draw(plain(line), bold, size, step);
      } else if (line.trim() === '') y -= 10;
      else draw(line, regular, 10, 15);
    }
  });

  if (roll) {
    // Cut under the last line, whose descent and the step after it are above `y`.
    const foot = Math.max(0, y + 8 - margin);
    page.setMediaBox(0, foot, width, height - foot);
  }

  doc.setProducer('Zveltio PDF Generator');
  doc.setCreator('Zveltio');
  const bytes = await doc.save();
  // Its own buffer, so it can be handed to another thread whole.
  return { buffer: bytes.slice().buffer };
}

/** A heading's line, as `htmlToText` marks it. */
const HEADING = /^__H([1-6])__(.*)__END__$/;
const plain = (line: string) => (HEADING.exec(line)?.[2] ?? line).trim();

const CELL_SIZE = 10;
const CELL_STEP = 13;
const CELL_GAP = 10;
const ROW_GAP = 5;

/**
 * The columns' widths, together the whole line. Each has the room its longest text
 * asks for, and a share of what is left over; when they do not fit, each keeps its
 * longest word and the rest is shared by how much more text a column has.
 */
function columnWidths(
  table: Extract<Block, { kind: 'table' }>,
  total: number,
  gap: number,
  fontOf: (cell: Cell, line: string) => PDFFont,
): number[] {
  const min = new Array<number>(table.columns).fill(1);
  const max = new Array<number>(table.columns).fill(1);
  const measure = (cell: Cell, split: RegExp) => {
    let widest = 0;
    for (const line of cell.text.split('\n')) {
      const font = fontOf(cell, line);
      for (const part of plain(line).split(split)) {
        widest = Math.max(widest, font.widthOfTextAtSize(part, CELL_SIZE));
      }
    }
    return widest;
  };
  // The cells of one column first: a cell over several adds only what they lack.
  const cells = table.rows.flat().sort((a, b) => a.span - b.span);
  for (const cell of cells) {
    for (const [widths, split] of [
      [min, / /],
      [max, /\n/],
    ] as const) {
      let has = gap * (cell.span - 1);
      for (let c = cell.column; c < cell.column + cell.span; c++) has += widths[c]!;
      const lacks = (measure(cell, split) - has) / cell.span;
      if (lacks <= 0) continue;
      for (let c = cell.column; c < cell.column + cell.span; c++) widths[c]! += lacks;
    }
  }
  const sum = (widths: number[]) => widths.reduce((a, b) => a + b, 0);
  const room = total - gap * (table.columns - 1);
  if (sum(max) <= room) return max.map((w) => (w * room) / sum(max));
  if (sum(min) >= room) return min.map((w) => (w * room) / sum(min));
  const more = max.map((w, c) => Math.max(w - min[c]!, 0));
  return min.map((w, c) => w + ((room - sum(min)) * more[c]!) / sum(more));
}

/**
 * A character the font has no glyph for would be drawn as an empty box, and the caller
 * told it worked: an invoice that has lost a name. Refused, with the characters named.
 */
function refuseUndrawable(text: string, font: PDFFont): void {
  const drawable = new Set(font.getCharacterSet());
  const missing = new Set<string>();
  for (const c of text) if (c !== '\n' && !drawable.has(c.codePointAt(0)!)) missing.add(c);
  if (missing.size === 0) return;
  throw new Error(`the font has no glyph for ${[...missing].slice(0, 10).join(' ')}`);
}

/** `text` in lines of at most `maxWidth` points; a word longer than a line is cut. */
function wrapText(text: string, maxWidth: number, size: number, font: PDFFont): string[] {
  const fits = (s: string) => font.widthOfTextAtSize(s, size) <= maxWidth;
  const lines: string[] = [];
  let current = '';
  for (let word of text.split(' ')) {
    if (fits(current ? `${current} ${word}` : word)) {
      current = current ? `${current} ${word}` : word;
      continue;
    }
    if (current) lines.push(current);
    while (!fits(word) && word.length > 1) {
      const chars = [...word];
      let n = chars.length - 1;
      while (n > 1 && !fits(chars.slice(0, n).join(''))) n--;
      lines.push(chars.slice(0, n).join(''));
      word = chars.slice(n).join('');
    }
    current = word;
  }
  if (current) lines.push(current);
  return lines;
}
