<script lang="ts">
/** The kit's dialog with the host's word for closing it. */
import type { ComponentProps } from 'svelte';
import Dialog from '../Dialog.svelte';
import { m } from './host.js';

let { open = $bindable(false), children, ...rest }: ComponentProps<typeof Dialog> = $props();
</script>

<Dialog bind:open closeLabel={m['common.close']()} {...rest}>{@render children()}</Dialog>
