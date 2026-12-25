/**
 * What a PDF draws: the text HTML is reduced to, and that text on a page. Rendering
 * goes through the pool, a real worker and the real fonts.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { PDFDocument } from 'pdf-lib';
import { _resetPdfQueueForTests, generatePDFAsync } from '../../lib/pdf-queue.js';
import { htmlToText } from '../../workers/pdf-text.js';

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

  it('puts a table row on a line, its cells apart, and a list item on its own', () => {
    expect(
      htmlToText(
        '<table>\n <tr>\n  <th>Item</th>\n  <th>Price</th>\n </tr>\n <tr><td>Pen</td><td>5</td></tr>\n</table>',
      ),
    ).toBe('Item    Price\nPen    5');
    expect(htmlToText('<ul><li>a</li><li>b</li></ul>')).toBe('• a\n• b');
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

  it('goes on to a next page', async () => {
    expect((await render('<p>row</p>'.repeat(60))).getPageCount()).toBeGreaterThan(1);
  });
});
