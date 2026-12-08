<script lang="ts">
/**
 * Test-only: a dialog mounted first (like the layout's step-up dialog) and one
 * mounted after it (a page's dialog), each opened by the test.
 */
import Modal from './Modal.svelte';

let { early = false, late = false }: { early?: boolean; late?: boolean } = $props();
</script>

<Modal open={early} title="Early">
  {#snippet children()}<input placeholder="code" />{/snippet}
</Modal>
<Modal open={late} title="Late">
  {#snippet children()}<input placeholder="name" />{/snippet}
</Modal>
