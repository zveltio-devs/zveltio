<script lang="ts">
/** The kit's view page, drawn by the Console (`./host.ts`). */
import '#lib/view/host.js';
import type { ComponentProps } from 'svelte';
import ViewPage from '@zveltio/ui/view/ViewPage.svelte';

const props: ComponentProps<typeof ViewPage> = $props();
</script>

<ViewPage {...props} />
