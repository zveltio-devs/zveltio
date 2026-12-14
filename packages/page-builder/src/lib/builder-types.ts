export type DeviceMode = 'desktop' | 'tablet' | 'mobile';

/**
 * The block shape is the page model's (`@zveltio/sdk/page`, ADR 0077 slice a):
 * the editor, the public renderer and the extension's `publish` read one
 * declaration, so a divergence is a type error instead of a drift.
 */
export type { Block, BlockContent, BlockMotion, BlockStyle } from '@zveltio/sdk/page';
import type { Block, BlockContent, Breakpoint } from '@zveltio/sdk/page';

/** Human label for the device switcher. */
export const BREAKPOINT_LABEL: Record<Breakpoint, string> = {
  base: 'All sizes',
  tablet: 'Tablet and up',
  desktop: 'Desktop',
};

export interface LibraryBlock {
  type: string;
  label: string;
  description: string;
  category: 'layout' | 'content' | 'media' | 'zveltio';
  emoji: string;
  defaultContent: BlockContent;
}

export const LIBRARY: LibraryBlock[] = [
  // Layout
  {
    type: 'container',
    label: 'Container',
    description: 'Holds other blocks side by side',
    category: 'layout',
    emoji: '⣿',
    defaultContent: { children: [], gap: 'md' },
  },
  {
    type: 'spacer',
    label: 'Spacer',
    description: 'Vertical whitespace',
    category: 'layout',
    emoji: '↕',
    defaultContent: { height: 48 },
  },
  {
    type: 'divider',
    label: 'Divider',
    description: 'Horizontal separator',
    category: 'layout',
    emoji: '─',
    defaultContent: { color: '#e5e7eb', thickness: 1, line_style: 'solid' },
  },
  // Content
  {
    type: 'hero',
    label: 'Hero',
    description: 'Full-width hero section',
    category: 'content',
    emoji: '🖼',
    defaultContent: {
      title: 'Welcome',
      subtitle: 'A short description goes here',
      bg_color: '#1e293b',
      text_color: '#ffffff',
      cta_text: 'Get Started',
      cta_url: '/',
      image_url: '',
      overlay_opacity: 40,
    },
  },
  {
    type: 'richtext',
    label: 'Rich Text',
    description: 'Formatted text content',
    category: 'content',
    emoji: '✏️',
    defaultContent: { content: '<p>Start writing your content here…</p>' },
  },
  {
    type: 'cta',
    label: 'Call to Action',
    description: 'CTA banner section',
    category: 'content',
    emoji: '📢',
    defaultContent: {
      heading: 'Ready to get started?',
      text: '',
      button_text: 'Contact Us',
      button_url: '/',
      variant: 'primary',
    },
  },
  {
    type: 'stats',
    label: 'Stats',
    description: 'Key metrics display',
    category: 'content',
    emoji: '📊',
    defaultContent: {
      items: [
        { value: '100+', label: 'Users' },
        { value: '50+', label: 'Projects' },
        { value: '99%', label: 'Satisfaction' },
        { value: '24/7', label: 'Support' },
      ],
      columns: 4,
    },
  },
  {
    type: 'icon_box',
    label: 'Icon Box',
    description: 'An icon over a title and a line',
    category: 'content',
    emoji: '◈',
    defaultContent: {
      icon: 'star',
      title: 'A feature',
      text: 'One line about what it does for the reader.',
      href: '',
      align: 'center',
      size: 40,
    },
  },
  {
    type: 'tabs',
    label: 'Tabs',
    description: 'Text in tabs, one shown at a time',
    category: 'content',
    emoji: '⊓',
    defaultContent: {
      label: '',
      items: [
        { title: 'First tab', content: '<p>What the first tab says.</p>' },
        { title: 'Second tab', content: '<p>What the second tab says.</p>' },
      ],
    },
  },
  {
    type: 'accordion',
    label: 'Accordion',
    description: 'Questions that open to their answers',
    category: 'content',
    emoji: '☰',
    defaultContent: {
      open_first: true,
      items: [
        { title: 'A question visitors ask', content: '<p>The answer.</p>' },
        { title: 'Another question', content: '<p>Another answer.</p>' },
      ],
    },
  },
  {
    type: 'counter',
    label: 'Counter',
    description: 'A number that counts up into view',
    category: 'content',
    emoji: '🔢',
    defaultContent: {
      value: 500,
      prefix: '',
      suffix: '+',
      label: 'Happy customers',
      duration: 1500,
    },
  },
  {
    type: 'countdown',
    label: 'Countdown',
    description: 'Time left until a date',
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
    label: 'Image',
    description: 'Single image with caption',
    category: 'media',
    emoji: '🖼',
    defaultContent: { url: '', alt: '', caption: '', link: '' },
  },
  {
    type: 'video',
    label: 'Video',
    description: 'YouTube / Vimeo embed',
    category: 'media',
    emoji: '▶️',
    defaultContent: { url: '', caption: '' },
  },
  {
    type: 'gallery',
    label: 'Gallery',
    description: 'Image grid',
    category: 'media',
    emoji: '⊞',
    defaultContent: { images: [], columns: 3 },
  },
  {
    type: 'embed',
    label: 'Embed',
    description: 'Raw HTML / iframe',
    category: 'media',
    emoji: '</>',
    defaultContent: { html: '' },
  },
  {
    type: 'icon',
    label: 'Icon',
    description: 'A single icon at any size',
    category: 'media',
    emoji: '★',
    defaultContent: { name: 'star', size: 32, label: '' },
  },
  {
    type: 'button',
    label: 'Button',
    description: 'A link styled as a button',
    category: 'content',
    emoji: '▭',
    defaultContent: { label: 'Click here', href: '/', variant: 'primary' },
  },
  // Zveltio
  {
    type: 'collection_list',
    label: 'Collection Data',
    description: 'Live rows from a collection',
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
