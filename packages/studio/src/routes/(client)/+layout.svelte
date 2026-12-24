<script lang="ts">
import { initFormat } from '#lib/stores/format.svelte.js';
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { page } from '$app/state';
import { auth } from '#lib/auth.svelte.js';
import { api } from '#lib/api.js';
import { loadSite, ownTheme } from '#lib/ext/content/pages/client/load.js';
import { isThemeColor } from '@zveltio/sdk/theme';
import { useDataFetch } from '#lib/ext/content/pages/client/query.js';

// Data blocks read through `api.fetch`: the engine's base and the tenant header.
useDataFetch((path, init) => api.fetch(String(path), init));
import { LogOut, Sun, Moon, Menu, X } from '@lucide/svelte';
import ToastContainer from '#lib/components/common/ToastContainer.svelte';

let { children } = $props();
let mobileOpen = $state(false);
let dark = $state(false);

// Site and navigation: the `client` site of content/pages, read as the member
let zone = $state<{ name: string; site_name: string | null; theme?: unknown } | null>(null);
// The site's own theme primary (ADR 0077), only when it is a theme colour: it lands in a style attribute.
const sitePrimary = $derived.by(() => {
  const c = zone ? ownTheme(zone)?.colors?.primary : undefined;
  return isThemeColor(c) ? c : null;
});
let navPages = $state<{ slug: string; title: string; icon: string | null }[]>([]);

// The client zone slug — matches zvd_zones.slug = 'client'
const ZONE_SLUG = 'client';

$effect(() => {
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  if (typeof localStorage !== 'undefined')
    localStorage.setItem('zveltio-theme', dark ? 'dark' : 'light');
});

/**
 * The sign-in page lives inside this group, so it is wrapped by this layout.
 * The layout renders `children()` only for an authenticated visitor — which
 * made the one route an anonymous visitor is sent to render nothing at all,
 * and the redirect below point at that blank page. Public routes of the zone
 * are rendered bare, without the portal shell.
 */
const isPublic = $derived(page.url.pathname.startsWith(resolve(`portal-client/login`)));

function isActive(href: string): boolean {
  const cur = page.url.pathname;
  return cur === href || cur.startsWith(href + '/');
}

onMount(async () => {
  const t = localStorage.getItem('zveltio-theme');
  if (t) dark = t === 'dark';

  initFormat();
  await auth.init();
  if (isPublic) return;
  if (!auth.isAuthenticated) {
    goto(resolve(`portal-client/login`));
    return;
  }

  try {
    // The site row and its published pages, read with the member's session.
    const res = await loadSite(
      (path: string, init?: RequestInit) => api.fetch(path, init),
      ZONE_SLUG,
    );
    zone = (res?.site as typeof zone) ?? null;
    navPages = res?.nav ?? [];
  } catch {
    // Zone not configured yet — show empty nav
  }
});

async function signOut() {
  await auth.signOut();
  goto(resolve(`portal-client/login`));
}

const primaryColor = $derived(sitePrimary ?? '#4F46E5');
const siteName = $derived(zone?.site_name ?? zone?.name ?? 'Portal');
</script>

{#if isPublic}
  {@render children()}

{:else if auth.loading}
  <div class="flex h-screen items-center justify-center bg-base-100">
    <span class="loading loading-spinner loading-lg text-primary"></span>
  </div>

{:else if auth.isAuthenticated}
  <div class="flex h-screen bg-base-100 overflow-hidden">

    <!-- ─── Sidebar ────────────────────────────────────────── -->
    <aside class="hidden lg:flex flex-col w-64 shrink-0 bg-base-200 border-r border-base-300">

      <!-- Portal header -->
      <div class="flex items-center h-14 px-4 border-b border-base-300 gap-3">
        <div class="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
          style="background-color: {primaryColor}">
          <span class="text-white font-bold text-sm leading-none">
            {siteName[0]?.toUpperCase() ?? 'P'}
          </span>
        </div>
        <div class="flex-1 min-w-0">
          <p class="font-semibold text-sm leading-none text-base-content truncate">{siteName}</p>
        </div>
      </div>

      <!-- Dynamic nav from Zones API -->
      <nav class="flex-1 overflow-y-auto py-3">
        <div class="px-3 pb-1">
          <span class="text-[10px] font-semibold uppercase tracking-widest text-base-content/55 select-none">
            {m['palette.group.navigation']()}
          </span>
        </div>
        {#each navPages as p}
          {const href = $derived(resolve(`portal-client/${p.slug}`))}
          {const active = $derived(isActive(href))}
          <div class="px-2 py-0.5">
            <a
              href={href}
              class="
                flex items-center gap-3 px-2.5 py-2 rounded-lg text-[13px] font-medium
                transition-colors duration-100
                {active ? 'bg-primary/10 text-primary' : 'text-base-content/65 hover:bg-base-300 hover:text-base-content'}
              "
            >
              {#if p.icon}
                <span class="text-base leading-none shrink-0">{p.icon}</span>
              {/if}
              <span class="truncate leading-none">{p.title}</span>
            </a>
          </div>
        {/each}
        {#if navPages.length === 0}
          <p class="px-5 py-3 text-xs text-base-content/65">{m['portal.noPages']()}</p>
        {/if}
      </nav>

      <!-- Footer -->
      <div class="shrink-0 border-t border-base-300 px-2 py-2 space-y-0.5">
        <button
          onclick={() => (dark = !dark)}
          class="w-full flex items-center gap-3 px-2.5 py-2 rounded-lg text-[13px] font-medium
            text-base-content/65 hover:bg-base-300 hover:text-base-content transition-colors"
        >
          {#if dark}<Sun size={16} class="shrink-0" /><span>{m['shell.lightMode']()}</span>
          {:else}<Moon size={16} class="shrink-0" /><span>{m['shell.darkMode']()}</span>{/if}
        </button>

        <div class="flex items-center gap-2.5 px-2.5 py-2 rounded-lg">
          <div class="w-8 h-8 rounded-full bg-primary text-primary-content flex items-center justify-center text-xs font-semibold shrink-0">
            {auth.user?.name?.charAt(0).toUpperCase() || 'U'}
          </div>
          <div class="flex-1 min-w-0">
            <p class="text-[13px] font-medium leading-none truncate text-base-content">{auth.user?.name || m['common.col.user']()}</p>
            <p class="text-[11px] text-base-content/65 mt-0.5 truncate">{auth.user?.email}</p>
          </div>
          <button onclick={signOut} title={m['nav.signOut']()} aria-label={m['nav.signOut']()} class="btn btn-ghost btn-xs text-base-content/65">
            <LogOut size={13} />
          </button>
        </div>
      </div>
    </aside>

    <!-- ─── Mobile overlay ──────────────────────────────────── -->
    {#if mobileOpen}
      <button class="fixed inset-0 z-40 bg-black/50 lg:hidden cursor-default" aria-label={m['portal.closeMenu']()} onclick={() => (mobileOpen = false)}></button>
      <aside class="fixed left-0 top-0 h-full w-64 z-50 flex flex-col bg-base-200 border-r border-base-300">
        <div class="flex items-center h-14 px-4 border-b border-base-300">
          <span class="font-semibold text-sm">{siteName}</span>
          <button onclick={() => (mobileOpen = false)} class="btn btn-ghost btn-xs ml-auto" aria-label={m['portal.closeMenu']()}><X size={16} /></button>
        </div>
        <nav class="flex-1 overflow-y-auto py-3">
          {#each navPages as p}
            {const href = $derived(resolve(`portal-client/${p.slug}`))}
            <div class="px-2 py-0.5">
              <a href={href} onclick={() => (mobileOpen = false)}
                class="flex items-center gap-3 px-2.5 py-2 rounded-lg text-[13px] font-medium transition-colors
                  {isActive(href) ? 'bg-primary/10 text-primary' : 'text-base-content/65 hover:bg-base-300 hover:text-base-content'}">
                {#if p.icon}<span class="text-base leading-none shrink-0">{p.icon}</span>{/if}
                <span class="truncate">{p.title}</span>
              </a>
            </div>
          {/each}
        </nav>
      </aside>
    {/if}

    <!-- ─── Main ────────────────────────────────────────────── -->
    <div class="flex-1 flex flex-col min-w-0">
      <header class="lg:hidden flex items-center gap-3 px-4 h-14 border-b border-base-300 bg-base-100 shrink-0">
        <button onclick={() => (mobileOpen = true)} class="btn btn-ghost btn-sm" aria-label={m['shell.openMenu']()}><Menu size={18} /></button>
        <span class="font-semibold text-sm">{siteName}</span>
        <button onclick={() => (dark = !dark)} class="btn btn-ghost btn-sm ml-auto" aria-label={dark ? m['shell.lightMode']() : m['shell.darkMode']()}>
          {#if dark}<Sun size={16} />{:else}<Moon size={16} />{/if}
        </button>
      </header>
      <main class="flex-1 overflow-y-auto p-6">
        {@render children()}
      </main>
    </div>
  </div>
{/if}

<ToastContainer />
