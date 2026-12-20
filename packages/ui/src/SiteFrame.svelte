<script lang="ts">
/**
 * A site's frame drawn from data (ADR 0078 decision 4): the header, the
 * layout's sections and sidebar around the page, and the footer. It reads the
 * shapes of `@zveltio/sdk/page` (`siteHeader`, `siteFooter`, `pageLayout`,
 * `siteMenu`), which fill every key an author left out, so a front end in
 * another framework that reads the same data draws the same frame.
 *
 * The page itself is `children`. The layout's `sections_before` and
 * `sections_after` are block lists: the host draws them with its own block
 * renderer through `sections`, the same one that draws the page, so the frame
 * holds no sanitiser and no block code of its own. Without `sections` they
 * are not drawn.
 *
 * The header on a phone is one of four (`mobile`): `same` draws the desktop
 * header, `compact` a slim bar with the logo and a menu button, `burger` the
 * header with its menu behind a button, `hidden` nothing. The sidebar of a
 * layout holds the site's `main` menu.
 *
 * Phone or desktop is the frame's own width, not the window's: the root is a
 * size container and the breakpoint is `@3xl` (48rem, Tailwind's `md`). On a
 * site the frame is the window's width, so nothing changes there; in an
 * editor that draws the frame in a phone-wide canvas, the phone header shows.
 */
import type { Snippet } from 'svelte';
import {
  type Block,
  type FrameArrangement,
  type FrameWidth,
  type LayoutWidth,
  type PageLayout,
  type SiteFooter,
  type SiteHeader,
  type SiteMenuItem,
  type SiteMenus,
  menuHref,
  safeHref,
} from '@zveltio/sdk/page';

let {
  header,
  footer,
  layout,
  menus,
  name,
  logoUrl = null,
  menuLabel = 'Menu',
  sections,
  children,
}: {
  header: SiteHeader;
  footer: SiteFooter;
  layout: PageLayout;
  menus: SiteMenus;
  /** The site's name: the brand when there is no logo image, and its alt text when there is. */
  name: string;
  logoUrl?: string | null;
  /** The accessible name of the phone menu button. */
  menuLabel?: string;
  /** Draws a block list: the layout's sections before and after the page. */
  sections?: Snippet<[Block[]]>;
  children: Snippet;
} = $props();

const WIDTH: Record<FrameWidth, string> = {
  narrow: 'max-w-3xl',
  normal: 'max-w-5xl',
  wide: 'max-w-7xl',
  full: 'max-w-none',
};
const box = (w: FrameWidth) => `mx-auto w-full px-4 ${WIDTH[w]}`;
const mainBox = (w: LayoutWidth) => (w === 'inherit' ? 'w-full' : box(w));

const ROW: Record<FrameArrangement, string> = {
  inline: 'flex flex-wrap items-center justify-between gap-x-6 gap-y-2',
  centered: 'flex flex-col items-center gap-3 text-center',
  stacked: 'flex flex-col items-start gap-3',
};

let open = $state(false);
const menuId = $props.id();

const mainMenu = $derived(header.menu ? menus.main : []);
const footerMenu = $derived(footer.menu ? menus.footer : []);
const phoneBar = $derived(header.mobile === 'compact' || header.mobile === 'burger');
const showHeader = $derived(
  layout.show_header && (header.logo || mainMenu.length > 0 || header.cta !== null),
);
</script>

{#snippet brand(size: string)}
  <a href="/" class="flex items-center gap-2 font-semibold {size}">
    {#if logoUrl}
      <img src={safeHref(logoUrl)} alt={name} class="h-7 w-auto" />
    {:else}
      <span>{name}</span>
    {/if}
  </a>
{/snippet}

{#snippet links(items: SiteMenuItem[], cls: string)}
  {#each items as item, i (i)}
    <a
      href={menuHref(item)}
      target={item.external ? '_blank' : undefined}
      rel={item.external ? 'noopener' : undefined}
      class={cls}
    >
      {item.label}
    </a>
  {/each}
{/snippet}

{#snippet cta(extra: string)}
  {#if header.cta}
    <a href={safeHref(header.cta.url)} class="btn btn-primary btn-sm {extra}">{header.cta.label}</a>
  {/if}
{/snippet}

{#snippet nav(cls: string)}
  {#if mainMenu.length > 0}
    <nav class={cls}>
      {@render links(mainMenu, 'text-sm text-base-content/70 hover:text-base-content whitespace-nowrap')}
    </nav>
  {/if}
{/snippet}

<div class="@container flex min-h-screen flex-col bg-base-100">
  {#if showHeader}
    <header
      class={[
        'border-b border-base-300 bg-base-100/90 backdrop-blur',
        header.sticky && 'sticky top-0 z-30',
        header.mobile === 'hidden' && 'hidden @3xl:block',
      ]}
      data-frame="header"
    >
      {#if phoneBar}
        <div class={[box(header.width), 'flex items-center justify-between gap-3 @3xl:hidden', header.mobile === 'compact' ? 'h-12' : 'h-16']}>
          {#if header.logo}{@render brand(header.mobile === 'compact' ? 'text-base' : 'text-lg')}{:else}<span></span>{/if}
          <div class="flex items-center gap-2">
            {#if header.mobile === 'burger'}{@render cta('')}{/if}
            {#if mainMenu.length > 0 || (header.mobile === 'compact' && header.cta)}
              <button
                type="button"
                class="btn btn-ghost btn-sm btn-square"
                aria-label={menuLabel}
                aria-expanded={open}
                aria-controls={menuId}
                onclick={() => (open = !open)}
              >
                <svg viewBox="0 0 24 24" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <path d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
            {/if}
          </div>
        </div>
        {#if open}
          <div id={menuId} class={[box(header.width), 'flex flex-col gap-3 pb-4 @3xl:hidden']}>
            {@render nav('flex flex-col gap-3')}
            {#if header.mobile === 'compact'}{@render cta('self-start')}{/if}
          </div>
        {/if}
      {/if}

      <div class={[box(header.width), 'py-3', ROW[header.arrangement], phoneBar && 'hidden @3xl:flex']}>
        {#if header.arrangement === 'stacked'}
          <div class="flex w-full items-center justify-between gap-4">
            {#if header.logo}{@render brand('text-lg')}{:else}<span></span>{/if}
            {@render cta('')}
          </div>
          {@render nav('flex flex-wrap items-center gap-x-5 gap-y-2')}
        {:else}
          {#if header.logo}{@render brand('text-lg')}{/if}
          <div class={['flex flex-wrap items-center gap-x-5 gap-y-2', header.arrangement === 'centered' && 'justify-center']}>
            {@render nav('flex flex-wrap items-center gap-x-5 gap-y-2')}
            {@render cta('')}
          </div>
        {/if}
      </div>
    </header>
  {/if}

  {#if sections && layout.sections_before.length > 0}
    <div data-frame="before">{@render sections(layout.sections_before)}</div>
  {/if}

  {#if layout.sidebar !== 'none' && menus.main.length > 0}
    <div class={[mainBox(layout.width), 'flex flex-1 flex-col gap-6 py-6 @3xl:flex-row', layout.sidebar === 'right' && '@3xl:flex-row-reverse']}>
      <aside class="@3xl:w-56 @3xl:shrink-0" data-frame="sidebar">
        <nav class="flex flex-col gap-2">
          {@render links(menus.main, 'text-sm text-base-content/70 hover:text-base-content')}
        </nav>
      </aside>
      <main class="min-w-0 flex-1">{@render children()}</main>
    </div>
  {:else}
    <main class={[mainBox(layout.width), 'flex-1']}>{@render children()}</main>
  {/if}

  {#if sections && layout.sections_after.length > 0}
    <div data-frame="after">{@render sections(layout.sections_after)}</div>
  {/if}

  <footer class="mt-8 border-t border-base-300 py-6" data-frame="footer">
    <div class={[box(footer.width), 'text-sm text-base-content/60', ROW[footer.arrangement]]}>
      {#if footer.logo}{@render brand('text-base text-base-content')}{/if}
      <span>© {new Date().getFullYear()} {name}</span>
      {#if footerMenu.length > 0}
        <nav class={['flex flex-wrap items-center gap-4', footer.arrangement === 'centered' && 'justify-center']}>
          {@render links(footerMenu, 'hover:text-base-content')}
        </nav>
      {/if}
    </div>
  </footer>
</div>
