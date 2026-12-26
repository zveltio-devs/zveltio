/**
 * `PageBlock` in React (ADR 0077 slice j), rendered on the server: every block
 * type of `@zveltio/sdk/page`, what is escaped and what is sanitized, links,
 * colours and what falls to the placeholder. Effects (counter, countdown
 * clock, tab keys) need a DOM and are not run here.
 */
import { describe, expect, it } from 'bun:test';
import { renderToString } from 'react-dom/server';
import {
  ALL_BLOCK_TYPES,
  type Block,
  CONTAINER_TYPE,
  SECTION_TYPE,
  TEMPLATE_TYPE,
} from '@zveltio/sdk/page';
import { PageBlock, type PageBlockProps } from './page.js';

const STAR = 'M12 2l3 7h7l-5.5 4 2 7-6.5-4.5L5.5 20l2-7L2 9h7z';

/** Marks what it cleaned, so a test sees which fields went through it. */
const sanitize = (html: string) => `[S]${html.replace(/<script[^>]*>.*?<\/script>/g, '')}`;

/** A stored block; the id is the editor's and changes nothing drawn. */
type Stored = Omit<Block, 'id'> & { id?: string };

function draw(stored: Stored, props: Partial<PageBlockProps> = {}): string {
  const block = { id: 'b', ...stored } as Block;
  return renderToString(
    <PageBlock
      block={block}
      sanitize={sanitize}
      icons={{ star: STAR }}
      placeholder={(b) => <i data-placeholder={b.type} />}
      {...props}
    />,
  );
}

/** One drawable sample per leaf type. */
const SAMPLES: Record<string, Record<string, unknown>> = {
  hero: { title: 'Welcome', subtitle: 'Sub', cta_text: 'Go', cta_url: '/go' },
  richtext: { content: '<p>Body</p>' },
  image: { url: '/a.png', alt: 'A' },
  cta: { heading: 'Join', text: 'Now', button_text: 'Sign up', button_url: '/s' },
  stats: { items: [{ value: '10', label: 'Ten' }] },
  embed: { html: '<b>x</b>' },
  spacer: { height: 20 },
  video: { url: 'https://v.test/e' },
  gallery: { images: ['/1.png'] },
  divider: {},
  icon: { name: 'star' },
  button: { label: 'Press', href: '/p' },
  tabs: { items: [{ title: 'One', content: '<p>1</p>' }] },
  accordion: { items: [{ title: 'Q', content: '<p>A</p>' }] },
  icon_box: { icon: 'star', title: 'Fast' },
  counter: { value: 120 },
  countdown: { target: '2030-01-01T00:00:00Z' },
  heading: { text: 'Title' },
  text: { html: '<p>Old</p>' },
  html: { code: '<i>raw</i>' },
  columns: { items: ['<p>L</p>', '<p>R</p>'] },
};

/** The types that hold other blocks, which the host lays out. */
const HOLDERS: string[] = [CONTAINER_TYPE, TEMPLATE_TYPE, SECTION_TYPE];

describe('vocabulary', () => {
  it('draws every leaf type of the page model', () => {
    for (const type of ALL_BLOCK_TYPES) {
      if (HOLDERS.includes(type)) continue;
      expect(SAMPLES[type], `no sample for ${type}`).toBeDefined();
      const html = draw({ type, content: SAMPLES[type] });
      expect(html, type).not.toContain('data-placeholder');
      expect(html.length, type).toBeGreaterThan(0);
    }
  });

  it('hands containers, sections, data blocks and unknown types to the placeholder', () => {
    for (const type of [...HOLDERS, 'marquee']) {
      expect(draw({ type, content: {} })).toBe(`<i data-placeholder="${type}"></i>`);
    }
    expect(
      renderToString(
        <PageBlock block={{ id: 'm', type: 'marquee', content: {} }} sanitize={sanitize} />,
      ),
    ).toBe('');
  });

  it('hands empty leaves to the placeholder', () => {
    const empty: Stored[] = [
      { type: 'richtext', content: { content: '' } },
      { type: 'embed', content: {} },
      { type: 'image', content: {} },
      { type: 'gallery', content: { images: [] } },
      { type: 'icon', content: { name: 'unknown' } },
      { type: 'tabs', content: { items: [{ content: 'no title' }] } },
      { type: 'accordion', content: {} },
      { type: 'icon_box', content: { icon: 'unknown' } },
      { type: 'counter', content: { value: '' } },
      { type: 'countdown', content: { target: 'not a date' } },
      { type: 'video', content: { url: 'javascript:alert(1)' } },
    ];
    for (const b of empty) expect(draw(b), String(b.type)).toContain('data-placeholder');
  });
});

describe('escaping', () => {
  const evil = '<img src=x onerror=alert(1)>';

  it('draws text fields as text', () => {
    for (const b of [
      { type: 'hero', content: { title: evil, subtitle: evil } },
      { type: 'heading', content: { text: evil } },
      { type: 'cta', content: { heading: evil, text: evil } },
      { type: 'image', content: { url: '/a.png', caption: evil } },
      { type: 'stats', content: { items: [{ value: evil, label: evil }] } },
      { type: 'icon_box', content: { title: evil, text: evil } },
      { type: 'counter', content: { value: 1, label: evil, prefix: evil } },
      { type: 'countdown', content: { target: '2030-01-01T00:00:00Z', label: evil } },
      { type: 'tabs', content: { items: [{ title: evil, content: 'x' }] } },
      { type: 'accordion', content: { items: [{ title: evil, content: 'x' }] } },
    ] as Stored[]) {
      const html = draw(b);
      expect(html, String(b.type)).not.toContain('<img src=x');
      expect(html, String(b.type)).toContain('&lt;img src=x');
      expect(html, String(b.type)).not.toContain('[S]&lt;');
    }
  });

  it('sanitizes only the HTML fields, and draws them as HTML', () => {
    expect(draw({ type: 'richtext', content: { content: '<p>a</p><script>x</script>' } })).toBe(
      '<div class="prose max-w-none">[S]<p>a</p></div>',
    );
    expect(draw({ type: 'embed', content: { html: '<b>e</b>' } })).toBe('<div>[S]<b>e</b></div>');
    expect(draw({ type: 'html', content: { code: '<i>c</i>' } })).toContain('[S]<i>c</i>');
    expect(draw({ type: 'text', content: { html: '<p>t</p>' } })).toContain('[S]<p>t</p>');
    const cols = draw({ type: 'columns', content: { count: 2, items: ['<p>L</p>', '<p>R</p>'] } });
    expect(cols).toContain('sm:grid-cols-2');
    expect(cols.match(/\[S\]/g)?.length).toBe(2);
    const acc = draw({
      type: 'accordion',
      content: { items: [{ title: 'Q', content: '<p>A</p>' }] },
    });
    expect(acc).toContain('[S]<p>A</p>');
  });
});

describe('links and colours', () => {
  it('turns unsafe links into #', () => {
    expect(
      draw({ type: 'button', content: { label: 'x', href: 'javascript:alert(1)' } }),
    ).toContain('href="#"');
    expect(
      draw({ type: 'hero', content: { title: 't', cta_text: 'go', cta_url: 'data:x' } }),
    ).toContain('href="#"');
    expect(draw({ type: 'image', content: { url: '/a.png', link: '//evil.test' } })).toContain(
      'href="#"',
    );
    expect(draw({ type: 'icon_box', content: { title: 't', href: '/ok' } })).toContain(
      'href="/ok"',
    );
  });

  it('maps the stored button variants onto the kit classes', () => {
    expect(draw({ type: 'button', content: { label: 'x', variant: 'dark' } })).toContain(
      'class="btn btn-neutral"',
    );
    expect(draw({ type: 'button', content: { label: 'x', variant: 'light' } })).toContain(
      'class="btn"',
    );
    expect(draw({ type: 'button', content: { label: 'x', variant: 'bogus' } })).toContain(
      'class="btn btn-primary"',
    );
    expect(draw({ type: 'button', content: {} })).toContain('>Button</a>');
  });

  it('takes only theme colours and plain widths into style', () => {
    const ok = draw({
      type: 'hero',
      content: { title: 't', bg_color: '#112233', text_color: 'red;x:y' },
    });
    expect(ok).toContain('background-color:#112233');
    expect(ok).not.toContain('red;x');
    expect(draw({ type: 'divider', content: { thickness: 3, color: 'url(x)' } })).toBe(
      '<hr class="border-base-300" style="border-top-width:3px"/>',
    );
    expect(draw({ type: 'image', content: { url: '/a.png', width: '50%' } })).toContain(
      'width:50%',
    );
    expect(
      draw({ type: 'image', content: { url: '/a.png', width: '1px;color:red' } }),
    ).not.toContain('style=');
  });

  it('frames a video only when frames are allowed', () => {
    const v: Stored = { type: 'video', content: { url: 'https://v.test/e', caption: 'Clip' } };
    expect(draw(v)).toContain('<iframe src="https://v.test/e" title="Clip"');
    expect(draw(v, { frames: false })).toContain('data-placeholder="video"');
  });
});

describe('interactive blocks on the server', () => {
  it('draws the first tab selected, with its panel only', () => {
    const html = draw({
      type: 'tabs',
      content: {
        label: 'Plans',
        items: [
          { title: 'A', content: 'one' },
          { title: 'B', content: 'two' },
        ],
      },
    });
    expect(html).toContain('role="tablist" aria-label="Plans"');
    expect(html.match(/role="tab"/g)?.length).toBe(2);
    expect(html).toContain('aria-selected="true" ');
    expect(html).toContain('aria-selected="false"');
    expect(html).toContain('[S]one');
    expect(html).not.toContain('[S]two');
  });

  it('opens the first accordion item only when asked', () => {
    const items = [
      { title: 'Q1', content: 'a' },
      { title: 'Q2', content: 'b' },
    ];
    expect(draw({ type: 'accordion', content: { items } })).not.toContain(' open=');
    expect(
      draw({ type: 'accordion', content: { items, open_first: true } }).match(/ open=""/g)?.length,
    ).toBe(1);
  });

  it('shows the final figure of a counter and dashes for a countdown', () => {
    expect(
      draw({ type: 'counter', content: { value: '4.5', prefix: '$', suffix: 'k' } }),
    ).toContain('$<!-- -->4.5<!-- -->k');
    const cd = draw({
      type: 'countdown',
      content: { target: '2030-01-01T00:00:00Z', label: 'Launch' },
    });
    expect(cd.match(/>--</g)?.length).toBe(4);
    expect(cd).toContain('Launch');
  });

  it('draws an icon from the given path, labelled or decorative', () => {
    expect(draw({ type: 'icon', content: { name: 'star' } })).toContain(`<path d="${STAR}"`);
    expect(draw({ type: 'icon', content: { name: 'star' } })).toContain('aria-hidden="true"');
    expect(draw({ type: 'icon', content: { name: 'star', label: 'Top' } })).toContain(
      'aria-label="Top"',
    );
  });
});
