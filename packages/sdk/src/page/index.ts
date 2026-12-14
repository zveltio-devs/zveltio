/**
 * Pages as data (ADR 0077 decision 2): the block vocabulary, the block shape,
 * the breakpoint keys, the tree operations and the structural check that the
 * page editor, the public renderer and the extension's `publish` share. Pure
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
