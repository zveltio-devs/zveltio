<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { page } from '$app/state';
import { api } from '#lib/api.js';
import { loadPage } from '#lib/ext/content/pages/client/load.js';
import { resolve } from '$app/paths';
import { auth } from '#lib/auth.svelte.js';
import { FileX, ShieldCheck, ArrowLeft } from '@lucide/svelte';
import BlockRenderer from '#lib/ext/content/pages/client/BlockRenderer.svelte';

const ZONE_SLUG = 'intranet';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let pageData = $state<{ page: any; site: any; blocks: any[]; record: any } | null>(null);
let loading = $state(true);
let error = $state<{ status: number; message: string } | null>(null);

const slug = $derived(page.params.slug);

// Re-fetch whenever the slug changes (navigation between zone pages). `seq`
// drops a slower earlier response that lands after a faster later one, which
// otherwise paints the previous page under the current page's URL.
let seq = 0;
$effect(() => {
  const s = slug;
  const mine = ++seq;
  loading = true;
  error = null;
  pageData = null;

  // Through `api.fetch`: a bare `fetch` went to the Studio's own origin and
  // carried no `x-tenant-slug`, so a remote engine answered nothing and a
  // hierarchical unit answered the wrong page. A page the member may not read
  // is not found, as for any visitor.
  loadPage((path: string, init?: RequestInit) => api.fetch(path, init), s ?? '', {
    site: ZONE_SLUG,
  })
    .then((res) => {
      if (mine !== seq) return;
      if (res) pageData = res;
      else error = { status: 404, message: '' };
    })
    .catch((e) => {
      if (mine === seq) error = { status: 0, message: e?.message ?? m['common.somethingWrong']() };
    })
    .finally(() => {
      if (mine === seq) loading = false;
    });
});

const isAdmin = $derived(auth.user?.role === 'admin' || auth.user?.role === 'god');
</script>

{#if loading}
  <div class="flex items-center justify-center py-20">
    <span class="loading loading-spinner loading-md text-primary"></span>
  </div>

{:else if error}
  <div class="max-w-md mx-auto mt-12 text-center">
    {#if error.status === 404}
      <FileX size={48} class="mx-auto text-base-content/55" strokeWidth={1.2} />
      <h1 class="text-lg font-semibold mt-4">{m['common.notFound']()}</h1>
      <p class="text-sm text-base-content/65 mt-1.5">
        {m['portal.notFoundHint']()}
      </p>
      <div class="flex gap-2 justify-center mt-5">
        <a href={resolve(`intranet`)} class="btn btn-ghost btn-sm gap-1.5">
          <ArrowLeft size={14} /> {m['portal.backHome']()}
        </a>
        {#if isAdmin}
          <a href={resolve(`pages`)} class="btn btn-primary btn-sm gap-1.5">
            <ShieldCheck size={14} /> {m['portal.addPages']()}
          </a>
        {/if}
      </div>
    {:else}
      <FileX size={48} class="mx-auto text-error" strokeWidth={1.2} />
      <h1 class="text-lg font-semibold mt-4">{m['common.somethingWrong']()}</h1>
      <p class="text-sm text-base-content/65 mt-1.5">{error.message}</p>
      <a href={resolve(`intranet`)} class="btn btn-ghost btn-sm gap-1.5 mt-5">
        <ArrowLeft size={14} /> {m['portal.backHome']()}
      </a>
    {/if}
  </div>

{:else if pageData}
  <div class="space-y-6">
    <div>
      <h1 class="text-xl font-semibold text-base-content">{pageData.page.title}</h1>
      {#if pageData.page.description}
        <p class="text-sm text-base-content/65 mt-1">{pageData.page.description}</p>
      {/if}
    </div>

    <!--
      Blocks, drawn by the extension's own renderer.

      This hand-rolled a table for `view_type === 'table'`, a stats strip for
      `stats`, and dumped JSON for everything else — a third rendering of the
      same data, beside the public host's and the editor's preview. Since the
      pages merge a portal page IS blocks, so it is drawn by the component that
      draws blocks, and a new block type appears here without anyone editing
      this file.
    -->
    <BlockRenderer
      blocks={pageData.blocks ?? []}
      record={pageData.record ?? null}
    />

    {#if (pageData.blocks ?? []).length === 0}
      <div class="text-center py-12 text-base-content/65 text-sm">
        {m['portal.emptyPage']()}
      </div>
    {/if}
  </div>
{/if}
