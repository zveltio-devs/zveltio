/**
 * Text typed on the canvas (ADR 0077 decision 5, slice g).
 *
 * The canvas draws a block with the kit's own `PageBlock`, the component the
 * published page mounts, and the editor must not draw a second, editable copy
 * of it: that copy would drift from what a visitor sees, which is the defect
 * ADR 0077 removed. So editing happens on the real drawing. The block is drawn
 * once with each text field replaced by a marker no author types; every text
 * node that reads exactly a marker is where that field landed, and it becomes
 * an editable element holding the field's real value. A field the kit does not
 * draw as a text of its own (a counter's number, glued to its prefix) finds no
 * node and stays a panel field.
 *
 * Which fields are text is the editor's list below, by stored block type.
 * Fields are paths into `block.content`: `title`, or `items.2.label` for one
 * item of a list.
 */
import type { Block } from './builder-types.js';

export interface InlineField {
  /** Path into `block.content`, segments joined by dots. */
  path: string;
  /** HTML (typed as rich text and sanitised on the way out) or plain text. */
  rich: boolean;
}

type Spec = { key: string; rich?: boolean };

/** Top-level text fields by block type. */
const FIELDS: Record<string, Spec[]> = {
  hero: [{ key: 'title' }, { key: 'subtitle' }, { key: 'cta_text' }],
  richtext: [{ key: 'content', rich: true }],
  cta: [{ key: 'heading' }, { key: 'text' }, { key: 'button_text' }],
  icon_box: [{ key: 'title' }, { key: 'text' }],
  counter: [{ key: 'label' }],
  countdown: [{ key: 'label' }],
  image: [{ key: 'caption' }],
  icon: [{ key: 'label' }],
  button: [{ key: 'label' }],
};

/** Text fields of each entry of `content.items`, by block type. */
const ITEM_FIELDS: Record<string, Spec[]> = {
  stats: [{ key: 'value' }, { key: 'label' }],
  tabs: [{ key: 'title' }, { key: 'content', rich: true }],
  accordion: [{ key: 'title' }, { key: 'content', rich: true }],
};

/** The text fields of one block, in the order they are drawn. */
export function inlineFields(block: Block): InlineField[] {
  const own = (FIELDS[block.type] ?? []).map((f) => ({ path: f.key, rich: f.rich === true }));
  const per = ITEM_FIELDS[block.type];
  const items = block.content?.items;
  if (!per || !Array.isArray(items)) return own;
  return [
    ...own,
    ...items.flatMap((item, i) =>
      item && typeof item === 'object'
        ? per.map((f) => ({ path: `items.${i}.${f.key}`, rich: f.rich === true }))
        : [],
    ),
  ];
}

/** True when the block has text the author can type on the canvas. */
export function hasInlineText(block: Block): boolean {
  return inlineFields(block).length > 0;
}

/** The value at `path`, as text; anything not a string or number reads as empty. */
export function readPath(content: unknown, path: string): string {
  let at: unknown = content;
  for (const seg of path.split('.')) {
    if (at == null || typeof at !== 'object') return '';
    at = (at as Record<string, unknown>)[seg];
  }
  return typeof at === 'string' ? at : typeof at === 'number' ? String(at) : '';
}

/** A copy of `content` with `value` at `path`; arrays stay arrays. */
export function writePath(
  content: Record<string, unknown>,
  path: string,
  value: string,
): Record<string, unknown> {
  const root = copy(content) as Record<string, unknown>;
  const segs = path.split('.');
  let at: Record<string, unknown> = root;
  for (const seg of segs.slice(0, -1)) {
    const next = at[seg];
    if (next == null || typeof next !== 'object') return root;
    at = next as Record<string, unknown>;
  }
  at[segs[segs.length - 1]!] = value;
  return root;
}

/**
 * A deep copy of stored content (JSON data). Not `structuredClone`: the
 * editor's blocks are Svelte state proxies, which it refuses to clone.
 */
function copy(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(copy);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)]));
  }
  return v;
}

/**
 * The block as it is drawn for editing: each text field holds its marker.
 * `markers` maps a marker back to its field. The nonce keeps markers from
 * colliding with anything an author wrote.
 */
export function markBlock(
  block: Block,
  nonce: string,
): { block: Block; markers: Map<string, InlineField> } {
  const markers = new Map<string, InlineField>();
  let content = (block.content ?? {}) as Record<string, unknown>;
  inlineFields(block).forEach((field, i) => {
    const marker = `zvinline${nonce}x${i}`;
    markers.set(marker, field);
    content = writePath(content, field.path, marker);
  });
  return { block: { ...block, content }, markers };
}

/**
 * The block with the typed values written in, or null when nothing changed.
 * `typed` maps a field path to what the author left in it.
 */
export function applyTyped(block: Block, typed: Map<string, string>): Block | null {
  const before = (block.content ?? {}) as Record<string, unknown>;
  let content = before;
  for (const [path, value] of typed) {
    if (readPath(before, path) === value) continue;
    content = writePath(content, path, value);
  }
  return content === before ? null : { ...block, content };
}

/** One field made editable on the canvas. */
export interface MountedField {
  field: InlineField;
  el: HTMLElement;
  /** The stored value, and the element's markup right after it was drawn. */
  value: string;
  drawn: string;
}

/**
 * Turns every text node under `root` that reads exactly a marker into an
 * editable element holding the field's value. `html` cleans a rich field
 * before it is drawn; `placeholder` is what an empty field shows.
 */
export function mountFields(
  root: HTMLElement,
  markers: Map<string, InlineField>,
  values: (field: InlineField) => string,
  html: (raw: string) => string,
  placeholder: string,
): MountedField[] {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const hits: Array<{ node: Text; field: InlineField }> = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const field = markers.get((n as Text).data.trim());
    if (field) hits.push({ node: n as Text, field });
  }
  return hits.map(({ node, field }) => {
    const el = doc.createElement(field.rich ? 'div' : 'span');
    el.dataset.inlineField = field.path;
    el.dataset.placeholder = placeholder;
    el.setAttribute('role', 'textbox');
    if (field.rich) el.setAttribute('aria-multiline', 'true');
    el.setAttribute('aria-placeholder', placeholder);
    // `plaintext-only` keeps a plain field from collecting pasted markup.
    el.setAttribute('contenteditable', field.rich ? 'true' : 'plaintext-only');
    el.spellcheck = true;
    const value = values(field);
    if (field.rich) el.innerHTML = html(value);
    else el.textContent = value;
    node.replaceWith(el);
    return { field, el, value, drawn: el.innerHTML };
  });
}

/**
 * What the author left in each mounted field: plain text, or cleaned HTML. A
 * field nobody touched keeps its stored value, so opening and leaving a block
 * never rewrites HTML the sanitiser would only have reformatted.
 */
export function readFields(
  fields: MountedField[],
  html: (raw: string) => string,
): Map<string, string> {
  const typed = new Map<string, string>();
  for (const { field, el, value, drawn } of fields) {
    if (el.innerHTML === drawn) typed.set(field.path, value);
    else if (field.rich) typed.set(field.path, html(el.innerHTML));
    else typed.set(field.path, (el.textContent ?? '').replace(/\n+$/, ''));
  }
  return typed;
}
