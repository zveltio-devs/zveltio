<script lang="ts">
/**
 * Authored text that folds (`@zveltio/ui/blocks`): one title and one HTML
 * panel per item, each a native `<details>`, so it opens and closes with no
 * script and a reader's find-in-page reaches folded text. Each panel's `html`
 * must already be sanitized by the caller.
 */
import RichText from './RichText.svelte';

let {
  items,
  openFirst = false,
}: {
  items: Array<{ title: string; html: string }>;
  /** The first item starts open. */
  openFirst?: boolean;
} = $props();
</script>

<div class="flex flex-col gap-2">
  {#each items as item, i (i)}
    <details class="collapse-arrow border-base-300 rounded-box collapse border" open={openFirst && i === 0}>
      <summary class="collapse-title font-semibold">{item.title}</summary>
      <div class="collapse-content"><RichText html={item.html} /></div>
    </details>
  {/each}
</div>
