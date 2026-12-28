<script lang="ts">
/**
 * Admin shell.
 *
 * Owns:
 *   - Auth init + the redirect to /login if unauthenticated.
 *   - Extension bundle load (extensions must register routes/slots/form-alters
 *     before any admin page renders).
 *   - First-login redirect to onboarding (when no collections exist).
 *   - Persistent sidebar collapse + theme state.
 *   - Cmd+K palette open/close.
 *
 * Delegates:
 *   - Desktop sidebar  → `lib/components/layout/Sidebar.svelte`
 *   - Mobile drawer    → `lib/components/layout/MobileSidebar.svelte`
 *   - Nav model        → `lib/nav-model.ts`
 *
 * Keeping the shell thin makes it easy to swap the sidebar layout without
 * also touching auth/init/onboarding logic.
 */
import { onMount, untrack } from 'svelte';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { page } from '$app/state';
import { auth } from '#lib/auth.svelte.js';
import { servedCollections } from '#lib/components/collections/field-helpers.js';
import { realtime } from '#lib/stores/realtime.svelte.js';
import { chrome, DENSITY_KEY, SIDEBAR_KEY, THEME_KEY } from '#lib/stores/chrome.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { initExtensions, extensions, refreshExtensions } from '#lib/extensions.svelte.js';
import { initFormat } from '#lib/stores/format.svelte.js';
// Extension Studio pages: views render via the generic
// host (data, not code) and Tier-3 code pages are baked into this Studio's
// route tree at release. Compile-time slot contributions load from
// `$lib/ext/<name>/contribute.ts` when an extension is enabled — no runtime
// bundle loader and no rebuild-on-enable.
import { installGlobalApi as installExtensionApi } from '#lib/extension-api.svelte.js';
import { loadExtensionContributions } from '#lib/load-extension-contributions.js';
import {
  buildNavModel,
  buildExtensionNavGroups,
  buildPaletteNavItems,
  type ExtensionNavGroupId,
  instanceScreen,
} from '#lib/nav-model.js';
import { navLabel } from '#lib/nav-i18n.js';
import { m, i18n } from '#lib/i18n.svelte.js';
import Sidebar from '#lib/components/layout/Sidebar.svelte';
import MobileSidebar from '#lib/components/layout/MobileSidebar.svelte';
import DemoBanner from '#lib/components/common/DemoBanner.svelte';
import MaintenanceNotice from '#lib/components/common/MaintenanceNotice.svelte';
import EmptyState from '#lib/components/common/EmptyState.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import Slot from '#lib/components/common/Slot.svelte';
import ToastContainer from '#lib/components/common/ToastContainer.svelte';
import EnrollDialog from '#lib/components/common/EnrollDialog.svelte';
import StepUpModal from '#lib/components/common/StepUpModal.svelte';
import UpdateBanner from '#lib/components/common/UpdateBanner.svelte';
import CommandPalette from '#lib/components/common/CommandPalette.svelte';
import TenantSwitcher from '#lib/components/layout/TenantSwitcher.svelte';
import KeyboardMap from '#lib/components/common/KeyboardMap.svelte';
import PreferencesMenu from '#lib/components/layout/PreferencesMenu.svelte';
import { Menu, Search, Sun, Moon } from '@lucide/svelte';

let { children, data } = $props();
let mobileOpen = $state(false);
let cmdOpen = $state(false);
let keysOpen = $state(false);
/** Set after `installExtensionApi` — contributions must not run before the global exists. */
let contributionApiReady = $state(false);

$effect(() => {
  if (typeof localStorage !== 'undefined')
    localStorage.setItem(SIDEBAR_KEY, String(chrome.collapsed));
});

$effect(() => {
  const theme = chrome.dark ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', theme);
  if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_KEY, theme);
});

$effect(() => {
  document.documentElement.setAttribute('data-density', chrome.density);
  if (typeof localStorage !== 'undefined') localStorage.setItem(DENSITY_KEY, chrome.density);
});

$effect(() => {
  if (!extensions.initialized || !contributionApiReady) return;
  const active = extensions.active;
  untrack(() => {
    void loadExtensionContributions(active);
  });
});

// The extensions' own words come from the engine, in one language at a time.
$effect(() => {
  void i18n.locale;
  if (untrack(() => extensions.initialized)) void refreshExtensions();
});

onMount(async () => {
  // The session check moved to `+layout.ts`, which runs BEFORE this component
  // renders — `onMount` fires after, so an unauthenticated visitor saw the
  // whole admin chrome and was then redirected. Deliberately not repeated
  // here: a rule written in two places is the one that goes missing from one
  // of them, which is most of what this codebase's audits keep finding.
  //
  // `auth.init()` is idempotent and has already run in the load, so
  // `auth.isAuthenticated` is populated by the time anything below reads it.
  // Tenant date formatting — non-blocking; screens fall back to browser locale.
  initFormat();
  await initExtensions();

  // Install the contribution API on window for any extension that
  // wants to register slot items at runtime. The compiled extension
  // pages (now native SvelteKit routes after Studio rebuild) call
  // into this from their <script> blocks.
  const engineUrl = (window as { __ZVELTIO_ENGINE_URL__?: string }).__ZVELTIO_ENGINE_URL__ ?? '';
  installExtensionApi(engineUrl);
  contributionApiReady = true;

  // Listen for "studio:reloaded" events — emitted by the engine after
  // it rebuilds the Studio dist following an extension install/enable.
  // Browser's currently-loaded chunks are stale at this point; prompt
  // the user to refresh so they pick up the new ext pages.
  realtime.onSystem('studio:reloaded', (event) => {
    const changed = (event?.changed as string[] | undefined) ?? [];
    const label = changed.length === 1 ? changed[0] : String(changed.length);
    toast.info(m['shell.updated']({ what: label }), {
      action: { label: m['common.refresh'](), handler: () => location.reload() },
    });
  });

  // The home screen of an instance with no collection of its own opens the quick
  // setup. A link to any other screen opens that screen.
  const onboardingDone = localStorage.getItem('zveltio-onboarding-done');
  const isHome = page.url.pathname.replace(/\/$/, '') === resolve(``).replace(/\/$/, '');
  if (!onboardingDone && isHome) {
    try {
      const { api: layoutApi } = await import('#lib/api.js');
      const res = await layoutApi.fetch(`/api/collections`);
      const data = await res.json();
      if (res.ok && !servedCollections(data?.collections).length) goto(resolve(`onboarding`));
    } catch {
      /* silently skip — don't block admin on network error */
    }
  }
});

$effect(() => {
  function onKeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
      e.preventDefault();
      cmdOpen = !cmdOpen;
      return;
    }
    // `?` opens the keyboard map — but not while somebody is typing one. A
    // shortcut that eats a character out of a search box is worse than no
    // shortcut, so focus in a field, a textarea or a contenteditable is left
    // alone.
    if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const el = document.activeElement as HTMLElement | null;
      const typing =
        !!el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.tagName === 'SELECT' ||
          el.isContentEditable);
      if (typing) return;
      e.preventDefault();
      keysOpen = !keysOpen;
    }
  }
  window.addEventListener('keydown', onKeydown);
  return () => window.removeEventListener('keydown', onKeydown);
});

const nav = $derived(buildNavModel(extensions, data.administers, data.instance));
const extNavGroups = $derived(buildExtensionNavGroups(extensions));

const extGroupLabels: Record<ExtensionNavGroupId, () => string> = {
  business: () => m['nav.group.business'](),
  finance: () => m['nav.group.finance'](),
  hr: () => m['nav.group.hr'](),
  operations: () => m['nav.group.operations'](),
  compliance: () => m['nav.group.compliance'](),
  content: () => m['nav.group.content'](),
  communications: () => m['nav.group.communications'](),
  developer: () => m['nav.group.developer'](),
  projects: () => m['nav.group.projects'](),
  other: () => m['nav.group.other'](),
};

const paletteNavItems = $derived.by(() => {
  void i18n.locale;
  return buildPaletteNavItems(
    extensions,
    navLabel,
    (id) => extGroupLabels[id](),
    m['palette.group.navigation'](),
    data.administers,
    data.instance,
  );
});

/** The screen at this address, when the engine would refuse this person all of it. */
const beyond = $derived(data.instance ? undefined : instanceScreen(page.url.pathname));

// What the browser's tab, its history and a screen reader call the screen: the
// thing open, if the address names one, then the navigation's own word for it.
const screenTitle = $derived.by(() => {
  const path = page.url.pathname.replace(/\/$/, '');
  const at = (href: string) => href.replace(/\/$/, '');
  const item = paletteNavItems
    .filter((i) => path === at(i.href) || path.startsWith(`${at(i.href)}/`))
    .toSorted((a, b) => b.href.length - a.href.length)[0];
  const isHome = path === at(resolve(``));
  if (!item || (at(item.href) === at(resolve(``)) && !isHome)) return 'Zveltio Studio';
  const inside = page.params.name;
  return [inside, item.label, 'Zveltio Studio'].filter(Boolean).join(' · ');
});

async function signOut() {
  // Close the realtime WS first so the next signed-in user gets a
  // fresh session instead of inheriting subscriptions from the
  // previous one. realtime.disconnect() is idempotent so this is
  // safe even if no WS was ever opened.
  realtime.disconnect();
  await auth.signOut();
  goto(resolve(`login?reason=signed_out`));
}
</script>

<svelte:head><title>{screenTitle}</title></svelte:head>

{#if auth.loading}
  <div class="flex h-screen items-center justify-center bg-base-100">
    <div class="flex flex-col items-center gap-3">
      <span class="loading loading-spinner loading-lg text-primary"></span>
      <p class="text-sm text-base-content/65">{m['common.loading']()}</p>
    </div>
  </div>

{:else if auth.isAuthenticated}
  <!-- Skip-to-content link for keyboard users. Hidden until focused. -->
  <a href="#admin-main" class="skip-link">{m['shell.skipToContent']()}</a>

  <!-- The bars take their height from the shell: it stays as tall as the window. -->
  <div class="flex h-screen flex-col">
  <DemoBanner />
  <MaintenanceNotice />

  <div class="flex min-h-0 flex-1 bg-base-100 overflow-hidden">

    <Sidebar
      {nav}
      {extNavGroups}
      collapsed={chrome.collapsed}
      user={auth.user}
      onToggleCollapse={() => (chrome.collapsed = !chrome.collapsed)}
      onSignOut={signOut}
    />

    <MobileSidebar
      open={mobileOpen}
      {nav}
      {extNavGroups}
      onClose={() => (mobileOpen = false)}
    />

    <!-- Main content -->
    <div class="flex-1 flex flex-col min-w-0">

      <!-- Mobile header -->
      <header class="lg:hidden flex items-center gap-3 px-4 h-14 bg-base-100/80 backdrop-blur-xl shadow-z1 shrink-0">
        <button type="button" onclick={() => (mobileOpen = true)} aria-label={m['shell.openMenu']()} class="btn btn-ghost btn-sm">
          <Menu size={18} />
        </button>
        <div class="w-7 h-7 rounded-lg bg-primary flex items-center justify-center shadow-z1">
          <span class="text-primary-content font-bold text-xs">Z</span>
        </div>
        <span class="font-bold text-sm">Zveltio</span>
        <!-- Extension slot: mobile topbar center (e.g. AI prompt bar). -->
        <div class="flex-1 min-w-0">
          <Slot name="topbar.center" ctx={{ user: auth.user, viewport: 'mobile' }} />
        </div>
        <div class="ml-auto flex items-center gap-1">
          <Slot name="topbar.right" ctx={{ user: auth.user, viewport: 'mobile' }} />
          <button onclick={() => (cmdOpen = true)} aria-label={m['shell.search']()} class="btn btn-ghost btn-sm" title={m['shell.search']()}>
            <Search size={16} />
          </button>
          <button onclick={() => (chrome.dark = !chrome.dark)} aria-label={chrome.dark ? m['shell.lightMode']() : m['shell.darkMode']()} class="btn btn-ghost btn-sm">
            {#if chrome.dark}<Sun size={16} />{:else}<Moon size={16} />{/if}
          </button>
        </div>
      </header>

      <!-- Desktop top-bar. It used to render only when an extension asked for one,
           which meant the shell owed a person four things and showed none of them:
           which unit they are standing in, that search exists at all, where their
           account lives, and room for an extension.
           Search is a control shaped like a field rather than an icon — ⌘K is not
           discoverable, and a shortcut nobody can find is a shortcut nobody uses. -->
      <header
        class="hidden h-12 shrink-0 items-center gap-3 border-b border-base-300 bg-base-100 px-6 lg:flex"
      >
        <Slot name="topbar.left" ctx={{ user: auth.user, viewport: 'desktop' }} />
        <TenantSwitcher />
        <button
          type="button"
          onclick={() => (cmdOpen = true)}
          class="btn btn-ghost btn-sm w-64 justify-between gap-2 border border-base-300 font-normal text-base-content/65"
        >
          <span class="flex items-center gap-2"><Search size={14} /> {m['shell.searchHint']()}</span>
          <kbd class="kbd kbd-xs">⌘K</kbd>
        </button>
        <div class="min-w-0 flex-1">
          <Slot name="topbar.center" ctx={{ user: auth.user, viewport: 'desktop' }} />
        </div>
        <div class="ml-auto flex items-center gap-1">
          <Slot name="topbar.right" ctx={{ user: auth.user, viewport: 'desktop' }} />
          <PreferencesMenu
            dark={chrome.dark}
            density={chrome.density}
            onToggleDark={() => (chrome.dark = !chrome.dark)}
            onToggleDensity={() => (chrome.density = chrome.density === 'compact' ? 'comfortable' : 'compact')}
          />
        </div>
      </header>

      <!-- The content area carries the tint and cards are white, not the other way
           round. A card on a white page has to draw a border to be seen at all; a
           white card on a tinted ground is simply an object sitting on a surface. -->
      <main id="admin-main" class="relative flex-1 overflow-y-auto bg-base-200 p-4 lg:p-6" tabindex="-1">
        {#if beyond}
          <PageHeader title={navLabel(beyond.labelKey)} />
          <EmptyState
            icon={beyond.icon}
            title={m['shell.instanceOnly']()}
            description={m['shell.instanceOnlyHint']()}
            actionLabel={m['nav.dashboard']()}
            actionHref={resolve(``)}
          />
        {:else}
          {@render children()}
        {/if}

        <!-- Floating-assist slot — extensions can inject a fixed-position
             CTA (e.g. AI "Ask anything" floating button) that lives over
             the page content. Slot ctx carries the current pathname so
             contributions can render page-specific copy. -->
        <Slot name="page.assist" ctx={{ user: auth.user, pathname: page.url.pathname }} />
      </main>
    </div>
  </div>
  </div>
{/if}

<ToastContainer />
<EnrollDialog />
<StepUpModal />
<UpdateBanner />
<CommandPalette open={cmdOpen} onclose={() => (cmdOpen = false)} navItems={paletteNavItems} instance={data.instance} />
<KeyboardMap open={keysOpen} onclose={() => (keysOpen = false)} />
