/**
 * What a PDF draws: the text HTML is reduced to, and that text on a page. Rendering
 * goes through the pool, a real worker and the real fonts.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream } from 'pdf-lib';
import { _resetPdfQueueForTests, generatePDFAsync } from '../../lib/pdf-queue.js';
import { htmlToBlocks, htmlToText } from '../../workers/pdf-text.js';

describe('htmlToText', () => {
  it('decodes the entities a template carries', () => {
    expect(htmlToText('<p>a&lt;b&gt;c &quot;d&quot; e&#39;s&nbsp;f &amp; g</p>')).toBe(
      'a<b>c "d" e\'s f & g',
    );
  });

  it('decodes &amp; last, so &amp;lt; stays the text "&lt;" rather than becoming a tag', () => {
    expect(htmlToText('<p>&amp;lt;script&amp;gt;</p>')).toBe('&lt;script&gt;');
  });

  it('marks headings so the PDF draws them as headings', () => {
    expect(htmlToText('<h1>Invoice <b>42</b></h1><p>Body</p><h3>Notes</h3>')).toBe(
      '__H1__Invoice 42__END__\nBody\n\n__H3__Notes__END__',
    );
  });

  it('keeps a heading written over two lines a heading', () => {
    expect(htmlToText('<h2>Terms\nof sale</h2>Body')).toBe('__H2__Terms of sale__END__\nBody');
  });

  it('puts a list item on its own line', () => {
    expect(htmlToText('<ul><li>a</li><li>b</li></ul>')).toBe('• a\n• b');
  });

  it('leaves out the head, whose title is not on the page', () => {
    expect(htmlToText('<head lang="ro"><title>No</title></head><header>Yes</header>')).toBe('Yes');
    expect(htmlToText('<title>No</title><p>Yes</p>')).toBe('Yes');
  });

  it("takes no blank lines from the HTML's indentation", () => {
    expect(htmlToText('<div>\n   <p>a</p>\n   \n   \n   <p>b</p>\n</div>')).toBe('a\n\nb');
  });

  it('decodes numeric and typographic entities, and leaves an unknown name as written', () => {
    expect(htmlToText('&#259;&#x219; 5&euro; a&ndash;b &foo;')).toBe('ăș 5€ a–b &foo;');
  });

  it('drops what takes no room on paper', () => {
    expect(htmlToText('co\u00adope\u200brare\ufeff\r\na\u202fb\tc')).toBe('cooperare\na b    c');
  });

  it('drops scripts and styles with their contents', () => {
    expect(htmlToText('<style>p{}</style><script>alert(1)</script><p>x</p>')).toBe('x');
  });
});

describe('htmlToBlocks', () => {
  const table = (html: string) => {
    const found = htmlToBlocks(html).find((b) => b.kind === 'table');
    if (found?.kind !== 'table') throw new Error('no table');
    return found;
  };
  const texts = (html: string) => table(html).rows.map((row) => row.map((c) => c.text));

  it('reads a table between two texts, however it is indented', () => {
    const blocks = htmlToBlocks(
      '<p>Before</p><table>\n <thead><tr>\n <th>Item</th> <th>Price</th></tr></thead>\n' +
        ' <tr><td>Pen</td><td align="right">5</td></tr>\n</table>\nAfter',
    );
    expect(blocks.map((b) => (b.kind === 'text' ? b.text : 'table'))).toEqual([
      'Before',
      'table',
      'After',
    ]);
    expect(blocks[1]).toMatchObject({
      columns: 2,
      header: 1,
      rows: [
        [
          { text: 'Item', bold: true },
          { text: 'Price', bold: true },
        ],
        [
          { text: 'Pen', bold: false, align: 'left' },
          { text: '5', align: 'right' },
        ],
      ],
    });
  });

  it('keeps the place of an empty cell', () => {
    expect(texts('<table><tr><td>a</td><td></td><td>c</td></tr></table>')).toEqual([
      ['a', '', 'c'],
    ]);
  });

  it('gives a cell the columns that colspan and rowspan leave it', () => {
    const { rows, columns } = table(
      '<table><tr><td rowspan="2">a</td><td colspan="2">b</td></tr>' +
        '<tr><td>c</td><td>d</td></tr><tr><td>e</td></tr></table>',
    );
    expect(columns).toBe(3);
    expect(rows.map((r) => r.map((c) => [c.text, c.column, c.span]))).toEqual([
      [
        ['a', 0, 1],
        ['b', 1, 2],
      ],
      [
        ['c', 1, 1],
        ['d', 2, 1],
      ],
      [['e', 0, 1]],
    ]);
  });

  it('reads cells with no closing tag, and a table inside a cell as its text', () => {
    expect(texts('<table><tr><td>a<td>b<tr><td>c</table>')).toEqual([['a', 'b'], ['c']]);
    expect(
      texts(
        '<table><tr><td><table><tr><td>x</td><td>y</td></tr></table></td><td>z</td></tr></table>',
      ),
    ).toEqual([['x    y', 'z']]);
  });

  it('aligns by a style too, and reads a caption as text', () => {
    const html =
      '<table><caption>Lines</caption><tr><td style="color:red; text-align: right">1</td></tr></table>';
    expect(htmlToBlocks(html)[0]).toEqual({ kind: 'text', text: 'Lines' });
    expect(table(html).rows[0]![0]!.align).toBe('right');
  });
});

describe('a rendered PDF', () => {
  afterAll(_resetPdfQueueForTests);
  const render = async (html: string, options = {}) =>
    PDFDocument.load(await generatePDFAsync(html, options));

  it('draws Romanian, Greek and Cyrillic letters', async () => {
    const doc = await render('<h1>Factură</h1><p>Ștefan Țepeș, Αθήνα, София, 5 €</p>');
    expect(doc.getPageCount()).toBe(1);
  });

  it('refuses a character it cannot draw, and names it', async () => {
    await expect(generatePDFAsync('<p>Ion 名前</p>')).rejects.toThrow('no glyph for 名 前');
  });

  it('has the page asked for', async () => {
    const size = async (options: object) =>
      (await render('<p>x</p>', options)).getPage(0).getSize();
    expect(await size({})).toEqual({ width: 595.28, height: 841.89 });
    expect(await size({ pageSize: 'A5' })).toEqual({ width: 419.53, height: 595.28 });
    expect(await size({ orientation: 'landscape' })).toEqual({ width: 841.89, height: 595.28 });
  });

  it('cuts a till roll under its text, in one page', async () => {
    const roll = async (lines: number) => {
      const doc = await render('<p>row</p>'.repeat(lines), {
        pageSize: '80mm',
        orientation: 'landscape',
      });
      expect(doc.getPageCount()).toBe(1);
      return doc.getPage(0).getMediaBox();
    };
    const [short, long] = [await roll(2), await roll(200)];
    expect(short.width).toBe(226.77);
    expect(short.height).toBeLessThan(80);
    expect(long.height).toBeGreaterThan(short.height * 20);
    // The last line stands inside what is left of the page.
    const doc = await render('<p>one</p><p>two</p>', { pageSize: '80mm' });
    const last = positions(doc).at(-1)!;
    const box = doc.getPage(0).getMediaBox();
    expect(last.y).toBeGreaterThan(box.y + 8);
    expect(last.y).toBeLessThan(box.y + 40);
  });

  it('goes on to a next page', async () => {
    expect((await render('<p>row</p>'.repeat(60))).getPageCount()).toBeGreaterThan(1);
  });

  /** Where each text of a page starts, in the order drawn. */
  const positions = (doc: PDFDocument, page = 0) => {
    const contents = doc.getPage(page).node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray() : [contents];
    const code = streams
      .map((s) => doc.context.lookup(s))
      .filter((s) => s instanceof PDFRawStream)
      .map((s) => new TextDecoder().decode(decodePDFRawStream(s).decode()))
      .join('\n');
    return [...code.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm/g)].map((m) => ({
      x: Number(m[1]),
      y: Number(m[2]),
    }));
  };

  it('draws a table in columns, its numbers to the right', async () => {
    const row = (name: string, price: string) =>
      `<tr><td>${name}</td><td></td><td align="right">${price}</td></tr>`;
    const at = positions(
      await render(`<table>${row('Pen', '5')}${row('A longer name', '12.500')}</table>`),
    );
    expect(at).toHaveLength(4);
    const [pen, five, longer, much] = at as [
      (typeof at)[0],
      (typeof at)[0],
      (typeof at)[0],
      (typeof at)[0],
    ];
    expect(pen.x).toBe(longer.x);
    expect(pen.y).toBe(five.y);
    expect(longer.y).toBeLessThan(pen.y);
    // The longer number starts further left, since both end at the same place.
    expect(much.x).toBeLessThan(five.x);
  });

  it('wraps the text of a cell inside its column', async () => {
    const at = positions(
      await render(`<table><tr><td>${'word '.repeat(60)}</td><td>end</td></tr></table>`),
    );
    const end = Math.max(...at.map((p) => p.x));
    expect(at.length).toBeGreaterThan(3);
    expect(at.filter((p) => p.x === end)).toHaveLength(1);
  });

  it("draws a table's header again on each page", async () => {
    const doc = await render(
      `<table><tr><th>H</th></tr>${'<tr><td>row</td></tr>'.repeat(60)}</table>`,
    );
    expect(doc.getPageCount()).toBe(2);
    expect(positions(doc).length + positions(doc, 1).length).toBe(62);
  });

  it('keeps every column of a very wide table on the page', async () => {
    const at = positions(await render(`<table><tr>${'<td>a</td>'.repeat(90)}</tr></table>`));
    expect(at).toHaveLength(90);
    expect(Math.max(...at.map((p) => p.x))).toBeLessThan(595 - 60);
  });
});
