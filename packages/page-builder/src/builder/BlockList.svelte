<script lang="ts">
/**
 * One level of the block tree, and — for a container — the levels beneath it.
 *
 * This was the body of `Canvas.svelte`, written when a page was a flat array:
 * every operation was an index, and the drop zone before block `i` was just
 * `i`. With containers an index means nothing on its own, so a position is now
 * a PAIR — the container it belongs to (or null for the page itself) and the
 * index inside it — and every mutation goes through the page model's tree
 * operations (`@zveltio/sdk/page`), which work by id.
 *
 * The component renders itself for a container's children. Recursion is safe
 * because only `container` recurses and `moveTo` refuses to place a container
 * inside its own subtree, which is the move that would otherwise build a cycle
 * and hang the editor.
 */
import { useHost } from '../host.js';
import type { Block } from '../lib/builder-types.js';
import { LIBRARY, word } from '../lib/builder-types.js';
import { insertAll, partBlocks, READY_PART_DRAG } from '../lib/ready.js';
import {
  childrenOf,
  findById,
  insertAt,
  isContainer,
  moveTo,
  nudge,
  patchById,
  removeById,
  spanKey,
  type Breakpoint,
} from '@zveltio/sdk/page';
import PageBlock from '@zveltio/ui/blocks/PageBlock.svelte';
import { styleStr } from '../lib/block-style.js';
import { safeHtml } from '../lib/sanitize.js';
import { applyTyped, hasInlineText } from '../lib/inline.js';
import InlineBlock from './InlineBlock.svelte';
import Self from './BlockList.svelte';
import { GripVertical, ChevronUp, ChevronDown, X } from '@lucide/svelte';

const { m } = useHost();

let {
  /** The blocks at THIS level. */
  blocks,
  /** The container holding them, or null at the page's top level. */
  parentId = null,
  /** The whole page — every mutation is computed against the full tree. */
  tree,
  selectedId,
  dragState,
  inline = $bindable(),
  device = 'tablet',
  icons = {},
  onChange,
  onSelect,
}: {
  blocks: Block[];
  parentId?: string | null;
  tree: Block[];
  selectedId: string | null;
  dragState: { active: boolean; zone: { parentId: string | null; index: number } | null };
  /**
   * The block whose text is being typed on the canvas, shared by every level
   * like `dragState`, and where the author double-clicked.
   */
  inline: { id: string | null; point: { x: number; y: number } | null };
  /** Which size the canvas is previewing — blocks are drawn at that width. */
  device?: Breakpoint;
  /** Icon name to SVG path; an icon block whose name has none is a placeholder. */
  icons?: Record<string, string>;
  onChange: (t: Block[]) => void;
  onSelect: (id: string) => void;
} = $props();

const GAP: Record<string, string> = { none: 'gap-0', sm: 'gap-2', md: 'gap-4', lg: 'gap-8' };

/** Tailwind needs whole class names; `col-span-${n}` is never generated. */
const SPAN: Record<number, string> = {
  1: 'col-span-1',
  2: 'col-span-2',
  3: 'col-span-3',
  4: 'col-span-4',
  5: 'col-span-5',
  6: 'col-span-6',
  7: 'col-span-7',
  8: 'col-span-8',
  9: 'col-span-9',
  10: 'col-span-10',
  11: 'col-span-11',
  12: 'col-span-12',
};

/**
 * The width to DRAW at, for the size being previewed.
 *
 * Falls back the way the published page falls back — desktop to tablet, tablet
 * to the phone default — so switching device in the editor shows what a
 * visitor on that device would actually see, including inherited widths.
 */
function spanClass(block: Block): string {
  const at = (bp: Breakpoint) => Number(block[spanKey(bp)]);
  const chain =
    device === 'desktop'
      ? [at('desktop'), at('tablet')]
      : device === 'tablet'
        ? [at('tablet')]
        : [at('base'), 12];
  const n = chain.find((v) => SPAN[v]) ?? 12;
  return SPAN[n];
}

/** Opens a leaf's text for typing on the canvas (ADR 0077 slice g). */
function startTyping(block: Block, point: { x: number; y: number } | null) {
  onSelect(block.id);
  inline.point = point;
  inline.id = block.id;
}

function commitTyped(block: Block, typed: Map<string, string>) {
  // A block deleted while its text had the caret has nothing left to write to.
  if (!findById(tree, block.id)) return;
  const next = applyTyped(block, typed);
  if (next) onChange(patchById(tree, block.id, () => next));
}

function isZone(index: number): boolean {
  return dragState.zone?.parentId === parentId && dragState.zone?.index === index;
}

function onZoneDragOver(e: DragEvent, index: number) {
  e.preventDefault();
  e.stopPropagation();
  dragState.active = true;
  dragState.zone = { parentId, index };
}

function onHandleDragStart(e: DragEvent, id: string) {
  e.dataTransfer!.setData('text/block-id', id);
  e.dataTransfer!.effectAllowed = 'move';
  dragState.active = true;
  e.stopPropagation();
}

function onDrop(e: DragEvent, index: number) {
  e.preventDefault();
  e.stopPropagation();
  dragState.zone = null;
  dragState.active = false;

  const fromType = e.dataTransfer!.getData('text/block-type');
  const fromId = e.dataTransfer!.getData('text/block-id');
  const fromPart = e.dataTransfer!.getData(READY_PART_DRAG);

  if (fromPart) {
    const added = partBlocks(fromPart, m);
    if (!added.length) return;
    onChange(insertAll(tree, parentId, index, added));
    onSelect(added[0]!.id);
  } else if (fromType) {
    const lib = LIBRARY.find((b) => b.type === fromType);
    if (!lib) return;
    const nb: Block = {
      id: crypto.randomUUID(),
      type: lib.type,
      content: structuredClone(lib.defaultContent),
      style: {},
      col_span: 12,
    };
    onChange(insertAt(tree, parentId, index, nb));
    onSelect(nb.id);
  } else if (fromId) {
    // `moveTo` removes first and then inserts, so the index means the same
    // thing whether the block came from above, below, or another container.
    onChange(moveTo(tree, fromId, parentId, index));
  }
}
</script>

{#snippet dropZone(index: number)}
  {#if dragState.active}
    <div
      class="col-span-12 rounded-full transition-[background-color,height] duration-150
        {isZone(index) ? 'h-8 bg-primary/15 border-2 border-dashed border-primary my-1' : 'h-1.5'}"
      ondragover={(e) => onZoneDragOver(e, index)}
      ondrop={(e) => onDrop(e, index)}
      role="region"
      aria-label={m['pageBuilder.dropPosition']()}
    ></div>
  {/if}
{/snippet}

<!--
  What the canvas shows where the published page shows nothing (an image with
  no source yet, a video, an icon, a data block, empty text), so the author
  still sees and can pick the block.
-->
{#snippet placeholder(block: Block)}
  {const c = $derived(block.content ?? {})}
  <div class="flex items-center justify-center gap-2 min-h-12 px-3 py-4 rounded-box bg-base-200
    text-base-content/65 text-xs font-mono" data-testid="block-placeholder">
    {#if block.type === 'video'}
      <span class="truncate max-w-full" data-testid="video-url">{String(c.url ?? '') || m['pageBuilder.videoLabel']()}</span>
    {:else if block.type === 'icon'}
      <span>{String(c.name ?? '') || 'star'}</span>{#if c.label}<span class="font-sans">{String(c.label)}</span>{/if}
    {:else if block.type === 'collection_list'}
      <span>{String(c.collection ?? '') || '—'}</span>
      {#if !Array.isArray(c.fields) || c.fields.length === 0}<span class="italic font-sans">{m['pageBuilder.configFields']()}</span>{/if}
    {:else if block.type === 'richtext' || block.type === 'text'}
      <span class="font-sans">{m['pageBuilder.richTextPh']()}</span>
    {:else}
      <span>{word(m, 'block', block.type)}</span>
    {/if}
  </div>
{/snippet}

{#each blocks as block, i (block.id)}
  {@render dropZone(i)}

  <div
    class="group/blk relative rounded-xl transition-[background-color,box-shadow] duration-100 cursor-pointer
      {spanClass(block)}
      {selectedId === block.id
        ? 'ring-2 ring-primary shadow-lg shadow-primary/10'
        : 'hover:ring-2 hover:ring-base-300'}"
    onclick={(e) => { e.stopPropagation(); onSelect(block.id); }}
    ondblclick={(e) => {
      if (isContainer(block) || !hasInlineText(block) || inline.id === block.id) return;
      e.stopPropagation();
      startTyping(block, { x: e.clientX, y: e.clientY });
    }}
    role="button"
    tabindex="0"
    title={selectedId === block.id && !isContainer(block) && hasInlineText(block)
      ? m['pageBuilder.inlineHint']()
      : undefined}
    onkeydown={(e) => {
      // Stopped like the click: unstopped, the container around a nested block
      // hears the same Enter and selects itself instead.
      if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
      e.stopPropagation();
      // Enter on the selected block opens its text, as a double-click does.
      if (selectedId === block.id && !isContainer(block) && hasInlineText(block)) {
        startTyping(block, null);
      } else onSelect(block.id);
    }}
  >
    <!-- Controls, on hover or when selected -->
    <div class="absolute -top-3.5 right-2 z-20 flex items-center gap-0.5
      bg-base-100 border border-base-300 rounded-lg px-1 py-0.5 shadow-sm
      opacity-0 group-hover/blk:opacity-100 transition-opacity
      {selectedId === block.id ? '!opacity-100' : ''}">
      <span class="text-[9px] text-base-content/65 px-1 border-r border-base-300 mr-0.5">{word(m, 'block', block.type)}</span>
      <button class="btn btn-ghost btn-xs p-0.5 h-5 min-h-0" title={m['pageBuilder.moveUp']()}
        onclick={(e) => { e.stopPropagation(); onChange(nudge(tree, block.id, -1)); }}
        disabled={i === 0}><ChevronUp size={11} /></button>
      <button class="btn btn-ghost btn-xs p-0.5 h-5 min-h-0" title={m['pageBuilder.moveDown']()}
        onclick={(e) => { e.stopPropagation(); onChange(nudge(tree, block.id, 1)); }}
        disabled={i === blocks.length - 1}><ChevronDown size={11} /></button>
      <button class="btn btn-ghost btn-xs p-0.5 h-5 min-h-0 text-error" title={m['pageBuilder.deleteBlock']()}
        onclick={(e) => { e.stopPropagation(); onChange(removeById(tree, block.id)); }}
      ><X size={11} /></button>
    </div>

    <div
      class="absolute -left-5 top-1/2 -translate-y-1/2 z-10 cursor-grab active:cursor-grabbing
        opacity-0 group-hover/blk:opacity-40 hover:!opacity-80 transition-opacity text-base-content"
      draggable="true"
      ondragstart={(e) => onHandleDragStart(e, block.id)}
      ondragend={() => { dragState.zone = null; dragState.active = false; }}
      role="button"
      tabindex="-1"
      aria-label={m['pageBuilder.dragReorder']()}
    ><GripVertical size={15} /></div>

    {#if isContainer(block)}
      <!--
        A container is drawn as its contents, not as a preview of them. Its own
        dashed outline is the only chrome, so what the author sees inside is the
        same grid the published page uses.

        A data block in `template` mode nests the same way — `childrenOf` returns
        its item template — so it gets the same editable slot, with a label
        saying what the one block inside actually means.
      -->
      {#if block.type === 'collection_list'}
        <p class="text-[10px] font-mono uppercase tracking-widest text-base-content/65 px-1 pb-1">
          {m['pageBuilder.repeatsFor']()} {block.content?.collection || '—'}
        </p>
      {/if}
      <div class="rounded-xl border border-dashed border-base-300/80 p-3 min-h-[5rem]
        grid grid-cols-12 items-start {GAP[String(block.content?.gap ?? 'md')] ?? GAP.md}">
        <Self
          blocks={childrenOf(block)}
          parentId={block.id}
          {tree}
          {selectedId}
          {dragState}
          bind:inline
          {device}
          {icons}
          {onChange}
          {onSelect}
        />
        {#if childrenOf(block).length === 0 && !dragState.active}
          <p class="col-span-12 text-center text-xs text-base-content/55 py-6 select-none">
            {m['pageBuilder.emptyContainer']()}
          </p>
        {/if}
      </div>
    {:else if inline.id === block.id}
      <div class="w-full overflow-hidden" style={styleStr(block.style)}>
        <InlineBlock
          {block}
          {icons}
          point={inline.point}
          onCommit={(typed) => commitTyped(block, typed)}
          onDone={() => {
            if (inline.id === block.id) inline.id = null;
          }}
        />
      </div>
    {:else}
      <!--
        The kit's own blocks, the ones the published page mounts (ADR 0077
        decision 3). Inert: a link in a block must not navigate away from the
        editor, and a click anywhere on it selects the block around it. No
        video player: Studio frames no other page (its CSP has no frame-src).
      -->
      <div class="w-full overflow-hidden pointer-events-none" style={styleStr(block.style)} inert>
        <PageBlock {block} sanitize={safeHtml} {icons} frames={false} {placeholder} />
      </div>
    {/if}
  </div>
{/each}

{@render dropZone(blocks.length)}
