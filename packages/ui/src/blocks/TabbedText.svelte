<script lang="ts">
/**
 * Authored text in tabs (`@zveltio/ui/blocks`): one title and one HTML panel
 * per tab. The tab list, arrow keys and the tab–panel wiring are the kit's
 * `Tabs`. Each panel's `html` must already be sanitized by the caller.
 */
import Tabs from '../Tabs.svelte';
import RichText from './RichText.svelte';

let {
  items,
  label = 'Tabs',
}: {
  items: Array<{ title: string; html: string }>;
  /** The tab list's accessible name. */
  label?: string;
} = $props();

const tabs = $derived(items.map((t, i) => ({ value: String(i), label: t.title })));
</script>

<Tabs {tabs} {label}>
  {#snippet panel(value)}
    <RichText html={items[Number(value)]?.html ?? ''} />
  {/snippet}
</Tabs>
