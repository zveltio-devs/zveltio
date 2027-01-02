export type DeviceMode = 'desktop' | 'tablet' | 'mobile';

/**
 * The block shape is the page model's (`@zveltio/sdk/page`, ADR 0077 slice a):
 * the editor, the public renderer and the extension's `publish` read one
 * declaration, so a divergence is a type error instead of a drift.
 */
export type { Block, BlockContent, BlockMotion, BlockStyle } from '@zveltio/sdk/page';
import type { Block, BlockContent, ReadyBlock, TextRef } from '@zveltio/sdk/page';
import type { PageBuilderMessages } from '../host.js';

/**
 * A word the editor picks by a value it holds (a block's type, a filter's
 * operator): the host's `pageBuilder.<group>.<value>`, else the value itself,
 * for one the engine serves and no message names yet.
 */
export function word(m: PageBuilderMessages, group: string, value: string): string {
  return m[`pageBuilder.${group}.${value}`]?.() ?? value;
}

/** Its name and one-line hint are the messages `pageBuilder.block.<type>` and `pageBuilder.blockHint.<type>`. */
export interface LibraryBlock {
  type: string;
  category: 'layout' | 'content' | 'media' | 'zveltio';
  emoji: string;
  /** What a new one holds; `newBlock` (ready.ts) puts its texts in the author's language. */
  defaultContent: ReadyBlock['content'];
}

/** A sample text: one of the ready-made parts' own, which every host has in its languages. */
const t = (key: string, tag?: TextRef['tag']): TextRef => ({
  $t: `page.ready.part.${key}`,
  ...(tag ? { tag } : {}),
});

export const LIBRARY: LibraryBlock[] = [
  // Layout
  {
    type: 'container',
    category: 'layout',
    emoji: '⣿',
    defaultContent: { children: [], gap: 'md' },
  },
  {
    type: 'spacer',
    category: 'layout',
    emoji: '↕',
    defaultContent: { height: 48 },
  },
  {
    type: 'divider',
    category: 'layout',
    emoji: '─',
    defaultContent: { thickness: 1, line_style: 'solid' },
  },
  // Content
  {
    type: 'hero',
    category: 'content',
    emoji: '🖼',
    defaultContent: {
      title: t('hero.title'),
      subtitle: t('hero.subtitle'),
      bg_color: 'neutral',
      text_color: 'neutral-content',
      cta_text: t('hero.cta'),
      cta_url: '/',
      image_url: '',
      overlay_opacity: 40,
    },
  },
  {
    type: 'richtext',
    category: 'content',
    emoji: '✏️',
    defaultContent: { content: [t('text.body', 'p')] },
  },
  {
    type: 'cta',
    category: 'content',
    emoji: '📢',
    defaultContent: {
      heading: t('cta.heading'),
      text: '',
      button_text: t('cta.button'),
      button_url: '/',
      variant: 'primary',
    },
  },
  {
    type: 'stats',
    category: 'content',
    emoji: '📊',
    defaultContent: {
      items: [
        { value: t('stats.item1.value'), label: t('stats.item1.label') },
        { value: t('stats.item2.value'), label: t('stats.item2.label') },
        { value: t('stats.item3.value'), label: t('stats.item3.label') },
      ],
      columns: 3,
    },
  },
  {
    type: 'icon_box',
    category: 'content',
    emoji: '◈',
    defaultContent: {
      icon: 'star',
      title: t('features.item1.title'),
      text: t('features.item1.text'),
      href: '',
      align: 'center',
      size: 40,
    },
  },
  {
    type: 'tabs',
    category: 'content',
    emoji: '⊓',
    defaultContent: {
      label: '',
      items: [
        { title: t('features.item1.title'), content: [t('features.item1.text', 'p')] },
        { title: t('features.item2.title'), content: [t('features.item2.text', 'p')] },
      ],
    },
  },
  {
    type: 'accordion',
    category: 'content',
    emoji: '☰',
    defaultContent: {
      open_first: true,
      items: [
        { title: t('faq.item1.question'), content: [t('faq.item1.answer', 'p')] },
        { title: t('faq.item2.question'), content: [t('faq.item2.answer', 'p')] },
      ],
    },
  },
  {
    type: 'counter',
    category: 'content',
    emoji: '🔢',
    defaultContent: {
      value: 500,
      prefix: '',
      suffix: '+',
      label: t('stats.item2.label'),
      duration: 1500,
    },
  },
  {
    type: 'countdown',
    category: 'content',
    emoji: '⏳',
    // A month from when the editor opened, so a new block shows a running
    // count instead of an empty box.
    defaultContent: {
      target: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      label: '',
      expired_text: '',
    },
  },
  // Media
  {
    type: 'image',
    category: 'media',
    emoji: '🖼',
    defaultContent: { url: '', alt: '', caption: '', link: '' },
  },
  {
    type: 'video',
    category: 'media',
    emoji: '▶️',
    defaultContent: { url: '', caption: '' },
  },
  {
    type: 'gallery',
    category: 'media',
    emoji: '⊞',
    defaultContent: { images: [], columns: 3 },
  },
  {
    type: 'embed',
    category: 'media',
    emoji: '</>',
    defaultContent: { html: '' },
  },
  {
    type: 'icon',
    category: 'media',
    emoji: '★',
    defaultContent: { name: 'star', size: 32, label: '' },
  },
  {
    type: 'button',
    category: 'content',
    emoji: '▭',
    defaultContent: { label: t('hero_split.cta'), href: '/', variant: 'primary' },
  },
  // Zveltio
  {
    type: 'collection_list',
    category: 'zveltio',
    emoji: '⊟',
    defaultContent: {
      collection: '',
      view_type: 'list',
      fields: [],
      sort_dir: 'desc',
      limit: 10,
      title: '',
    },
  },
];

/** One figure of a `stats` block. */
export interface StatItem {
  value?: string;
  label?: string;
}

/** One titled panel of a `tabs` or `accordion` block; `content` is HTML. */
export interface PanelItem {
  title?: string;
  content?: string;
}

/** One picture of a `gallery` block. */
export interface GalleryImage {
  url: string;
  alt?: string;
}

/** One condition of a data block, in the engine's operator vocabulary. */
export interface ContentFilter {
  field: string;
  op: string;
  value?: unknown;
}

/**
 * The properties the canvas and the properties panel read, by name. A block
 * holds only those of its own type; every one is optional because an author
 * may not have set it yet, and the stored JSON may predate it.
 */
export interface BlockFields {
  align?: string;
  alt?: string;
  bg_color?: string;
  button_text?: string;
  button_url?: string;
  caption?: string;
  children?: Block[];
  collection?: string;
  color?: string;
  columns?: number;
  content?: string;
  count?: number;
  duration?: number;
  cta_text?: string;
  cta_url?: string;
  fields?: string[];
  expired_text?: string;
  filters?: ContentFilter[];
  gap?: string;
  heading?: string;
  height?: number;
  href?: string;
  html?: string;
  /** `icon_box`: the icon's name (the `icon` block keeps it in `name`). */
  icon?: string;
  image_url?: string;
  images?: GalleryImage[];
  item_template?: BlockContent | null;
  /**
   * `stats` keeps `StatItem`s here, `tabs` and `accordion` keep `PanelItem`s,
   * legacy `columns` keeps HTML strings.
   */
  items?: unknown[];
  label?: string;
  limit?: number;
  line_style?: string;
  link?: string;
  name?: string;
  open_first?: boolean;
  overlay_opacity?: number;
  prefix?: string;
  size?: number;
  search_text?: string;
  sort_dir?: string;
  sort_field?: string;
  subtitle?: string;
  suffix?: string;
  /** `countdown`: the moment, an ISO date-time with its offset. */
  target?: string;
  text?: string;
  text_color?: string;
  thickness?: number;
  title?: string;
  url?: string;
  /** `counter`: the figure it counts up to. */
  value?: number;
  variant?: string;
  view_type?: string;
}

/** A block's payload read as the properties the builder knows. */
export function fieldsOf(block: Block): BlockFields {
  return block.content as BlockFields;
}

/** One `stats` entry read as a figure; anything else reads as an empty one. */
export function asStat(item: unknown): StatItem {
  return typeof item === 'object' && item !== null ? (item as StatItem) : {};
}

/** One `tabs`/`accordion` entry read as a panel; anything else reads as an empty one. */
export function asPanel(item: unknown): PanelItem {
  return typeof item === 'object' && item !== null ? (item as PanelItem) : {};
}

/**
 * A stored moment as a `datetime-local` input shows it: the author's own clock,
 * no offset. Empty when nothing is stored or `Date` cannot read it.
 */
export function localInput(iso: unknown): string {
  const t = typeof iso === 'string' && iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * What a `datetime-local` input gives (the author's clock) as the moment stored:
 * an ISO date-time in UTC, so every visitor counts down to the same instant.
 */
export function fromLocalInput(value: string): string {
  const t = value ? new Date(value).getTime() : Number.NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

/** One legacy `columns` entry read as its HTML, as the public renderer reads it. */
export function asText(item: unknown): string {
  return typeof item === 'string' ? item : String(item ?? '');
}

/** A stored file as `GET /api/storage` lists it — the fields the media picker reads. */
export interface MediaFile {
  id: string;
  url: string | null;
  storage_path: string;
  original_name: string;
  mimetype: string;
}

/**
 * The files a page may show: images under a public key.
 *
 * A private upload's `url` is a signed link that expires in a day, so a page
 * given one shows a broken image to every visitor from the next day on. The
 * prefixes are the engine's `isPublicKey` (lib/storage/driver.ts).
 */
export function publicImages(files: MediaFile[]): MediaFile[] {
  return files.filter(
    (f) => f.mimetype?.startsWith('image/') && /^\/*(public|media)\//.test(f.storage_path ?? ''),
  );
}
