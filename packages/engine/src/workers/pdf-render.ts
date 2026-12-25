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
import { htmlToText } from './pdf-text.js';

/** In points, portrait. */
const PAGE_SIZES: Record<string, [number, number]> = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  Letter: [612, 792],
  Legal: [612, 1008],
};

const readFont = (path: string) => Bun.file(path).bytes();
let fontFiles: Promise<[Uint8Array, Uint8Array]> | null = null;

export async function renderPdf(
  html: string,
  options: Record<string, unknown> = {},
): Promise<{ buffer: ArrayBuffer }> {
  const text = htmlToText(html);

  const [short, long] = PAGE_SIZES[options.pageSize as string] ?? PAGE_SIZES.A4!;
  const [width, height] = options.orientation === 'landscape' ? [long, short] : [short, long];
  const margin = typeof options.margin === 'number' ? options.margin : 60;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  fontFiles ??= Promise.all([readFont(regularFile), readFont(boldFile)]);
  const [regularBytes, boldBytes] = await fontFiles;
  const regular = await doc.embedFont(regularBytes, { subset: true });
  const bold = await doc.embedFont(boldBytes, { subset: true });

  refuseUndrawable(text, regular);

  let page = doc.addPage([width, height]);
  let y = height - margin;
  const draw = (line: string, font: PDFFont, size: number, step: number) => {
    for (const part of wrapText(line, width - margin * 2, size, font)) {
      if (y < margin + 20) {
        page = doc.addPage([width, height]);
        y = height - margin;
      }
      page.drawText(part, { x: margin, y, size, font });
      y -= step;
    }
  };

  for (const line of text.split('\n')) {
    const heading = /^__H([1-6])__(.*)__END__$/.exec(line);
    if (heading) {
      const [size, step] = heading[1] === '1' ? [20, 30] : heading[1] === '2' ? [16, 25] : [13, 20];
      draw(heading[2]!.trim(), bold, size, step);
    } else if (line.trim() === '') y -= 10;
    else draw(line, regular, 10, 15);
  }

  doc.setProducer('Zveltio PDF Generator');
  doc.setCreator('Zveltio');
  const bytes = await doc.save();
  // Its own buffer, so it can be handed to another thread whole.
  return { buffer: bytes.slice().buffer };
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
