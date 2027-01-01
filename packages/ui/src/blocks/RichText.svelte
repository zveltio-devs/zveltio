<script lang="ts">
import { onMount } from 'svelte';

/**
 * Authored rich text (`@zveltio/ui/blocks`). `html` must already be sanitized
 * by the caller: the kit draws it as given. `prose` styles it unless `raw`
 * (an embed is not body copy).
 */
let { html, raw = false }: { html: string; raw?: boolean } = $props();

// A server without a sanitizer of its own hands over the words without their
// markup, and one with it may spell the markup another way than the browser.
// Svelte keeps what the server drew inside `{@html}`, right or wrong; drawn again
// once in the browser, the text has its markup. Text the browser drew itself
// stays as it is: the page builder holds on to its element.
let el = $state<HTMLElement>();
let redrawn = $state(false);
onMount(() => {
  const drawn = document.createElement('template');
  drawn.innerHTML = html;
  if (el && el.innerHTML !== drawn.innerHTML) redrawn = true;
});
</script>

{#key redrawn}
  <div bind:this={el} class={raw ? undefined : 'prose max-w-none'}>{@html html}</div>
{/key}
