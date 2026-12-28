<script lang="ts">
/**
 * An extension's work screen (ADR 0006, ADR 0042): the view its manifest
 * declares at this address, drawn by the kit as the signed-in user. The App's
 * own routes come first; what matches no page is not found.
 */
import { page } from '$app/state';
import { validateView } from '@zveltio/sdk/view';
import { findPage } from '@zveltio/ui/view/pages';
import ViewPage from '@zveltio/ui/view/ViewPage.svelte';
import { extensions } from '#lib/extensions.svelte.js';
import { m } from '#lib/i18n.svelte.js';
import { labelText } from '#lib/view-host.svelte.js';

const slug = $derived((page.params.view ?? '').replace(/\/$/, ''));
const found = $derived(extensions.list && findPage(extensions.list, slug, '/app/'));
const checked = $derived(found && validateView(found.page.schema));
/** `$param` reads the path's `:name` segments and the query. */
const params = $derived({ ...Object.fromEntries(page.url.searchParams), ...found?.params });
</script>

<svelte:head><title>{found ? labelText(found.page.label) : m['app.dashboard']()}</title></svelte:head>

{#if found && checked?.ok}
  {#key slug}
    <ViewPage
      view={checked.view}
      ext={found.extension.name}
      {params}
      pages={found.extension.studio?.pages}
    />
  {/key}
{:else if found}
  <div class="alert alert-warning" role="alert">{m['extPage.renderFailed']()}</div>
{:else if extensions.list}
  <h1 class="text-lg font-semibold">{m['common.notFound']()}</h1>
  <p class="text-base-content/65 mt-2">{m['app.no_such_screen']()} <a class="link" href="/app">{m['app.dashboard']()}</a></p>
{:else if extensions.failed}
  <div class="alert alert-error" role="alert">{m['app.screens_failed']()}</div>
{:else}
  <span class="loading loading-spinner" role="status" aria-label={m['common.loading']()}></span>
{/if}
