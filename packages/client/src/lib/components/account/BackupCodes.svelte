<script lang="ts">
import { m } from '#lib/i18n.svelte.js';

/** The backup codes, shown once: the engine keeps them encrypted and never answers them again. */
let { codes, ondone }: { codes: string[]; ondone: () => void } = $props();
</script>

<p class="text-sm">{m['secondFactor.save_backup']()}</p>
<ul class="grid grid-cols-2 gap-1 font-mono text-sm select-all">
  {#each codes as c (c)}<li>{c}</li>{/each}
</ul>
<button class="btn btn-primary" onclick={ondone}>{m['secondFactor.continue']()}</button>
