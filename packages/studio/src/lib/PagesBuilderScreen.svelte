<script lang="ts">
/**
 * Studio's mount of `@zveltio/page-builder` over the `content/pages`
 * `pages.builder` view (see `code-screens.ts`): the view's `:id` is the page,
 * and Studio hands the editor its API client, messages and toasts.
 */
import PageBuilder from '@zveltio/page-builder/PageBuilder.svelte';
import type { PageBuilderHost } from '@zveltio/page-builder/host';
import { beforeNavigate } from '$app/navigation';
import { resolve } from '$app/paths';
import { api } from '#lib/api.js';
import { m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

let { params }: { params: Record<string, string> } = $props();

const host: PageBuilderHost = {
  m: m as unknown as PageBuilderHost['m'],
  api,
  notify: {
    success: (message) => toast.success(message),
    error: (message) => toast.error(message),
  },
  backHref: resolve('pages'),
};

let unsaved = $state(false);
beforeNavigate((nav) => {
  if (unsaved && !confirm(m['pageBuilder.unsavedConfirm']())) nav.cancel();
});
</script>

<PageBuilder pageId={params.id ?? ''} {host} bind:unsaved />
