<script lang="ts">
/**
 * What the extensions put on the home: the pages they mark `home` (ADR 0109),
 * those this person can use, as the App's home draws them.
 */
import { resolve } from '$app/paths';
import { homePages } from '@zveltio/ui/view/pages';
import { extensions } from '#lib/extensions.svelte.js';
import { labelText } from '#lib/i18n.svelte.js';
import ViewPage from '#lib/view/ViewPage.svelte';

const pages = $derived(
  homePages(
    extensions.meta.filter((x) => extensions.isActive(x.name)),
    extensions.mayRead,
    extensions.mayRun,
  ),
);
</script>

{#each pages as p (p.page.path)}
  <section class="mb-6 space-y-3" data-testid="home-view">
    <h2 class="font-semibold">
      <a class="link link-hover" href={resolve(p.page.path.replace(/^\/admin\//, ''))}>{labelText(p.page.label)}</a>
    </h2>
    <ViewPage view={p.view} ext={p.extension.name} pages={p.extension.studio?.pages} />
  </section>
{/each}
