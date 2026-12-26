<script lang="ts">
/**
 * Blocks drawn on the canvas but not edited there: a reusable section's, and
 * the layout's around the page. The same kit blocks on the same twelve-column
 * grid as `BlockList`, without its handles.
 */
import type { Snippet } from 'svelte';
import {
  type Block,
  type Breakpoint,
  CONTAINER_TYPE,
  SECTION_TYPE,
  childrenOf,
} from '@zveltio/sdk/page';
import PageBlock from '@zveltio/ui/blocks/PageBlock.svelte';
import { styleStr } from '../lib/block-style.js';
import { safeHtml } from '../lib/sanitize.js';
import { GAP, spanClass } from '../lib/span.js';
import Self from './ReadBlocks.svelte';

let {
  blocks,
  device,
  icons = {},
  placeholder,
}: {
  blocks: Block[];
  device: Breakpoint;
  icons?: Record<string, string>;
  /** Drawn for a block the kit draws nothing for. */
  placeholder?: Snippet<[Block]>;
} = $props();
</script>

<div class="grid grid-cols-12 items-start {GAP.md}">
  {#each blocks as block, i (block.id ?? i)}
    <div class="overflow-hidden {spanClass(block, device)}" style={styleStr(block.style)}>
      {#if block.type === CONTAINER_TYPE || block.type === SECTION_TYPE}
        <!-- `resolveSections` put a section's blocks in `children`; `childrenOf` reads both. -->
        <Self blocks={childrenOf(block)} {device} {icons} {placeholder} />
      {:else}
        <PageBlock {block} sanitize={safeHtml} {icons} frames={false} {placeholder} />
      {/if}
    </div>
  {/each}
</div>
