/**
 * Reusable sections in the editor (ADR 0078 slice d): a section saved once
 * (`page_sections`) and placed on many pages by reference. Pure, so the tree
 * changes are tested without a DOM.
 */
import {
  type Block,
  BREAKPOINTS,
  CONTAINER_TYPE,
  SECTION_TYPE,
  ensureIds,
  parentIdOf,
  findById,
  sectionIds,
  spanKey,
  takesChildren,
} from '@zveltio/sdk/page';

/** The drag type of a section from the library; its value is the section id. */
export const SECTION_DRAG = 'text/section-id';

/** A `page_sections` row as the editor holds it. */
export interface SectionRow {
  id: string;
  name: string;
  blocks: Block[];
}

/** A `page_sections` row from the data API; `null` without an id. */
export function sectionRow(raw: unknown): SectionRow | null {
  const r = (raw ?? {}) as { id?: unknown; name?: unknown; blocks?: unknown };
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    name: typeof r.name === 'string' ? r.name : '',
    blocks: ensureIds(Array.isArray(r.blocks) ? (r.blocks as Block[]) : []),
  };
}

/** The sections by id, as `resolveSections` takes them. */
export function sectionMap(sections: readonly SectionRow[]): Record<string, Block[]> {
  return Object.fromEntries(sections.map((s) => [s.id, s.blocks]));
}

/** A block that shows a section, as a page or a layout holds it. */
export function sectionBlock(sectionId: string): Block {
  return { id: crypto.randomUUID(), type: SECTION_TYPE, content: { section_id: sectionId } };
}

/** A block's widths, which stay with its place on the page when it becomes a section or stops being one. */
function widths(block: Block): Partial<Block> {
  return Object.fromEntries(
    BREAKPOINTS.map(spanKey).flatMap((k) => (block[k] === undefined ? [] : [[k, block[k]]])),
  );
}

/**
 * Whether a block may be saved as a section: not one that is or holds a
 * section, and not a data block's item template, whose slot is one block that
 * is drawn for every record.
 */
export function canBeSection(tree: Block[], block: Block): boolean {
  if (block.type === SECTION_TYPE || sectionIds([block]).length > 0) return false;
  const parent = parentIdOf(tree, block.id);
  return parent === null || (parent !== undefined && takesChildren(findById(tree, parent)));
}

/** The block a section starts from: `block` without its width on the page. */
export function asSection(block: Block): Block[] {
  const own: Block = { ...block };
  for (const k of BREAKPOINTS.map(spanKey)) delete own[k];
  return [own];
}

/** `block` replaced, in its place and width, by a reference to the section. */
export function toReference(block: Block, sectionId: string): Block {
  return { ...sectionBlock(sectionId), ...widths(block) };
}

/** A section reference replaced by a copy of its blocks, no longer tied to the section. */
export function detached(block: Block, section: SectionRow): Block {
  const copy = (list: Block[]): Block[] =>
    list.map((b) => {
      const content = { ...b.content };
      if (Array.isArray(content.children)) content.children = copy(content.children);
      if (content.item_template) content.item_template = copy([content.item_template as Block])[0];
      return { ...b, id: crypto.randomUUID(), content };
    });
  return {
    id: crypto.randomUUID(),
    type: CONTAINER_TYPE,
    content: { children: copy(section.blocks), gap: 'md' },
    ...widths(block),
  };
}
