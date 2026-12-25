/**
 * Ready-made parts and "Start from" pages in the editor (ADR 0077 decision 5,
 * slice f). The data lives in `@zveltio/sdk/page`; this file only turns its
 * i18n keys into the host's text and drops the result into the tree.
 */
import {
  type Block,
  insertAt,
  instantiate,
  instantiatePage,
  READY_PAGE_MESSAGES,
  readyPart,
} from '@zveltio/sdk/page';
import type { PageBuilderMessages } from '../host.js';
import type { LibraryBlock } from './builder-types.js';

/** The drag type of a ready-made part from the library; its value is the part id. */
export const READY_PART_DRAG = 'text/ready-part';

/**
 * The text of a ready-made key in the host's language: the host's message when
 * it has one, else the SDK's English. Never throws on a key the host lacks.
 */
export function readyText(m: PageBuilderMessages): (key: string) => string {
  return (key) => {
    const fn = m[key];
    return typeof fn === 'function' ? fn() : (READY_PAGE_MESSAGES[key] ?? key);
  };
}

/** A new block of the library: its own content, with a fresh id, in the host's language. */
export function newBlock(item: LibraryBlock, m: PageBuilderMessages): Block {
  const [block] = instantiate([{ type: item.type, content: item.defaultContent }], {
    translate: readyText(m),
  });
  return { ...block!, style: {} };
}

/** The blocks of a ready-made part with fresh ids, in the host's language. */
export function partBlocks(id: string, m: PageBuilderMessages): Block[] {
  const part = readyPart(id);
  return part ? instantiate(part.blocks, { translate: readyText(m) }) : [];
}

/** The blocks of a "Start from" page with fresh ids, in the host's language. */
export function pageBlocks(id: string, m: PageBuilderMessages): Block[] {
  return instantiatePage(id, { translate: readyText(m) });
}

/** `tree` with `added` inserted in order at `index` of `parentId` (null: the page). */
export function insertAll(
  tree: Block[],
  parentId: string | null,
  index: number,
  added: Block[],
): Block[] {
  let next = tree;
  added.forEach((b, i) => {
    next = insertAt(next, parentId, index + i, b);
  });
  return next;
}
