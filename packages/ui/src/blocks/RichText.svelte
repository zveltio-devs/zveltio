<script lang="ts">
/**
 * Authored rich text (`@zveltio/ui/blocks`). `html` must already be sanitized
 * by the caller: the kit draws it as given. `prose` styles it unless `raw`
 * (an embed is not body copy).
 */
let { html, raw = false }: { html: string; raw?: boolean } = $props();

// A server has no DOM to sanitize with, so the caller hands it the words without
// their markup. Svelte keeps what the server drew inside `{@html}`, right or
// wrong; drawn again once in the browser, the text has its markup.
let inBrowser = $state(false);
$effect(() => {
  inBrowser = true;
});
</script>

<div class={raw ? undefined : 'prose max-w-none'}>{#key inBrowser}{@html html}{/key}</div>
