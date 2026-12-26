<script lang="ts">
  /**
   * The canonical renderer for a page's blocks.
   *
   * FOUR block vocabularies existed here and none of them agreed:
   *
   *   1. the visual builder's library — hero, richtext, image, columns, cta,
   *      stats, embed, spacer, video, gallery, divider, collection_list
   *   2. the textarea editor it replaced — heading, text, image, button,
   *      divider, html
   *   3. `zv_page_block_types`, seeded with a third list
   *   4. the reference host's renderer, written against (2)
   *
   * The builder was deleted by accident in May and the renderer stayed aligned
   * to the editor that deletion resurrected. Measured before writing this: a
   * page built from the twelve library blocks rendered as TEN "Unsupported
   * block" placeholders, one `<hr>`, and no image — because the builder writes
   * `content.url` and the renderer read `content.src`.
   *
   * So this is the union, and legacy names are first-class rather than
   * migrated: real installs have pages authored with `heading`/`text`/`button`
   * from the textarea editor, and rewriting stored rows to rename a block is a
   * data migration nobody needs when an alias costs one line.
   *
   * Unknown types still degrade to a visible placeholder — the contract's
   * forward-compat rule, and the thing that made the drift visible at all.
   *
   * Everything reaching {@html} goes through `safeHtml` (DOMPurify) here, on
   * top of the server-side scrub in engine/sanitize.ts. Two layers, because
   * this is the payload a visitor's browser executes.
   *
   * Since 2.6.0 (ADR 0077) the leaves are drawn by `@zveltio/ui`'s `PageBlock`,
   * the component the editor's canvas mounts too; `safeHtml` is the `sanitize`
   * this renderer hands it. What stays here is the page's own: the twelve-column
   * grid, per-size styling, motion, the record binding, and the two blocks that
   * hold other blocks.
   */
  import { safeHtml } from './sanitize.js';
  import PageBlock from '@zveltio/ui/blocks/PageBlock.svelte';
  import { ALL_BLOCK_TYPES, type Block } from '@zveltio/sdk/page';
  import CollectionList from './CollectionList.svelte';
  import { bindBlock } from './bind.js';
  import { spanClasses, styleVars } from './responsive.js';
  import { ICONS } from './icons.js';
  import { motionAttrs } from './motion.js';
  // A container draws its children with this same component. Svelte allows the
  // self-import; the recursion terminates because only `container` recurses and
  // the editor refuses to nest a container inside itself.
  import Self from './BlockRenderer.svelte';

  import { onMount } from 'svelte';

  // biome-ignore lint/suspicious/noExplicitAny: contract blocks are untyped JSON
  let {
    blocks = [] as any[],
    /**
     * Set when this instance is drawing a container's children rather than a
     * whole page: the page wrapper's padding and max-width belong to the page,
     * not to every nesting level inside it.
     */
    nested = false,
    /** Gap between a container's children. */
    gap = 'md',
    /**
     * The record a RECORD page shows, if this is one.
     *
     * When present, every block is bound against it before drawing — so
     * `{{title}}` in a hero, or `{{price}}` in a button label, resolves to this
     * row. The substitution and its escaping rules are the ones an item
     * template already uses; the only new idea is that a page can have a
     * current record at all.
     */
    record = null as Record<string, any> | null,
  } = $props();

  /**
   * Blocks as drawn: bound to the record when there is one, untouched otherwise.
   *
   * Bound once here rather than per block, so a nested container's children are
   * covered by the same pass — `bindBlock` already recurses.
   */
  const drawn = $derived(
    record ? blocks.map((b, i) => bindBlock(b, record, `r${i}`)) : blocks,
  );

  /** Types the page model knows: only these are drawn without a placeholder. */
  const KNOWN: ReadonlySet<string> = new Set(ALL_BLOCK_TYPES);

  /**
   * Reveal animated blocks as they scroll into view.
   *
   * Only ever ADDS a class. The stylesheet's resting state is visible, and
   * `zv-anim` hides a block only once `zv-anim-armed` is on the page — set here,
   * on mount. So a visitor whose script never ran, or ran late, sees every
   * block; the animation is an enhancement and cannot become a blank page.
   */
  let root: HTMLElement | undefined = $state();

  onMount(() => {
    if (!root) return;
    const animated = root.querySelectorAll<HTMLElement>('.zv-anim');
    if (animated.length === 0) return;

    root.classList.add('zv-anim-armed');

    if (typeof IntersectionObserver === 'undefined') {
      for (const el of animated) el.classList.add('zv-seen');
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.classList.add('zv-seen');
          io.unobserve(e.target);
        }
      },
      { rootMargin: '0px 0px -10% 0px' },
    );
    for (const el of animated) io.observe(el);
    return () => io.disconnect();
  });

  /** Container gap, as whole class names — see the note on `col-span-`. */
  const GAP: Record<string, string> = {
    none: 'gap-0', sm: 'gap-2', md: 'gap-6', lg: 'gap-10',
  };

  // Width and spacing across the three device sizes live in `responsive.ts`:
  // whole Tailwind class names for the width, CSS custom properties plus the
  // static stylesheet below for everything else.
</script>

<!--
  A twelve-column grid, so `col_span` means what it says. A page whose blocks
  are all full width looks exactly as it did when this was a vertical stack.
-->
<div bind:this={root} class={nested
  ? `grid grid-cols-12 items-start ${GAP[gap] ?? GAP.md}`
  : 'mx-auto max-w-5xl px-4 sm:px-6 py-10 grid grid-cols-12 gap-6 items-start'}>
  {#each drawn as block, i (block.id ?? i)}
    {const mo = $derived(motionAttrs(block))}
    <div class="zv-b {spanClasses(block)} {mo.class}" style={styleVars(block) ? `${styleVars(block)};${mo.style}` : mo.style}>

      <!--
        Leaves are drawn by the kit's `PageBlock` (`@zveltio/ui`, ADR 0077), the
        same component the editor's canvas mounts, so what an author sees is what
        a visitor gets. It maps the stored block, legacy names included, onto the
        kit's components. What it draws nothing for comes back to `fallback`
        below: the two blocks that hold other blocks, and unknown types.
      -->
      <PageBlock {block} sanitize={safeHtml} icons={ICONS} placeholder={fallback} />
    </div>
  {/each}
</div>

<!--
  What `PageBlock` leaves to the caller. A container, a reusable section and a
  data block hold other blocks; an unknown type is a visible placeholder (the contract's forward-compat
  rule). A known leaf the kit draws nothing for (an image with no source, a video
  that may not be framed, an icon with no path, empty text) draws nothing here
  too, as it did before.
-->
{#snippet fallback(block: Block)}
  {const c = $derived((block.content ?? {}) as Record<string, any>)}
  {#if block.type === 'section'}
    <!--
      A reusable section: `loadPage` put its blocks in `children`
      (`resolveSections`). One the visitor may not read is not on the page at all.
    -->
    <Self blocks={Array.isArray(c.children) ? c.children : []} nested />

  {:else if block.type === 'container'}
    <!--
      A container is a twelve-column grid of its own, so `col_span` means the
      same thing at every depth. This is what replaced the `columns` block,
      which held raw HTML strings and therefore could not contain an image, a
      data block, or anything else the builder makes.
    -->
    <!--
      The record is NOT passed down: the parent pass already bound every
      nested block, and binding twice would substitute into text that a
      record value had just produced.
    -->
    <Self
      blocks={Array.isArray(c.children) ? c.children : []}
      nested
      gap={c.gap ?? 'md'}
    />

  {:else if block.type === 'collection_list'}
    <!-- Annotated: Svelte does not infer a snippet's parameter types from
         the prop it is later passed to, so without these both are `any`. -->
    {#snippet item(row: Record<string, unknown>, i: number)}
      <!--
        `bindBlock` substitutes the record's values into the template and
        escapes every one of them: the template is authored markup and was
        sanitised on the way in, the values are data and never were.
      -->
      <Self blocks={[bindBlock(c.item_template, row, i)]} nested gap="none" />
    {/snippet}

    <CollectionList
      {...c}
      renderItem={c.view_type === 'template' && c.item_template ? item : undefined}
    />

  {:else if !KNOWN.has(block.type)}
    <div class="rounded-lg border border-dashed border-base-300 p-4 text-sm opacity-50">
      Unsupported block: {block.type}
    </div>
  {/if}
{/snippet}

<style>
  /*
    The responsive half of a block's styling.
    Written once and interpolating NOTHING: the values arrive as CSS custom
    properties on each block's inline style, already validated in
    `responsive.ts`. Generating a rule per block out of authored values would
    mean building CSS text from a free-text colour field, on a public page.
    Each size falls back to the smaller one, so an override set only for desktop
    still inherits the base everywhere below it.
  */
  :global(.zv-b) {
    padding-top: var(--zv-pt, 0);
    padding-bottom: var(--zv-pb, 0);
    padding-left: var(--zv-pl, 0);
    padding-right: var(--zv-pr, 0);
    margin-top: var(--zv-mt, 0);
    margin-bottom: var(--zv-mb, 0);
    border-radius: var(--zv-br, 0);
    background-color: var(--zv-bg, transparent);
    color: var(--zv-fg, inherit);
    text-align: var(--zv-ta, inherit);
  }

  @media (min-width: 640px) {
    :global(.zv-b) {
      padding-top: var(--zv-pt-sm, var(--zv-pt, 0));
      padding-bottom: var(--zv-pb-sm, var(--zv-pb, 0));
      padding-left: var(--zv-pl-sm, var(--zv-pl, 0));
      padding-right: var(--zv-pr-sm, var(--zv-pr, 0));
      margin-top: var(--zv-mt-sm, var(--zv-mt, 0));
      margin-bottom: var(--zv-mb-sm, var(--zv-mb, 0));
      border-radius: var(--zv-br-sm, var(--zv-br, 0));
      background-color: var(--zv-bg-sm, var(--zv-bg, transparent));
      color: var(--zv-fg-sm, var(--zv-fg, inherit));
      text-align: var(--zv-ta-sm, var(--zv-ta, inherit));
    }
  }

  /*
    Motion. The resting state is VISIBLE — `zv-anim` only hides a block once the
    renderer has added `zv-anim-armed`, which it does on mount. A page whose
    script failed shows everything.
  */
  :global(.zv-anim-armed .zv-anim) {
    opacity: 0;
    transition:
      opacity var(--zv-anim-dur, 500ms) ease-out var(--zv-anim-delay, 0ms),
      transform var(--zv-anim-dur, 500ms) ease-out var(--zv-anim-delay, 0ms);
  }
  :global(.zv-anim-armed .zv-anim-up)    { transform: translateY(24px); }
  :global(.zv-anim-armed .zv-anim-down)  { transform: translateY(-24px); }
  :global(.zv-anim-armed .zv-anim-left)  { transform: translateX(24px); }
  :global(.zv-anim-armed .zv-anim-right) { transform: translateX(-24px); }
  :global(.zv-anim-armed .zv-anim-zoom)  { transform: scale(0.94); }

  :global(.zv-anim.zv-seen) {
    opacity: 1;
    transform: none;
  }

  :global(.zv-sticky) {
    position: sticky;
    top: var(--zv-sticky-top, 0px);
    z-index: 20;
  }

  /*
    A visitor who asked for less motion gets none, and gets it without a reload —
    which is why this lives in the stylesheet and not in the code that decides
    the classes.
  */
  @media (prefers-reduced-motion: reduce) {
    :global(.zv-anim-armed .zv-anim) {
      opacity: 1 !important;
      transform: none !important;
      transition: none !important;
    }
  }

  @media (min-width: 1024px) {
    :global(.zv-b) {
      padding-top: var(--zv-pt-lg, var(--zv-pt-sm, var(--zv-pt, 0)));
      padding-bottom: var(--zv-pb-lg, var(--zv-pb-sm, var(--zv-pb, 0)));
      padding-left: var(--zv-pl-lg, var(--zv-pl-sm, var(--zv-pl, 0)));
      padding-right: var(--zv-pr-lg, var(--zv-pr-sm, var(--zv-pr, 0)));
      margin-top: var(--zv-mt-lg, var(--zv-mt-sm, var(--zv-mt, 0)));
      margin-bottom: var(--zv-mb-lg, var(--zv-mb-sm, var(--zv-mb, 0)));
      border-radius: var(--zv-br-lg, var(--zv-br-sm, var(--zv-br, 0)));
      background-color: var(--zv-bg-lg, var(--zv-bg-sm, var(--zv-bg, transparent)));
      color: var(--zv-fg-lg, var(--zv-fg-sm, var(--zv-fg, inherit)));
      text-align: var(--zv-ta-lg, var(--zv-ta-sm, var(--zv-ta, inherit)));
    }
  }
</style>
