/**
 * HTML reduced to the text the PDF draws, with headings marked as
 * `__H<level>__…__END__` lines. Its own module so it can be tested without a worker.
 */
export function htmlToText(html: string): string {
  return (
    html
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      // A table's rows are lines and its cells stand apart, however the HTML is
      // indented: without this a row was one word.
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
      .replace(/\n{3,}/g, '\n\n')
      // A letter and its accent written as two characters are one, as the font has it.
      .normalize('NFC')
      .trim()
  );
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
