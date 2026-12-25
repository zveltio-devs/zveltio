<script lang="ts">
import { useHost } from '../host.js';
import { READY_PART_CATEGORIES, READY_PARTS, type ReadyPart } from '@zveltio/sdk/page';
import { type Block, LIBRARY, type LibraryBlock, word } from '../lib/builder-types.js';
import { partBlocks, READY_PART_DRAG, readyText } from '../lib/ready.js';

const { m } = useHost();
const text = readyText(m);

/** `onAdd` takes the blocks to add, in order: one for a block, a few for a ready-made part. */
let { onAdd }: { onAdd: (blocks: Block[]) => void } = $props();

/** Single blocks, or the ready-made parts (ADR 0077 decision 5). */
let tab = $state<'blocks' | 'ready'>('blocks');

// Category names come from the catalogue like everything else the author
// reads. `zveltio` is the data category and is named for what it holds.
const cats = [
  { key: 'layout', label: () => m['pageBuilder.catLayout']() },
  { key: 'content', label: () => m['pageBuilder.catContent']() },
  { key: 'media', label: () => m['pageBuilder.catMedia']() },
  { key: 'zveltio', label: () => m['pageBuilder.catData']() },
] as const;

function make(item: LibraryBlock) {
  return {
    id: crypto.randomUUID(),
    type: item.type,
    content: { ...item.defaultContent },
    style: {},
  };
}

function onPartDragStart(e: DragEvent, part: ReadyPart) {
  e.dataTransfer!.setData(READY_PART_DRAG, part.id);
  e.dataTransfer!.effectAllowed = 'copy';
}

function onDragStart(e: DragEvent, item: LibraryBlock) {
  e.dataTransfer!.setData('text/block-type', item.type);
  e.dataTransfer!.effectAllowed = 'copy';
}
</script>

<div class="min-h-full bg-base-100 flex flex-col">
  <div class="px-2 py-2 border-b border-base-300">
    <div role="tablist" class="tabs tabs-box tabs-xs">
      <button
        type="button"
        role="tab"
        class="tab flex-1 {tab === 'blocks' ? 'tab-active' : ''}"
        aria-selected={tab === 'blocks'}
        onclick={() => (tab = 'blocks')}
      >{m['pageBuilder.blocksWord']()}</button>
      <button
        type="button"
        role="tab"
        class="tab flex-1 {tab === 'ready' ? 'tab-active' : ''}"
        aria-selected={tab === 'ready'}
        onclick={() => (tab = 'ready')}
      >{m['pageBuilder.readyMade']()}</button>
    </div>
  </div>

  {#if tab === 'blocks'}
    {#each cats as cat}
      {const items = $derived(LIBRARY.filter(b => b.category === cat.key))}
      <div class="px-2 pt-3 pb-1">
        <p class="text-[9px] font-bold text-base-content/55 uppercase tracking-widest px-1 mb-1">{cat.label()}</p>
        {#each items as item}
          <button
            class="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-base-200 text-left cursor-grab active:cursor-grabbing transition-colors"
            draggable="true"
            ondragstart={(e) => onDragStart(e, item)}
            onclick={() => onAdd([make(item)])}
            title={word(m, 'blockHint', item.type)}
          >
            <span class="text-sm w-5 text-center shrink-0 leading-none">{item.emoji}</span>
            <div class="min-w-0">
              <p class="text-xs font-medium leading-tight">{word(m, 'block', item.type)}</p>
              <p class="text-[10px] text-base-content/65 leading-tight truncate">{word(m, 'blockHint', item.type)}</p>
            </div>
          </button>
        {/each}
      </div>
    {/each}
  {:else}
    {#each READY_PART_CATEGORIES as cat}
      {const parts = $derived(READY_PARTS.filter(p => p.category === cat))}
      {#if parts.length}
        <div class="px-2 pt-3 pb-1">
          <p class="text-[9px] font-bold text-base-content/55 uppercase tracking-widest px-1 mb-1">{text(`page.ready.category.${cat}`)}</p>
          {#each parts as part}
            <button
              type="button"
              class="w-full px-2 py-1.5 rounded-md hover:bg-base-200 text-left cursor-grab active:cursor-grabbing transition-colors"
              draggable="true"
              ondragstart={(e) => onPartDragStart(e, part)}
              onclick={() => onAdd(partBlocks(part.id, m))}
              title={text(part.description)}
            >
              <p class="text-xs font-medium leading-tight">{text(part.label)}</p>
              <p class="text-[10px] text-base-content/65 leading-tight line-clamp-2">{text(part.description)}</p>
            </button>
          {/each}
        </div>
      {/if}
    {/each}
  {/if}
</div>
