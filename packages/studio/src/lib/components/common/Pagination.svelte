<script lang="ts">
/** The kit's page buttons with the Studio's words. */
import '#lib/view/host.js';
import type { ComponentProps } from 'svelte';
import Pages from '@zveltio/ui/view/Pages.svelte';

const props: ComponentProps<typeof Pages> = $props();
</script>

<Pages {...props} />
