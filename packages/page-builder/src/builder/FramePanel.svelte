<script lang="ts">
/**
 * The site frame's panels (ADR 0078 slice c): the site's header, its footer,
 * and the layout this page is drawn in. Each edits the closed choices of
 * `@zveltio/sdk/page` and hands the whole new value up; `PageBuilder` keeps
 * it until Save writes it through the data API, as the page's blocks are.
 *
 * The header's phone choice is one of four (`HEADER_MOBILE`, Uhlaka ADR 0118),
 * not a second header. The call to action is kept only when `headerCta`
 * accepts it, the same test the `page_sites` rule makes at write.
 */
import {
  FRAME_ARRANGEMENTS,
  FRAME_WIDTHS,
  HEADER_MOBILE,
  LAYOUT_SIDEBARS,
  LAYOUT_WIDTHS,
  type Block,
  type SiteFooter,
  type SiteHeader,
  headerCta,
  sectionIdOf,
} from '@zveltio/sdk/page';
import { useHost } from '../host.js';
import { ChevronDown, ChevronUp, X } from '@lucide/svelte';
import { word } from '../lib/builder-types.js';
import type { FramePart, LayoutRow } from '../lib/frame.js';
import { type SectionRow, sectionBlock } from '../lib/sections.js';

const { m } = useHost();

let {
  part,
  header,
  footer,
  layouts,
  pageLayoutId,
  layout,
  sections = [],
  onHeader,
  onFooter,
  onPageLayout,
  onLayout,
  onAddLayout,
}: {
  part: FramePart;
  header: SiteHeader;
  footer: SiteFooter;
  layouts: LayoutRow[];
  /** The layout the page names; `null` takes the site's default. */
  pageLayoutId: string | null;
  /** The layout the page is drawn in; `null` is the built-in one. */
  layout: LayoutRow | null;
  /** The site's reusable sections, which a layout may put before and after its pages. */
  sections?: readonly SectionRow[];
  onHeader: (h: SiteHeader) => void;
  onFooter: (f: SiteFooter) => void;
  onPageLayout: (id: string | null) => void;
  onLayout: (l: LayoutRow) => void;
  onAddLayout: () => void;
} = $props();

const ARRANGEMENT = {
  inline: 'pageBuilder.frameInline',
  centered: 'pageBuilder.frameCentered',
  stacked: 'pageBuilder.frameStacked',
} as const;
const WIDTH = {
  inherit: 'pageBuilder.frameWidthInherit',
  narrow: 'pageBuilder.frameWidthNarrow',
  normal: 'pageBuilder.frameWidthNormal',
  wide: 'pageBuilder.frameWidthWide',
  full: 'pageBuilder.frameWidthFull',
} as const;
const MOBILE = {
  same: 'pageBuilder.frameMobileSame',
  compact: 'pageBuilder.frameMobileCompact',
  burger: 'pageBuilder.frameMobileBurger',
  hidden: 'pageBuilder.frameMobileHidden',
} as const;
const SIDEBAR = {
  none: 'pageBuilder.none',
  left: 'pageBuilder.frameSidebarLeft',
  right: 'pageBuilder.frameSidebarRight',
} as const;

const t = (key: string) => m[key]!();

// The call to action as typed: kept on the header only once it is a valid one.
// svelte-ignore state_referenced_locally
let ctaLabel = $state(header.cta?.label ?? '');
// svelte-ignore state_referenced_locally
let ctaUrl = $state(header.cta?.url ?? '');
const ctaTyped = $derived(ctaLabel.trim() !== '' || ctaUrl.trim() !== '');
const ctaBad = $derived(ctaTyped && headerCta({ label: ctaLabel, url: ctaUrl }) === null);

function setCta(label: string, url: string) {
  ctaLabel = label;
  ctaUrl = url;
  onHeader({ ...header, cta: headerCta({ label, url }) });
}

/** `list` with the entry at `i` moved to `to`. */
function moved(list: Block[], i: number, to: number): Block[] {
  const next = [...list];
  const [b] = next.splice(i, 1);
  next.splice(to, 0, b!);
  return next;
}

/** What an entry is called: its section's name, or the kind of a block written another way. */
const entryName = (b: Block): string =>
  sections.find((s) => s.id === sectionIdOf(b))?.name ?? word(m, 'block', b.type);

const defaultName = $derived(
  layouts.find((l) => l.is_default)?.name ?? t('pageBuilder.frameBuiltIn'),
);
</script>

{#snippet label(text: string, id: string)}
  <label class="block text-[10px] font-semibold text-base-content/65 uppercase tracking-wide mb-1" for={id}>{text}</label>
{/snippet}

{#snippet check(text: string, checked: boolean, onchange: (v: boolean) => void)}
  <label class="label cursor-pointer justify-start gap-2 py-0">
    <input type="checkbox" class="checkbox checkbox-xs" {checked} onchange={(e) => onchange(e.currentTarget.checked)} />
    <span class="label-text text-xs">{text}</span>
  </label>
{/snippet}

{#snippet arrangementAndWidth(prefix: string, value: { arrangement: string; width: string }, set: (k: 'arrangement' | 'width', v: string) => void)}
  <div>
    {@render label(t('pageBuilder.frameArrangement'), `${prefix}-arrangement`)}
    <select id={`${prefix}-arrangement`} class="select select-xs w-full" value={value.arrangement} onchange={(e) => set('arrangement', e.currentTarget.value)}>
      {#each FRAME_ARRANGEMENTS as a (a)}<option value={a}>{t(ARRANGEMENT[a])}</option>{/each}
    </select>
  </div>
  <div>
    {@render label(t('pageBuilder.width'), `${prefix}-width`)}
    <select id={`${prefix}-width`} class="select select-xs w-full" value={value.width} onchange={(e) => set('width', e.currentTarget.value)}>
      {#each FRAME_WIDTHS as w (w)}<option value={w}>{t(WIDTH[w])}</option>{/each}
    </select>
  </div>
{/snippet}

{#snippet sectionList(text: string, id: string, list: Block[], set: (l: Block[]) => void)}
  <div>
    {@render label(text, id)}
    {#each list as entry, i (entry.id ?? i)}
      <div class="flex items-center gap-0.5 text-xs" data-section-entry>
        <span class="flex-1 truncate">{entryName(entry)}</span>
        <button type="button" class="btn btn-ghost btn-xs btn-square" disabled={i === 0} aria-label={t('pageBuilder.moveUp')} onclick={() => set(moved(list, i, i - 1))}><ChevronUp size={11} /></button>
        <button type="button" class="btn btn-ghost btn-xs btn-square" disabled={i === list.length - 1} aria-label={t('pageBuilder.moveDown')} onclick={() => set(moved(list, i, i + 1))}><ChevronDown size={11} /></button>
        <button type="button" class="btn btn-ghost btn-xs btn-square text-error" aria-label={t('pageBuilder.deleteBlock')} onclick={() => set(list.filter((_, k) => k !== i))}><X size={11} /></button>
      </div>
    {/each}
    <select
      {id}
      class="select select-xs w-full"
      value=""
      disabled={sections.length === 0}
      onchange={(e) => {
        const picked = e.currentTarget.value;
        e.currentTarget.value = '';
        if (picked) set([...list, sectionBlock(picked)]);
      }}
    >
      <option value="">{t(sections.length ? 'pageBuilder.addSection' : 'pageBuilder.noSections')}</option>
      {#each sections as s (s.id)}<option value={s.id}>{s.name}</option>{/each}
    </select>
  </div>
{/snippet}

<div class="p-3 space-y-3" data-panel={part}>
  {#if part === 'header'}
    {@render arrangementAndWidth('fh', header, (k, v) => onHeader({ ...header, [k]: v }))}
    <div>
      {@render label(t('pageBuilder.frameMobile'), 'fh-mobile')}
      <select id="fh-mobile" class="select select-xs w-full" value={header.mobile} onchange={(e) => onHeader({ ...header, mobile: e.currentTarget.value as SiteHeader['mobile'] })}>
        {#each HEADER_MOBILE as v (v)}<option value={v}>{t(MOBILE[v])}</option>{/each}
      </select>
    </div>
    {@render check(t('pageBuilder.frameLogo'), header.logo, (v) => onHeader({ ...header, logo: v }))}
    {@render check(t('pageBuilder.frameMenu'), header.menu, (v) => onHeader({ ...header, menu: v }))}
    {@render check(t('pageBuilder.frameSticky'), header.sticky, (v) => onHeader({ ...header, sticky: v }))}
    <fieldset class="space-y-2 border-t border-base-300 pt-3">
      <legend class="text-[10px] font-semibold text-base-content/65 uppercase tracking-wide">{t('pageBuilder.frameCta')}</legend>
      <div>
        {@render label(t('pageBuilder.buttonText'), 'fh-cta-label')}
        <input id="fh-cta-label" class="input input-xs w-full" maxlength="80" value={ctaLabel} oninput={(e) => setCta(e.currentTarget.value, ctaUrl)} />
      </div>
      <div>
        {@render label(t('pageBuilder.linkUrl'), 'fh-cta-url')}
        <input id="fh-cta-url" class="input input-xs w-full font-mono" maxlength="2048" placeholder="/contact" value={ctaUrl} oninput={(e) => setCta(ctaLabel, e.currentTarget.value)} />
      </div>
      {#if ctaBad}
        <p class="text-[11px] text-warning leading-snug" role="status">{t('pageBuilder.frameCtaInvalid')}</p>
      {/if}
    </fieldset>
  {:else if part === 'footer'}
    {@render arrangementAndWidth('ff', footer, (k, v) => onFooter({ ...footer, [k]: v }))}
    {@render check(t('pageBuilder.frameLogo'), footer.logo, (v) => onFooter({ ...footer, logo: v }))}
    {@render check(t('pageBuilder.frameMenu'), footer.menu, (v) => onFooter({ ...footer, menu: v }))}
  {:else}
    <div>
      {@render label(t('pageBuilder.framePageLayout'), 'fl-page')}
      <select id="fl-page" class="select select-xs w-full" value={pageLayoutId ?? ''} onchange={(e) => onPageLayout(e.currentTarget.value || null)}>
        <option value="">{t('pageBuilder.frameSiteDefault')} ({defaultName})</option>
        {#each layouts as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
      </select>
    </div>
    {#if layout}
      <div class="space-y-3 border-t border-base-300 pt-3">
        <div>
          {@render label(t('pageBuilder.frameLayoutName'), 'fl-name')}
          <input id="fl-name" class="input input-xs w-full" value={layout.name} oninput={(e) => onLayout({ ...layout, name: e.currentTarget.value })} />
        </div>
        {@render check(t('pageBuilder.frameIsDefault'), layout.is_default, (v) => onLayout({ ...layout, is_default: v }))}
        {@render check(t('pageBuilder.frameShowHeader'), layout.show_header, (v) => onLayout({ ...layout, show_header: v }))}
        <div>
          {@render label(t('pageBuilder.width'), 'fl-width')}
          <select id="fl-width" class="select select-xs w-full" value={layout.width} onchange={(e) => onLayout({ ...layout, width: e.currentTarget.value as LayoutRow['width'] })}>
            {#each LAYOUT_WIDTHS as w (w)}<option value={w}>{t(WIDTH[w])}</option>{/each}
          </select>
        </div>
        <div>
          {@render label(t('pageBuilder.frameSidebar'), 'fl-sidebar')}
          <select id="fl-sidebar" class="select select-xs w-full" value={layout.sidebar} onchange={(e) => onLayout({ ...layout, sidebar: e.currentTarget.value as LayoutRow['sidebar'] })}>
            {#each LAYOUT_SIDEBARS as s (s)}<option value={s}>{t(SIDEBAR[s])}</option>{/each}
          </select>
        </div>
        {@render sectionList(t('pageBuilder.sectionsBefore'), 'fl-before', layout.sections_before, (l) => onLayout({ ...layout, sections_before: l }))}
        {@render sectionList(t('pageBuilder.sectionsAfter'), 'fl-after', layout.sections_after, (l) => onLayout({ ...layout, sections_after: l }))}
      </div>
    {:else}
      <p class="text-[11px] text-base-content/65 leading-snug">{t('pageBuilder.frameBuiltInHint')}</p>
    {/if}
    <button type="button" class="btn btn-xs btn-outline w-full" onclick={onAddLayout}>{t('pageBuilder.frameAddLayout')}</button>
  {/if}
</div>
