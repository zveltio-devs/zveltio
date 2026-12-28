<script lang="ts">
/**
 * The host of an extension's pages: each is a `zveltio.view/2` document, drawn
 * by the renderer (`#lib/view`, ADR 0042).
 *
 * Lowest-priority route in (admin): any /admin/<slug> NOT matched by a real
 * (baked) route lands here. If an active extension declares a schema page for
 * that slug — exact or parametric (`forms/:id`) — draw its view.
 * Otherwise show a 404. A `view/2` page whose extension and `id` name a
 * Studio front-end package (`#lib/code-screens.ts`) draws that screen instead.
 */
import { page } from '$app/state';
import { extensions, refreshExtensions } from '#lib/extensions.svelte.js';
import ViewPage from '#lib/view/ViewPage.svelte';
import { codeScreen } from '#lib/code-screens.js';
import { findPage } from '@zveltio/ui/view/pages';
import { validateView } from '@zveltio/sdk/view';
import { m } from '#lib/i18n.svelte.js';
import { PackageX, TriangleAlert } from '@lucide/svelte';

const slug = $derived((page.params.extPath ?? '').replace(/\/$/, ''));

$effect(() => {
  void slug;
  refreshExtensions();
});

function check(schema: unknown) {
  const r = validateView(schema);
  return r.ok
    ? { ok: true as const, view: r.view }
    : {
        ok: false as const,
        error: r.issues.map((i) => `${i.path || '/'} ${i.message}`).join('; '),
      };
}

const resolved = $derived.by(() => {
  const found = findPage(
    extensions.meta.filter((x) => extensions.isActive(x.name)),
    slug,
    '/admin/',
  );
  if (!found) return null;
  return {
    ...check(found.page.schema),
    pages: found.extension.studio?.pages ?? [],
    extName: found.extension.name,
    routeParams: found.params,
  };
});

/** A Studio front-end package drawn instead of this extension's view, if any. */
const screen = $derived(resolved?.ok ? codeScreen(resolved.extName, resolved.view.id) : undefined);

/** `$param` reads the path's `:name` segments and the query. */
const viewParams = $derived({
  ...Object.fromEntries(page.url.searchParams),
  ...(resolved?.routeParams ?? {}),
});
</script>

{#if resolved === null}
  <div class="flex flex-col items-center justify-center py-24 text-center gap-3">
    <PackageX size={40} class="text-base-content/55" />
    <h1 class="text-lg font-semibold">{m['common.notFound']?.() ?? 'Page not found'}</h1>
    <p class="text-sm text-base-content/65 max-w-md">
      {m['extPage.nothingRegistered']({ path: `/${slug}` })}
    </p>
  </div>
{:else if !resolved.ok}
  <div class="m-6 alert alert-warning">
    <TriangleAlert size={18} />
    <div>
      <div class="font-semibold text-sm">{m['extPage.renderFailed']()}</div>
      <div class="text-xs opacity-80">{resolved.error}</div>
    </div>
  </div>
{:else if screen}
  {const Screen = $derived(screen)}
  {#key slug}
    <Screen params={viewParams} />
  {/key}
{:else}
  <div class="p-6">
    {#key slug}
      <ViewPage
        view={resolved.view}
        ext={resolved.extName}
        params={viewParams}
        pages={resolved.pages}
      />
    {/key}
  </div>
{/if}
