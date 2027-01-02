<script lang="ts">
import Toaster from '@zveltio/ui/Toaster.svelte';
import type { Snippet } from 'svelte';
import { Bell, Database, LayoutDashboard, LogOut, Menu, UserRound } from '@lucide/svelte';
import { invalidateAll } from '$app/navigation';
import { page } from '$app/state';
import StepUpDialog from '@zveltio/ui/StepUpDialog.svelte';
import { localized } from '@zveltio/ui/fields';
import { navIcon } from '@zveltio/ui/view/icons';
import { EXT_NAV_GROUP_ORDER, menuPage, resolveExtensionNavGroup } from '@zveltio/ui/view/pages';
import { extensions } from '#lib/extensions.svelte.js';
import { labelText, reader } from '#lib/view-host.svelte.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { inbox } from '#lib/stores/inbox.svelte.js';
import { forgetWorkspace, keepWorkspace } from '#lib/offline.js';
import { mayLose, waiting } from '#lib/offline-writes.svelte.js';
import { stepUp, stepUpLabels } from '#lib/step-up.svelte.js';
import { safeImageUrl } from '#lib/sanitize.js';
import { chooseUnit } from '#lib/tenant.js';
import { sync } from '#lib/zveltio.js';
import { useAuth } from '#lib/stores/auth.svelte.js';
import type { LayoutData } from './$types';

/**
 * The workspace shell (ADR 0006). The navigation is what the engine answered:
 * `GET /api/data` lists only the collections this user may read, so nothing
 * here decides who sees what.
 */
let { data, children }: { data: LayoutData; children: Snippet } = $props();
const auth = useAuth();
// The site's name and logo, else those in Settings (the root layout).
const appName = $derived(data.theme?.app_name || import.meta.env.PUBLIC_APP_NAME || 'Zveltio');
const logo = $derived(safeImageUrl(data.theme?.logo_url));
$effect.pre(() => {
  reader.id = data.user.id;
  reader.dates = data.dates;
});
// Asked again on a change of language: their words come with them.
$effect(() => void extensions.load(i18n.locale));
/** One entry per extension, its first screen this person can use, in the Console's groups. */
const screens = $derived.by(() => {
  const readable = new Set(data.collections.map((c) => c.name));
  const entries = (extensions.list ?? []).flatMap((x) => {
    const first = menuPage(
      x,
      (c) => readable.has(c),
      (a) => extensions.run.has(a),
    );
    return first ? [{ group: resolveExtensionNavGroup(x), page: first }] : [];
  });
  return EXT_NAV_GROUP_ORDER.map((id) => ({
    id,
    pages: entries.filter((e) => e.group === id).map((e) => e.page),
  })).filter((g) => g.pages.length > 0);
});
/** Another unit is another workspace: nothing drawn or kept here from this one may stay. */
async function moveTo(slug: string) {
  if (!(await mayLose((count) => confirm(m['offline.lose']({ count }))))) return false;
  await sync.clearLocalData().catch(() => {});
  await forgetWorkspace();
  chooseUnit(slug);
  window.location.assign('/app');
  return true;
}
/** What was sent is the engine's now: read it again, but not under a form somebody is filling in. */
let waited = 0;
$effect(() => {
  const now = waiting.writes.length;
  if (now < waited && !page.params.id) void invalidateAll();
  waited = now;
});
$effect(() => inbox.watch());
$effect(() => keepWorkspace(invalidateAll));
$effect(() => {
  page.url.pathname;
  void inbox.refresh();
});
let drawerOpen = $state(false);
// The layout outlives navigation; on a narrow screen the drawer would stay open
// over the page a sidebar link just opened.
$effect(() => {
  page.url.pathname;
  drawerOpen = false;
});
</script>

{#snippet unreadBadge(place = '')}
  <span class="badge badge-primary badge-sm {place}">{inbox.unread > 99 ? '99+' : inbox.unread}</span>
{/snippet}

<!-- Seen once it has the focus: past the navigation, for whoever comes by the keyboard. -->
<a
  href="#content"
  class="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:btn focus:btn-primary"
>{m['app.skip']()}</a>
<div class="drawer lg:drawer-open">
  <input id="sidebar" type="checkbox" aria-label={m['app.menu']()} class="drawer-toggle" bind:checked={drawerOpen} />

  <div class="drawer-content">
    <!-- Navbar -->
    <div class="navbar bg-base-100 shadow-sm lg:hidden">
      <label for="sidebar" class="btn btn-ghost btn-square" title={m['app.menu']()}>
        <Menu size={20} />
      </label>
      <span class="flex-1 text-lg font-semibold px-2">
        {appName}
      </span>
      <a
        href="/app/notifications"
        class="btn btn-ghost btn-square relative"
        aria-label={inbox.unread > 0 ? m['notifications.link_unread']({ count: inbox.unread }) : m['app.notifications']()}
      >
        <Bell size={20} />
        {#if inbox.unread > 0}{@render unreadBadge('absolute top-0 right-0')}{/if}
      </a>
    </div>

    <!-- Page content -->
    <main id="content" tabindex="-1" class="p-4 lg:p-8 outline-none">
      {@render children()}
      <Toaster dismissLabel={m['common.close']()} />
    </main>
  </div>

  <!-- Sidebar -->
  <div class="drawer-side z-40">
    <label for="sidebar" class="drawer-overlay"></label>
    <aside class="bg-base-200 w-64 min-h-full p-4 flex flex-col">
      <div class="text-xl font-bold mb-6 px-2">
        {#if logo}
          <img src={logo} alt={appName} class="h-8 max-w-full object-contain object-left" />
        {:else}
          {appName}
        {/if}
      </div>

      {#if data.units.length > 1}
        <select
          class="select select-sm w-full mb-4"
          aria-label={m['app.unit']()}
          value={data.unit?.slug}
          onchange={async (e) => {
            const select = e.currentTarget;
            if (!(await moveTo(select.value))) select.value = data.unit?.slug ?? '';
          }}
        >
          {#each data.units as u (u.slug)}
            <option value={u.slug}>{u.name}</option>
          {/each}
        </select>
      {/if}

      <ul class="menu flex-1 w-full">
        <li>
          <a href="/app" class={['gap-2', { 'menu-active': page.url.pathname === '/app' }]}>
            <LayoutDashboard size={18} />
            {m['app.dashboard']()}
          </a>
        </li>
        <li>
          <a
            href="/app/notifications"
            class={['gap-2', { 'menu-active': page.url.pathname === '/app/notifications' }]}
            aria-label={inbox.unread > 0 ? m['notifications.link_unread']({ count: inbox.unread }) : undefined}
          >
            <Bell size={18} />
            {m['app.notifications']()}
            {#if inbox.unread > 0}{@render unreadBadge()}{/if}
          </a>
        </li>
        {#each screens as g (g.id)}
          <li class="menu-title">{m[`nav.group.${g.id}`]()}</li>
          {#each g.pages as p (p.path)}
            {const Icon = $derived(navIcon(p.icon))}
            <li>
              <a
                href={p.path}
                class={['gap-2', { 'menu-active': page.url.pathname === p.path || page.url.pathname.startsWith(`${p.path}/`) }]}
              >
                <Icon size={18} />
                {labelText(p.label)}
              </a>
            </li>
          {/each}
        {/each}
        {#if data.collectionsFailed}
          <li class="menu-title">{m['app.data']()}</li>
          <li class="px-4 py-2 text-sm text-error" role="alert">{m['app.collections_failed']()}</li>
        {:else if data.collections.length > 0}
          <li>
            <!-- With screens above, the plain tables fold away; open on one of them. -->
            <details open={screens.length === 0 || page.url.pathname.startsWith('/app/data/')}>
              <summary class="menu-title flex items-center justify-between">{m['app.data']()}</summary>
              <ul>
                {#each data.collections as c (c.name)}
                  <li>
                    <a
                      href="/app/data/{encodeURIComponent(c.name)}"
                      class={['gap-2', { 'menu-active': page.params.collection === c.name }]}
                    >
                      <Database size={18} />
                      {localized(c, i18n.locale).display_name}
                    </a>
                  </li>
                {/each}
              </ul>
            </details>
          </li>
        {/if}
      </ul>

      <!-- User footer -->
      <div class="border-t border-base-300 pt-4 mt-4">
        <div class="flex items-center gap-3 px-2 mb-3">
          <div class="avatar avatar-placeholder">
            <div class="bg-primary text-primary-content rounded-full w-8">
              <span class="text-xs">{data.user?.name?.[0] ?? '?'}</span>
            </div>
          </div>
          <div class="min-w-0 text-sm">
            <div class="font-medium">{data.user?.name}</div>
            <div class="truncate text-base-content/65 text-xs" title={data.user?.email}>{data.user?.email}</div>
          </div>
        </div>
        <a href="/app/account" class="btn btn-ghost btn-sm w-full justify-start gap-2">
          <UserRound size={16} />
          {m['app.account']()}
        </a>
        <button onclick={() => auth.signOut()} class="btn btn-ghost btn-sm w-full justify-start gap-2">
          <LogOut size={16} />
          {m['app.sign_out']()}
        </button>
      </div>
    </aside>
  </div>
</div>

<StepUpDialog {stepUp} labels={stepUpLabels} />
