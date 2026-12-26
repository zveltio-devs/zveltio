<script lang="ts">
/** The kit's confirmation with the Studio's words. */
import '#lib/view/host.js';
import type { ComponentProps } from 'svelte';
import ConfirmModal from '@zveltio/ui/view/ConfirmModal.svelte';

const props: ComponentProps<typeof ConfirmModal> = $props();
</script>

<ConfirmModal {...props} />
