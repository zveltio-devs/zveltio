/**
 * What authored HTML may contain, as options for `sanitize-html`: what `publish`
 * keeps (`engine/sanitize.ts`), and what a host that draws pages on a server
 * hands to `useServerSanitizer` (`sanitize.ts`), so both keep the same markup.
 * Only data: the library itself stays out of what a browser downloads.
 */

// Rich-text set a CMS block legitimately needs. Deliberately excludes script,
// style, iframe, object, embed, form, base, link, meta, svg, math — none of
// which have a place in authored page copy and all of which are XSS vectors.
export const HTML_RULES = {
  allowedTags: [
    'p', 'br', 'hr', 'span', 'div',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'u', 's', 'mark', 'small', 'sub', 'sup', 'del', 'ins',
    'ul', 'ol', 'li', 'blockquote', 'code', 'pre',
    'a', 'img', 'figure', 'figcaption',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan', 'scope'],
    col: ['span'],
    '*': ['class', 'style'],
  },
  // http(s)/mailto/tel plus relative URLs (default). Notably NO `data:` or
  // `javascript:` — sanitize-html strips any attribute whose scheme is not
  // listed, after decoding entities and stripping control chars, which is
  // exactly the class of URL-scheme bypass the old regex chased by hand.
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: true,
  // Inline styles are allowed only for a short list of presentational
  // properties, each value regex-validated. This preserves authoring intent
  // (colour, alignment) while blocking `url(...)` exfiltration and
  // `expression()`/behavior CSS.
  allowedStyles: {
    '*': {
      color: [/^#[0-9a-fA-F]{3,8}$/, /^rgba?\([\d\s.,%]+\)$/, /^hsla?\([\d\s.,%]+\)$/, /^[a-zA-Z]{3,20}$/],
      'background-color': [/^#[0-9a-fA-F]{3,8}$/, /^rgba?\([\d\s.,%]+\)$/, /^hsla?\([\d\s.,%]+\)$/, /^[a-zA-Z]{3,20}$/],
      'text-align': [/^(left|right|center|justify)$/],
      'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/],
      'font-style': [/^(normal|italic|oblique)$/],
      'text-decoration': [/^(none|underline|line-through|overline)$/],
    },
  },
  // Force external links to be safe: any target keeps noopener/noreferrer so
  // the opened page cannot reach back through window.opener.
  transformTags: {
    a: (tagName: string, attribs: Record<string, string>) => {
      const { target, rel, ...rest } = attribs;
      if (!target) {
        // `opener` would hand the page to what it opens, and the rest says nothing here.
        const nofollow = /(^|\s)nofollow(\s|$)/i.test(rel ?? '');
        return { tagName, attribs: (nofollow ? { ...rest, rel: 'nofollow' } : rest) as Record<string, string> };
      }
      // Last and in this order: the rules of `page_sections` accept a `target` only so.
      return { tagName, attribs: { ...rest, target, rel: 'noopener noreferrer' } };
    },
  },
  // Drop the CONTENT of these, not just the tags — a bare `<script>alert(1)`
  // with no close tag must not leak its body as text.
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript'],
  disallowedTagsMode: 'discard' as const,
};
