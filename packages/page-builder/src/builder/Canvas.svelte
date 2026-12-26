<script lang="ts">
import { useHost } from '../host.js';
/**
 * The editing surface: device width, the page's twelve-column grid, and the
 * empty state. Everything about blocks themselves now lives in `BlockList`,
 * which renders one level and recurses into containers.
 *
 * The split happened when blocks stopped being a flat array. This file used to
 * hold the drop logic too, keyed on array indices — a model that cannot express
 * "inside the second container, first position", and that silently corrupts
 * itself the moment a move shifts the indices it was holding.
 */
import type { Block } from '../lib/builder-types.js';
import type { Breakpoint } from '@zveltio/sdk/page';
import { READY_PAGES, resolveSections } from '@zveltio/sdk/page';
import { pageBlocks, readyText } from '../lib/ready.js';
import BlockList from './BlockList.svelte';
import type { Theme } from '@zveltio/sdk/theme';
import { themeName, themeStyle } from '@zveltio/ui/theme';
import SiteFrame from '@zveltio/ui/SiteFrame.svelte';
import ReadBlocks from './ReadBlocks.svelte';
import { type SectionRow, sectionMap } from '../lib/sections.js';
import type { CanvasFrame, FramePart } from '../lib/frame.js';

const { m } = useHost();
const text = readyText(m);

let {
  blocks,
  selectedId,
  device,
  icons = {},
  sections: reusable = [],
  frame = null,
  theme = null,
  onChange,
  onSelect,
  onFrame = () => {},
}: {
  blocks: Block[];
  selectedId: string | null;
  device: Breakpoint;
  /** Icon name to SVG path, from the extension's `/vocabulary`. */
  icons?: Record<string, string>;
  /** The site's reusable sections, drawn where the page or its layout names one. */
  sections?: readonly SectionRow[];
  onChange: (b: Block[]) => void;
  onSelect: (id: string | null) => void;
  /** The site's frame; `null` draws the page alone (a page of no site). */
  frame?: CanvasFrame | null;
  /** The theme the site is drawn with; `null` leaves the front end's own. */
  theme?: Theme | null;
  /** A click on the frame's header, footer or sidebar opens that part's panel. */
  onFrame?: (part: FramePart) => void;
} = $props();

const PART: Record<string, FramePart> = {
  header: 'header',
  footer: 'footer',
  sidebar: 'layout',
  before: 'layout',
  after: 'layout',
};

/**
 * Clicks inside the frame, caught before the frame's own links and buttons:
 * the editor never follows a menu link or opens the phone menu, it opens the
 * part's panel. Clicks on the page's blocks pass through untouched.
 */
function onFrameClick(e: MouseEvent) {
  const el = (e.target as HTMLElement | null)?.closest?.('[data-frame]');
  if (!el) return;
  const part = PART[el.getAttribute('data-frame') ?? ''];
  e.preventDefault();
  e.stopPropagation();
  if (part) onFrame(part);
}

/**
 * Shared drag state, passed down by reference so every nesting level agrees
 * about which single drop position is highlighted. Two levels each holding
 * their own would light up two.
 */
const dragState = $state<{
  active: boolean;
  zone: { parentId: string | null; index: number } | null;
}>({ active: false, zone: null });

/** The block whose text is being typed on the canvas (ADR 0077 slice g). */
let inline = $state<{ id: string | null; point: { x: number; y: number } | null }>({
  id: null,
  point: null,
});

const widthClass = $derived(
  device === 'base' ? 'max-w-sm' : device === 'tablet' ? 'max-w-2xl' : 'max-w-5xl',
);
</script>

<!--
  Suppressed with a reason: this element IS the drop surface of the page
  builder. `dragover`/`dragleave`/`dragend` have to sit on the container a
  block is dropped into, and there is no interactive child that could carry
  them without changing what the canvas is. `role="region"` with a label and
  an Escape handler is the accessible pairing; the rule does not accept a
  region as a listener target.
-->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<!--
  `contain: paint`: a block's HTML keeps its author's `style`, so a
  `position: fixed` box in a draft would be drawn over the whole of Studio for
  whoever opens it. Contained, it stays inside the canvas.
-->
<div
  class="[contain:paint] flex-1 overflow-y-auto bg-base-200 py-8 px-10"
  ondragover={(e) => { e.preventDefault(); dragState.active = true; }}
  ondragleave={() => (dragState.zone = null)}
  ondragend={() => { dragState.active = false; dragState.zone = null; }}
  onclick={() => onSelect(null)}
  onkeydown={(e) => {
    // Escape clears the selection — the keyboard equivalent of clicking the
    // empty canvas, which is what the click handler above does.
    if (e.key === 'Escape') onSelect(null);
  }}
  role="region"
  tabindex="-1"
  aria-label={m['pageBuilder.canvas']()}
>
  <!-- The site's theme, set the way its own layout sets it, so a theme colour here is the visitor's. -->
  <div
    data-testid="canvas-theme"
    data-theme={themeName(theme)}
    style={themeStyle(theme)}
    class="mx-auto bg-base-100 font-sans text-base-content transition-[max-width] duration-300 {widthClass}"
  >
    {#if frame}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="bg-base-100 shadow-sm [&_[data-frame]]:cursor-pointer [&_[data-frame]:hover]:outline-2 [&_[data-frame]:hover]:outline-primary [&_[data-frame]:hover]:-outline-offset-2"
        onclickcapture={onFrameClick}
      >
        <SiteFrame
          header={frame.header}
          footer={frame.footer}
          layout={frame.layout}
          menus={frame.menus}
          name={frame.name}
          logoUrl={frame.logoUrl}
          menuLabel={m['pageBuilder.frameMenu']()}
          {sections}
        >
          {@render pageGrid()}
        </SiteFrame>
      </div>
    {:else}
      {@render pageGrid()}
    {/if}
  </div>
</div>

{#snippet pageGrid()}
  <div class="grid grid-cols-12 gap-x-4 items-start {frame ? 'py-6' : ''}">
    <BlockList
      {blocks}
      parentId={null}
      tree={blocks}
      {selectedId}
      {dragState}
      bind:inline
      {device}
      {icons}
      sections={reusable}
      {onChange}
      {onSelect}
    />

    {#if blocks.length === 0 && !dragState.active}
      <div class="col-span-12 mt-2 border-2 border-dashed border-base-300 rounded-2xl py-12 px-6
        flex flex-col items-center gap-3 text-base-content/55 select-none">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2">
          <rect x="3" y="3" width="18" height="18" rx="3"/>
          <path d="M12 8v8M8 12h8"/>
        </svg>
        <p class="text-sm">{m['pageBuilder.emptyCanvas']()}</p>
        <!-- "Start from" (ADR 0077 decision 5): an empty page offers the ready-made pages. -->
        <section class="w-full mt-4" aria-label={m['pageBuilder.startFrom']()}>
          <p class="text-xs font-semibold uppercase tracking-widest text-center mb-3">{m['pageBuilder.startFrom']()}</p>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {#each READY_PAGES as page}
              <button
                type="button"
                class="text-left rounded-lg border border-base-300 bg-base-100 hover:border-primary px-3 py-2 transition-colors"
                onclick={(e) => { e.stopPropagation(); onChange(pageBlocks(page.id, m)); }}
              >
                <span class="block text-sm font-medium text-base-content">{text(page.label)}</span>
                <span class="block text-xs">{text(page.description)}</span>
              </button>
            {/each}
          </div>
        </section>
      </div>
    {/if}
  </div>
{/snippet}

{#snippet sections(list: Block[])}
  <div class="pointer-events-none" inert>
    <ReadBlocks blocks={resolveSections(list, sectionMap(reusable))} {device} {icons} />
  </div>
{/snippet}
