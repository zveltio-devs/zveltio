/**
 * Pages as data (ADR 0077 decision 2): the block vocabulary, the block shape,
 * the breakpoint keys, the tree operations, the structural check and the
 * ready-made parts and pages that the page editor, the public renderer and
 * the extension's `publish` share. Pure
 * and dependency-free, so a front end in any framework can import it without
 * the rest of the SDK.
 *
 * HTML sanitising is NOT here: the server and the browser use different
 * libraries for it (ADR 0077 decision 2), and a block's colours are judged by
 * the renderer that draws them.
 */

/** Types the editor offers and the renderer draws. Adding a block type starts here. */
export const BLOCK_TYPES = [
  'container',
  'hero',
  'richtext',
  'image',
  'cta',
  'stats',
  'embed',
  'spacer',
  'video',
  'gallery',
  'divider',
  'icon',
  'button',
  'collection_list',
  'tabs',
  'accordion',
  'icon_box',
  'counter',
  'countdown',
] as const;

/**
 * Types still present in stored pages that the editor no longer offers. The
 * renderer draws them; nothing rewrites them, because reading an old name is
 * cheaper and safer than a data migration over every page on every install.
 * `heading`, `text` and `html` came from the textarea editor; `columns` stored
 * its columns as HTML strings, and `container` replaced it.
 */
export const LEGACY_BLOCK_TYPES = ['heading', 'text', 'html', 'columns'] as const;

/** Every type a renderer must draw without falling through. */
export const ALL_BLOCK_TYPES = [...BLOCK_TYPES, ...LEGACY_BLOCK_TYPES] as const;

export type BlockType = (typeof ALL_BLOCK_TYPES)[number];

/** The block type that holds a list of other blocks (`content.children`). */
export const CONTAINER_TYPE = 'container';

/**
 * A data block drawing `view_type: 'template'` holds ONE block, designed once
 * and drawn once per record. It nests under `content.item_template`, not
 * `children`: a single slot, not a list, and the renderer tells the two apart.
 */
export const TEMPLATE_TYPE = 'collection_list';

// ── Breakpoints ──────────────────────────────────────────────────────────────

/** Device sizes, smallest first. The editor writes these keys, the renderer reads them. */
export const BREAKPOINTS = ['base', 'tablet', 'desktop'] as const;
export type Breakpoint = (typeof BREAKPOINTS)[number];

/** The block key holding its style at a size: `style`, `style_tablet`, `style_desktop`. */
export function styleKey(bp: Breakpoint): string {
  return bp === 'base' ? 'style' : `style_${bp}`;
}

/**
 * The block key holding its width (twelfths) at a size. `col_span` is the
 * TABLET key, not the phone one: that is what it always meant, and renaming it
 * would resize every stored page.
 */
export function spanKey(bp: Breakpoint): string {
  if (bp === 'base') return 'col_span_mobile';
  if (bp === 'tablet') return 'col_span';
  return 'col_span_desktop';
}

// ── Block shape ──────────────────────────────────────────────────────────────

export interface BlockStyle {
  paddingTop?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  paddingRight?: number;
  marginTop?: number;
  marginBottom?: number;
  backgroundColor?: string;
  textColor?: string;
  borderRadius?: number;
  textAlign?: 'left' | 'center' | 'right' | 'justify';
}

/** Style properties measured in pixels. */
export const BLOCK_STYLE_LENGTHS = [
  'paddingTop',
  'paddingBottom',
  'paddingLeft',
  'paddingRight',
  'marginTop',
  'marginBottom',
  'borderRadius',
] as const;

/** Style properties holding a colour (judged by the renderer, not here). */
export const BLOCK_STYLE_COLORS = ['backgroundColor', 'textColor'] as const;

export const BLOCK_TEXT_ALIGNS = ['left', 'center', 'right', 'justify'] as const;

/**
 * How a block enters and behaves as the visitor scrolls. `type` is a plain
 * string: the vocabulary is the extension's (`GET /pages/vocabulary`).
 */
export interface BlockMotion {
  type?: string;
  duration?: number;
  delay?: number;
  sticky?: boolean;
  stickyOffset?: number;
}

/**
 * A block's payload: open, because each block type keeps its own properties
 * and the renderer reads them by name. A container's `children` and a data
 * block's `item_template` are the two the tree operations rely on.
 */
export interface BlockContent {
  [k: string]: unknown;
  children?: Block[];
}

export interface Block {
  id: string;
  type: string;
  /** The whole payload: the server stores `content`, so nothing outside it survives a save. */
  content: BlockContent;
  style?: BlockStyle;
  /** Width in twelfths at tablet size (see `spanKey`). */
  col_span?: number;
  motion?: BlockMotion;
  /** The per-size bags `styleKey`/`spanKey` name (`style_tablet`, `col_span_desktop`). */
  [k: string]: unknown;
}

// ── Tree operations ──────────────────────────────────────────────────────────
//
// By block ID, not by path: a path is invalidated by the very move that uses
// it. Every function returns a NEW tree, so an undo stack keeping previous
// versions is never rewritten.

function holdsTemplate(block: Block | null | undefined): boolean {
  return block?.type === TEMPLATE_TYPE && !!block?.content?.item_template;
}

/** Does this block hold other blocks, by either route? */
export function isContainer(block: Block | null | undefined): boolean {
  return block?.type === CONTAINER_TYPE || holdsTemplate(block);
}

/**
 * Whether a block takes another block among its children: only a `container`.
 * A data block's item template is one block set from its properties, so its
 * slot takes no drop or add.
 */
export function takesChildren(block: Block | null | undefined): boolean {
  return block?.type === CONTAINER_TYPE;
}

/** The blocks nested inside, whichever slot they use. */
export function childrenOf(block: Block): Block[] {
  if (holdsTemplate(block)) return [block.content.item_template as Block];
  const kids = block?.content?.children;
  return Array.isArray(kids) ? kids : [];
}

function withChildren(block: Block, children: Block[]): Block {
  if (holdsTemplate(block)) {
    // One slot: an insert lands in it only when it is empty, and a removal
    // clears it. Anything else would silently drop blocks the author added.
    return { ...block, content: { ...(block.content ?? {}), item_template: children[0] ?? null } };
  }
  return { ...block, content: { ...(block.content ?? {}), children } };
}

/** The block with this id, anywhere in the tree. */
export function findById(blocks: Block[], id: string | null): Block | null {
  if (!id) return null;
  for (const b of blocks) {
    if (b.id === id) return b;
    if (isContainer(b)) {
      const hit = findById(childrenOf(b), id);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * The id of the container holding this block, null at the top level,
 * undefined when the block is not in the tree.
 */
export function parentIdOf(
  blocks: Block[],
  id: string,
  parent: string | null = null,
): string | null | undefined {
  for (const b of blocks) {
    if (b.id === id) return parent;
    if (isContainer(b)) {
      const hit = parentIdOf(childrenOf(b), id, b.id);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** Is `maybeDescendantId` inside the block `ancestorId` (or the same block)? */
export function isSelfOrDescendant(
  blocks: Block[],
  ancestorId: string,
  maybeDescendantId: string,
): boolean {
  if (ancestorId === maybeDescendantId) return true;
  const ancestor = findById(blocks, ancestorId);
  if (!ancestor || !isContainer(ancestor)) return false;
  return findById(childrenOf(ancestor), maybeDescendantId) !== null;
}

/** Remove a block wherever it is. */
export function removeById(blocks: Block[], id: string): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.id === id) continue;
    out.push(isContainer(b) ? withChildren(b, removeById(childrenOf(b), id)) : b);
  }
  return out;
}

/** Insert `block` at `index` inside `parentId`, or at the top level when `parentId` is null. */
export function insertAt(
  blocks: Block[],
  parentId: string | null,
  index: number,
  block: Block,
): Block[] {
  if (parentId === null) {
    const next = [...blocks];
    next.splice(clamp(index, 0, next.length), 0, block);
    return next;
  }
  return blocks.map((b) => {
    if (b.id === parentId && takesChildren(b)) {
      const kids = [...childrenOf(b)];
      kids.splice(clamp(index, 0, kids.length), 0, block);
      return withChildren(b, kids);
    }
    return isContainer(b) ? withChildren(b, insertAt(childrenOf(b), parentId, index, block)) : b;
  });
}

/**
 * Move a block to a new parent and index. Removal happens first, so the index
 * is read against the tree the block has already left. Refuses to drop a
 * container into itself or its own subtree (the branch would be lost), and
 * into a parent that takes no child.
 */
export function moveTo(
  blocks: Block[],
  id: string,
  parentId: string | null,
  index: number,
): Block[] {
  if (parentId !== null && isSelfOrDescendant(blocks, id, parentId)) return blocks;
  if (parentId !== null && !takesChildren(findById(blocks, parentId))) return blocks;
  const block = findById(blocks, id);
  if (!block) return blocks;
  return insertAt(removeById(blocks, id), parentId, index, block);
}

/** Replace one block, wherever it is, with the result of `fn`. */
export function patchById(blocks: Block[], id: string, fn: (b: Block) => Block): Block[] {
  return blocks.map((b) => {
    if (b.id === id) return fn(b);
    return isContainer(b) ? withChildren(b, patchById(childrenOf(b), id, fn)) : b;
  });
}

/** Move a block one place up or down among its siblings. */
export function nudge(blocks: Block[], id: string, delta: -1 | 1): Block[] {
  const parent = parentIdOf(blocks, id);
  if (parent === undefined) return blocks;
  const siblings = parent === null ? blocks : childrenOf(findById(blocks, parent) as Block);
  const from = siblings.findIndex((b) => b.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= siblings.length) return blocks;

  const reordered = [...siblings];
  const [moved] = reordered.splice(from, 1);
  reordered.splice(to, 0, moved);

  if (parent === null) return reordered;
  return patchById(blocks, parent, (b) => withChildren(b, reordered));
}

/** Every block in the tree, depth-first. */
export function flatten(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    out.push(b);
    if (isContainer(b)) out.push(...flatten(childrenOf(b)));
  }
  return out;
}

/**
 * Give every block an id and a `content`, recursively. Blocks stored before the
 * editor assigned ids have none, and an editor keying on id would reuse the
 * wrong node.
 */
export function ensureIds(blocks: Block[]): Block[] {
  return blocks.map((b) => {
    const withId: Block = { ...b, id: b.id ?? crypto.randomUUID(), content: b.content ?? {} };
    return isContainer(withId) ? withChildren(withId, ensureIds(childrenOf(withId))) : withId;
  });
}

// ── Links a block carries ────────────────────────────────────────────────────

/**
 * A link a block may carry: relative, `#…`, `?…`, http(s), mailto or tel.
 * Anything else (`javascript:`, `data:`, `//host`) becomes `#`: a block's URL
 * is authored content, and a renderer may serve front ends that do not
 * sanitize it first. Every renderer (`@zveltio/ui`, `@zveltio/react`) draws
 * links through this one check.
 */
export function safeHref(url: unknown): string {
  const s = typeof url === 'string' ? url.trim() : '';
  if (!s) return '#';
  if (/^(\/(?![/\\])|#|\?|\.{1,2}\/)/.test(s)) return s;
  return /^(https?:|mailto:|tel:)/i.test(s) ? s : '#';
}

/** A source a renderer may frame (a video player): http(s) only, else null. */
export function safeFrameSrc(url: unknown): string | null {
  const s = typeof url === 'string' ? url.trim() : '';
  return /^https?:\/\//i.test(s) ? s : null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi);
}

// ── Structural check ─────────────────────────────────────────────────────────

/**
 * One problem in a block list, in the shape of an engine `errors[]` entry
 * (ADR 0072): `pointer` is an RFC 6901 JSON Pointer, under the `base` the
 * caller passed (`/blocks` for a page body).
 */
export interface BlockIssue {
  pointer: string;
  detail: string;
  code:
    | 'not_a_list'
    | 'not_a_block'
    | 'unknown_type'
    | 'invalid_id'
    | 'invalid_content'
    | 'misplaced_children'
    | 'invalid_span'
    | 'invalid_style';
}

const KNOWN_TYPES: ReadonlySet<string> = new Set(ALL_BLOCK_TYPES);
const LENGTHS: ReadonlySet<string> = new Set(BLOCK_STYLE_LENGTHS);
const COLORS: ReadonlySet<string> = new Set(BLOCK_STYLE_COLORS);
const ALIGNS: ReadonlySet<string> = new Set(BLOCK_TEXT_ALIGNS);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function unset(v: unknown): boolean {
  return v === null || v === undefined || v === '';
}

function checkStyle(bag: unknown, at: string, out: BlockIssue[]): void {
  if (unset(bag)) return;
  if (!isRecord(bag)) {
    out.push({ pointer: at, detail: 'A style is an object.', code: 'invalid_style' });
    return;
  }
  for (const [key, value] of Object.entries(bag)) {
    if (unset(value)) continue;
    // Only known keys are reported, and none needs RFC 6901 escaping.
    const p = `${at}/${key}`;
    if (LENGTHS.has(key)) {
      // A number, or a numeric string as older pages stored it.
      const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
      if (!Number.isFinite(n))
        out.push({ pointer: p, detail: `${key} is a number of pixels.`, code: 'invalid_style' });
    } else if (COLORS.has(key)) {
      if (typeof value !== 'string')
        out.push({ pointer: p, detail: `${key} is a colour string.`, code: 'invalid_style' });
    } else if (key === 'textAlign') {
      if (typeof value !== 'string' || !ALIGNS.has(value)) {
        out.push({
          pointer: p,
          detail: `textAlign is one of ${BLOCK_TEXT_ALIGNS.join(', ')}.`,
          code: 'invalid_style',
        });
      }
    }
    // Other keys are left alone: a renderer ignores what it does not know.
  }
}

function checkBlock(block: unknown, at: string, out: BlockIssue[]): void {
  if (!isRecord(block)) {
    out.push({ pointer: at, detail: 'A block is an object.', code: 'not_a_block' });
    return;
  }
  const type = block.type;
  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
    out.push({
      pointer: `${at}/type`,
      detail: `Unknown block type ${JSON.stringify(type)}.`,
      code: 'unknown_type',
    });
  }
  if (
    block.id !== undefined &&
    block.id !== null &&
    (typeof block.id !== 'string' || block.id === '')
  ) {
    out.push({
      pointer: `${at}/id`,
      detail: 'A block id is a non-empty string.',
      code: 'invalid_id',
    });
  }
  for (const bp of BREAKPOINTS) {
    checkStyle(block[styleKey(bp)], `${at}/${styleKey(bp)}`, out);
    const key = spanKey(bp);
    const v = block[key];
    if (unset(v)) continue;
    const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : Number.NaN;
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      out.push({
        pointer: `${at}/${key}`,
        detail: `${key} is a whole number of twelfths, 1 to 12.`,
        code: 'invalid_span',
      });
    }
  }

  const content = block.content;
  if (content === undefined || content === null) return;
  if (!isRecord(content)) {
    out.push({
      pointer: `${at}/content`,
      detail: 'A block content is an object.',
      code: 'invalid_content',
    });
    return;
  }
  if (content.children !== undefined && content.children !== null) {
    if (type !== CONTAINER_TYPE) {
      out.push({
        pointer: `${at}/content/children`,
        detail: `Only a ${CONTAINER_TYPE} holds child blocks.`,
        code: 'misplaced_children',
      });
    } else {
      checkList(content.children, `${at}/content/children`, out);
    }
  }
  const template = content.item_template;
  if (template !== undefined && template !== null) {
    if (type !== TEMPLATE_TYPE) {
      out.push({
        pointer: `${at}/content/item_template`,
        detail: `Only a ${TEMPLATE_TYPE} holds an item template.`,
        code: 'misplaced_children',
      });
    } else {
      checkBlock(template, `${at}/content/item_template`, out);
    }
  }
}

function checkList(blocks: unknown, at: string, out: BlockIssue[]): void {
  if (!Array.isArray(blocks)) {
    out.push({ pointer: at, detail: 'Blocks are a list.', code: 'not_a_list' });
    return;
  }
  blocks.forEach((b, i) => checkBlock(b, `${at}/${i}`, out));
}

/**
 * Whether a block list has the shape every renderer and editor relies on:
 * known types, children only in a container, an item template only in a data
 * block, widths of 1 to 12 twelfths, style values of the right kind. Returns
 * every problem found (empty when the list is sound). Values a renderer
 * already tolerates (numeric strings, unset values, keys it does not know) are
 * accepted, so a page stored before this check still passes.
 *
 * `base` prefixes every pointer: pass `/blocks` when checking a page body.
 */
export function validateBlocks(blocks: unknown, base = ''): BlockIssue[] {
  const out: BlockIssue[] = [];
  checkList(blocks, base, out);
  return out;
}

// ── Ready-made parts and pages ───────────────────────────────────────────────

/*
 * Ready-made page parts and pages as data (ADR 0077 decision 2, slice b).
 *
 * A part is a few blocks that belong together (a hero, three features, a call
 * to action); a page is a list of parts, the "Start from" choices of a new
 * page. Neither carries text of its own: every label and every placeholder is
 * an i18n key, so a front end in any language and any framework turns the
 * same data into a page with `instantiate`. `READY_PAGE_MESSAGES` holds the
 * English text of every key, the fallback when a front end has no translation.
 *
 * No colour is set anywhere: a ready-made part takes the site's theme
 * (ADR 0077 decision 1), so it reads the same in light and dark.
 */

/**
 * A text placeholder: the i18n key of its text. With `tag`, the text is
 * escaped and wrapped in that HTML element (a `richtext` body); a list of
 * them is joined, so a body is a heading and a paragraph without any HTML in
 * a translation.
 */
export interface TextRef {
  $t: string;
  tag?: 'h1' | 'h2' | 'h3' | 'p' | 'blockquote';
}

/** A content value of a ready-made block: plain data, with text as keys. */
export type ReadyValue =
  | string
  | number
  | boolean
  | null
  | TextRef
  | ReadyValue[]
  | { [key: string]: ReadyValue };

/** A block of a ready-made part: no id (`instantiate` gives one), text as keys. */
export type ReadyBlock = {
  type: string;
  content: { [key: string]: ReadyValue | ReadyBlock[] | undefined; children?: ReadyBlock[] };
  col_span?: number;
  col_span_mobile?: number;
  col_span_desktop?: number;
};

/** Where a part sits in a block library. A closed list (ADR 0077 decision 5). */
export const READY_PART_CATEGORIES = ['header', 'content', 'social', 'action'] as const;
export type ReadyPartCategory = (typeof READY_PART_CATEGORIES)[number];

export interface ReadyPart {
  id: string;
  category: ReadyPartCategory;
  /** i18n key of its name. */
  label: string;
  /** i18n key of one line on what it is for. */
  description: string;
  blocks: ReadyBlock[];
}

export interface ReadyPage {
  id: string;
  /** i18n key of its name. */
  label: string;
  /** i18n key of one line on what it is for. */
  description: string;
  /** The parts it is made of, top to bottom (`ReadyPart.id`). */
  parts: string[];
}

const t = (key: string, tag?: TextRef['tag']): TextRef => (tag ? { $t: key, tag } : { $t: key });

/** Full width on a phone, `span` twelfths from a tablet up. */
const column = (span: number, children: ReadyBlock[]): ReadyBlock => ({
  type: 'container',
  col_span_mobile: 12,
  col_span: span,
  content: { children, gap: 'sm' },
});

const feature = (n: number): ReadyBlock =>
  column(4, [
    { type: 'icon', content: { name: ['rocket', 'shield', 'heart'][n - 1] ?? 'star', size: 32 } },
    {
      type: 'richtext',
      content: {
        content: [
          t(`page.ready.part.features.item${n}.title`, 'h3'),
          t(`page.ready.part.features.item${n}.text`, 'p'),
        ],
      },
    },
  ]);

const member = (n: number): ReadyBlock =>
  column(4, [
    { type: 'image', content: { url: '', alt: t(`page.ready.part.team.member${n}.name`) } },
    {
      type: 'richtext',
      content: {
        content: [
          t(`page.ready.part.team.member${n}.name`, 'h3'),
          t(`page.ready.part.team.member${n}.role`, 'p'),
        ],
      },
    },
  ]);

/** Ready-made parts, in the order a block library lists them. */
export const READY_PARTS: ReadonlyArray<ReadyPart> = [
  {
    id: 'hero',
    category: 'header',
    label: 'page.ready.part.hero.label',
    description: 'page.ready.part.hero.description',
    blocks: [
      {
        type: 'hero',
        content: {
          title: t('page.ready.part.hero.title'),
          subtitle: t('page.ready.part.hero.subtitle'),
          cta_text: t('page.ready.part.hero.cta'),
          cta_url: '/',
          image_url: '',
        },
      },
    ],
  },
  {
    id: 'hero_split',
    category: 'header',
    label: 'page.ready.part.hero_split.label',
    description: 'page.ready.part.hero_split.description',
    blocks: [
      {
        type: 'container',
        content: {
          gap: 'lg',
          children: [
            column(6, [
              {
                type: 'richtext',
                content: {
                  content: [
                    t('page.ready.part.hero_split.title', 'h1'),
                    t('page.ready.part.hero_split.text', 'p'),
                  ],
                },
              },
              {
                type: 'button',
                content: {
                  label: t('page.ready.part.hero_split.cta'),
                  href: '/',
                  variant: 'primary',
                },
              },
            ]),
            column(6, [
              {
                type: 'image',
                content: { url: '', alt: t('page.ready.part.hero_split.image_alt') },
              },
            ]),
          ],
        },
      },
    ],
  },
  {
    id: 'page_header',
    category: 'header',
    label: 'page.ready.part.page_header.label',
    description: 'page.ready.part.page_header.description',
    blocks: [
      {
        type: 'richtext',
        content: {
          content: [
            t('page.ready.part.page_header.title', 'h1'),
            t('page.ready.part.page_header.text', 'p'),
          ],
        },
      },
    ],
  },
  {
    id: 'text',
    category: 'content',
    label: 'page.ready.part.text.label',
    description: 'page.ready.part.text.description',
    blocks: [
      {
        type: 'richtext',
        content: {
          content: [t('page.ready.part.text.title', 'h2'), t('page.ready.part.text.body', 'p')],
        },
      },
    ],
  },
  {
    id: 'features',
    category: 'content',
    label: 'page.ready.part.features.label',
    description: 'page.ready.part.features.description',
    blocks: [
      {
        type: 'richtext',
        content: { content: [t('page.ready.part.features.title', 'h2')] },
      },
      { type: 'container', content: { gap: 'lg', children: [feature(1), feature(2), feature(3)] } },
    ],
  },
  {
    id: 'stats',
    category: 'content',
    label: 'page.ready.part.stats.label',
    description: 'page.ready.part.stats.description',
    blocks: [
      {
        type: 'stats',
        content: {
          columns: 3,
          items: [1, 2, 3].map((n) => ({
            value: t(`page.ready.part.stats.item${n}.value`),
            label: t(`page.ready.part.stats.item${n}.label`),
          })),
        },
      },
    ],
  },
  {
    id: 'faq',
    category: 'content',
    label: 'page.ready.part.faq.label',
    description: 'page.ready.part.faq.description',
    blocks: [
      { type: 'richtext', content: { content: [t('page.ready.part.faq.title', 'h2')] } },
      {
        type: 'accordion',
        content: {
          open_first: true,
          // A title is drawn as text; an answer is a panel's HTML, so it is tagged.
          items: [1, 2, 3].map((n) => ({
            title: t(`page.ready.part.faq.item${n}.question`),
            content: [t(`page.ready.part.faq.item${n}.answer`, 'p')],
          })),
        },
      },
    ],
  },
  {
    id: 'team',
    category: 'social',
    label: 'page.ready.part.team.label',
    description: 'page.ready.part.team.description',
    blocks: [
      { type: 'richtext', content: { content: [t('page.ready.part.team.title', 'h2')] } },
      { type: 'container', content: { gap: 'lg', children: [member(1), member(2), member(3)] } },
    ],
  },
  {
    id: 'testimonial',
    category: 'social',
    label: 'page.ready.part.testimonial.label',
    description: 'page.ready.part.testimonial.description',
    blocks: [
      {
        type: 'richtext',
        content: {
          content: [
            t('page.ready.part.testimonial.quote', 'blockquote'),
            t('page.ready.part.testimonial.author', 'p'),
          ],
        },
      },
    ],
  },
  {
    id: 'contact',
    category: 'action',
    label: 'page.ready.part.contact.label',
    description: 'page.ready.part.contact.description',
    blocks: [
      {
        type: 'container',
        content: {
          gap: 'lg',
          children: [
            column(6, [
              {
                type: 'richtext',
                content: {
                  content: [
                    t('page.ready.part.contact.title', 'h2'),
                    t('page.ready.part.contact.address', 'p'),
                    t('page.ready.part.contact.email', 'p'),
                  ],
                },
              },
            ]),
            column(6, [
              {
                type: 'button',
                content: {
                  label: t('page.ready.part.contact.cta'),
                  href: 'mailto:',
                  variant: 'primary',
                },
              },
            ]),
          ],
        },
      },
    ],
  },
  {
    id: 'cta',
    category: 'action',
    label: 'page.ready.part.cta.label',
    description: 'page.ready.part.cta.description',
    blocks: [
      {
        type: 'cta',
        content: {
          heading: t('page.ready.part.cta.heading'),
          text: t('page.ready.part.cta.text'),
          button_text: t('page.ready.part.cta.button'),
          button_url: '/',
          variant: 'primary',
        },
      },
    ],
  },
];

/** The "Start from" choices of a new page (ADR 0077 decision 5), in that order. */
export const READY_PAGES: ReadonlyArray<ReadyPage> = [
  {
    id: 'home',
    label: 'page.ready.page.home.label',
    description: 'page.ready.page.home.description',
    parts: ['hero', 'features', 'stats', 'testimonial', 'cta'],
  },
  {
    id: 'about',
    label: 'page.ready.page.about.label',
    description: 'page.ready.page.about.description',
    parts: ['page_header', 'text', 'team', 'cta'],
  },
  {
    id: 'services',
    label: 'page.ready.page.services.label',
    description: 'page.ready.page.services.description',
    parts: ['page_header', 'features', 'testimonial', 'contact'],
  },
  {
    id: 'contact',
    label: 'page.ready.page.contact.label',
    description: 'page.ready.page.contact.description',
    parts: ['page_header', 'contact'],
  },
  {
    id: 'landing',
    label: 'page.ready.page.landing.label',
    description: 'page.ready.page.landing.description',
    parts: ['hero_split', 'features', 'stats', 'testimonial', 'cta'],
  },
];

/** The English text of every key the ready-made parts and pages use. */
export const READY_PAGE_MESSAGES: Readonly<Record<string, string>> = {
  'page.ready.category.header': 'Headers',
  'page.ready.category.content': 'Content',
  'page.ready.category.social': 'People and trust',
  'page.ready.category.action': 'Calls to action',

  'page.ready.part.hero.label': 'Hero',
  'page.ready.part.hero.description': 'A large title, a line of text and a button',
  'page.ready.part.hero.title': 'A clear headline for what you offer',
  'page.ready.part.hero.subtitle': 'One sentence on who it is for and why it helps.',
  'page.ready.part.hero.cta': 'Get started',

  'page.ready.part.hero_split.label': 'Hero with image',
  'page.ready.part.hero_split.description': 'Title and button on one side, an image on the other',
  'page.ready.part.hero_split.title': 'Say what you do in a few words',
  'page.ready.part.hero_split.text':
    'Add a short paragraph that explains the offer and the next step.',
  'page.ready.part.hero_split.cta': 'Learn more',
  'page.ready.part.hero_split.image_alt': 'Picture of the product',

  'page.ready.part.page_header.label': 'Page header',
  'page.ready.part.page_header.description': 'The page title and an introduction',
  'page.ready.part.page_header.title': 'Page title',
  'page.ready.part.page_header.text': 'An introduction of one or two sentences to this page.',

  'page.ready.part.text.label': 'Text section',
  'page.ready.part.text.description': 'A heading and a paragraph',
  'page.ready.part.text.title': 'Section heading',
  'page.ready.part.text.body':
    'Write a few sentences here. Click any text on the page to change it.',

  'page.ready.part.features.label': 'Three features',
  'page.ready.part.features.description': 'Three columns, each with an icon, a title and a line',
  'page.ready.part.features.title': 'Why choose us',
  'page.ready.part.features.item1.title': 'First benefit',
  'page.ready.part.features.item1.text': 'A sentence on what this gives your visitor.',
  'page.ready.part.features.item2.title': 'Second benefit',
  'page.ready.part.features.item2.text': 'A sentence on what this gives your visitor.',
  'page.ready.part.features.item3.title': 'Third benefit',
  'page.ready.part.features.item3.text': 'A sentence on what this gives your visitor.',

  'page.ready.part.stats.label': 'Numbers',
  'page.ready.part.stats.description': 'Three key figures side by side',
  'page.ready.part.stats.item1.value': '10+',
  'page.ready.part.stats.item1.label': 'Years of experience',
  'page.ready.part.stats.item2.value': '500+',
  'page.ready.part.stats.item2.label': 'Happy customers',
  'page.ready.part.stats.item3.value': '24/7',
  'page.ready.part.stats.item3.label': 'Support',

  'page.ready.part.faq.label': 'Questions and answers',
  'page.ready.part.faq.description': 'Common questions that open one at a time',
  'page.ready.part.faq.title': 'Frequently asked questions',
  'page.ready.part.faq.item1.question': 'How do I get started?',
  'page.ready.part.faq.item1.answer': 'Tell the visitor the first step and how long it takes.',
  'page.ready.part.faq.item2.question': 'What does it cost?',
  'page.ready.part.faq.item2.answer': 'Give the price, or say where to find it.',
  'page.ready.part.faq.item3.question': 'How can I reach you?',
  'page.ready.part.faq.item3.answer': 'Say how to contact you and when you answer.',

  'page.ready.part.team.label': 'Team',
  'page.ready.part.team.description': 'Three people with a photo, a name and a role',
  'page.ready.part.team.title': 'Meet the team',
  'page.ready.part.team.member1.name': 'First person',
  'page.ready.part.team.member1.role': 'Their role',
  'page.ready.part.team.member2.name': 'Second person',
  'page.ready.part.team.member2.role': 'Their role',
  'page.ready.part.team.member3.name': 'Third person',
  'page.ready.part.team.member3.role': 'Their role',

  'page.ready.part.testimonial.label': 'Testimonial',
  'page.ready.part.testimonial.description': 'A quote from a customer',
  'page.ready.part.testimonial.quote': 'A short quote from a happy customer goes here.',
  'page.ready.part.testimonial.author': 'Customer name, company',

  'page.ready.part.contact.label': 'Contact details',
  'page.ready.part.contact.description': 'Address, email and a button to write to you',
  'page.ready.part.contact.title': 'Get in touch',
  'page.ready.part.contact.address': 'Street and number, city',
  'page.ready.part.contact.email': 'hello@example.com',
  'page.ready.part.contact.cta': 'Send us an email',

  'page.ready.part.cta.label': 'Call to action',
  'page.ready.part.cta.description': 'A heading, a line and one button',
  'page.ready.part.cta.heading': 'Ready to start?',
  'page.ready.part.cta.text': 'Tell the visitor what happens when they click.',
  'page.ready.part.cta.button': 'Contact us',

  'page.ready.page.home.label': 'Home',
  'page.ready.page.home.description':
    'A hero, features, numbers, a testimonial and a call to action',
  'page.ready.page.about.label': 'About',
  'page.ready.page.about.description': 'Your story and your team',
  'page.ready.page.services.label': 'Services',
  'page.ready.page.services.description': 'What you offer and how to reach you',
  'page.ready.page.contact.label': 'Contact',
  'page.ready.page.contact.description': 'Where and how to reach you',
  'page.ready.page.landing.label': 'Landing',
  'page.ready.page.landing.description': 'One offer, with an image, numbers and a call to action',
};

// ── Turning data into blocks ─────────────────────────────────────────────────

export interface InstantiateOptions {
  /**
   * The text of a key in the reader's language. Return `undefined` for a key
   * the front end has no translation of: the English text is used.
   */
  translate?: (key: string) => string | undefined;
  /** A new block id. Default `crypto.randomUUID()`. */
  newId?: () => string;
}

function isTextRef(v: unknown): v is TextRef {
  return typeof v === 'object' && v !== null && typeof (v as TextRef).$t === 'string';
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolve(value: ReadyValue, text: (key: string) => string): unknown {
  if (isTextRef(value)) {
    const s = text(value.$t);
    return value.tag ? `<${value.tag}>${escapeHtml(s)}</${value.tag}>` : s;
  }
  if (Array.isArray(value)) {
    // A list of tagged text is one HTML body; any other list stays a list.
    if (value.length > 0 && value.every((v) => isTextRef(v) && v.tag)) {
      return value.map((v) => resolve(v, text)).join('');
    }
    return value.map((v) => resolve(v, text));
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolve(v, text);
    return out;
  }
  return value;
}

function build(block: ReadyBlock, text: (key: string) => string, newId: () => string): Block {
  const { children, ...rest } = block.content;
  const content = resolve(rest as ReadyValue, text) as BlockContent;
  if (children) content.children = children.map((c) => build(c, text, newId));
  const out: Block = { id: newId(), type: block.type, content };
  for (const key of ['col_span', 'col_span_mobile', 'col_span_desktop'] as const) {
    if (block[key] !== undefined) out[key] = block[key];
  }
  return out;
}

/**
 * Turn ready-made blocks into page blocks: every block gets a new id (so the
 * same part dropped twice never shares one), every key becomes text in the
 * reader's language (English when `translate` has none, the key itself when
 * even English has none). The result is a fresh tree the caller owns.
 */
export function instantiate(
  blocks: ReadonlyArray<ReadyBlock>,
  options: InstantiateOptions = {},
): Block[] {
  const newId = options.newId ?? (() => crypto.randomUUID());
  const text = (key: string): string => options.translate?.(key) ?? READY_PAGE_MESSAGES[key] ?? key;
  return blocks.map((b) => build(b, text, newId));
}

/** A ready-made part by id, or undefined. */
export function readyPart(id: string): ReadyPart | undefined {
  return READY_PARTS.find((p) => p.id === id);
}

/** A ready-made page by id, or undefined. */
export function readyPage(id: string): ReadyPage | undefined {
  return READY_PAGES.find((p) => p.id === id);
}

/** The blocks of a ready-made page: its parts in order, instantiated. Empty for an unknown id. */
export function instantiatePage(id: string, options: InstantiateOptions = {}): Block[] {
  const page = readyPage(id);
  if (!page) return [];
  return page.parts.flatMap((p) => instantiate(readyPart(p)?.blocks ?? [], options));
}
