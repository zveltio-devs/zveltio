<script lang="ts">
/**
 * What the extensions put on the home: the pages they mark `home` (ADR 0109),
 * those this person can use, as the App's home draws them.
 */
import { resolve } from '$app/paths';
import { homePages } from '@zveltio/ui/view/pages';
import { extensions } from '#lib/extensions.svelte.js';
import SectionCard from '#lib/components/common/SectionCard.svelte';
import { labelText, m } from '#lib/i18n.svelte.js';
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
  <div data-testid="home-view">
    <SectionCard title={labelText(p.page.label)}>
      {#snippet action()}
        <a class="btn btn-ghost btn-xs" href={resolve(p.page.path.replace(/^\/admin\//, ''))}>{m['common.open']()}</a>
      {/snippet}
      <ViewPage view={p.view} ext={p.extension.name} pages={p.extension.studio?.pages} />
    </SectionCard>
  </div>
{/each}
