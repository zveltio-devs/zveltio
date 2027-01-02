<!--
  One published page of a site, in its frame (ADR 0078): `loadPage`'s payload
  drawn with `@zveltio/ui`'s `SiteFrame` (the site's header, footer and the
  page's layout), the page's blocks inside it, and its popups. The layout's
  sections are block lists, drawn by the same renderer as the page. The head
  names the page's other languages, which search engines want as whole addresses.
-->
<script lang="ts">
import { page as route } from '$app/state';
import SiteFrame from '@zveltio/ui/SiteFrame.svelte';
import type { PagePayload } from '#lib/ext/content/pages/load.js';
import Popup from '#lib/ext/content/pages/Popup.svelte';
import { m } from '#lib/i18n.svelte.js';
import BlockRenderer from './BlockRenderer.svelte';

let { page }: { page: PagePayload } = $props();
</script>

<svelte:head>
  {#each page.alternates ?? [] as at (at.language)}
    <link rel="alternate" hreflang={at.language} href={`${route.url.origin}/${at.is_homepage ? '' : at.slug}`} />
  {/each}
</svelte:head>

<SiteFrame
  header={page.frame.header}
  footer={page.frame.footer}
  layout={page.layout}
  menus={page.frame.menus}
  name={page.site.name}
  logoUrl={page.site.logo_url}
  menuLabel={m['common.menu']()}
>
  {#snippet sections(blocks)}
    <BlockRenderer {blocks} record={null} />
  {/snippet}
  <BlockRenderer blocks={page.blocks} record={page.record ?? null} />
</SiteFrame>

<!-- Popups the server decided belong on this page. -->
{#each page.popups ?? [] as popup (popup.id)}
  <Popup {popup} />
{/each}
