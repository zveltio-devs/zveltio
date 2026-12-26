<script lang="ts">
import type { Snippet } from 'svelte';

interface Props {
  title: string;
  subtitle?: string;
  count?: number | null;
  children?: Snippet;
}
let { title, subtitle, count, children }: Props = $props();
</script>

<div class="flex flex-wrap items-start justify-between gap-4 mb-6">
  <div class="min-w-0 flex-1 basis-60">
    <div class="flex items-center gap-2.5">
      <h1 class="text-xl font-semibold text-base-content">{title}</h1>
      {#if count !== undefined && count !== null}
        <span class="badge badge-ghost badge-sm font-mono">{count.toLocaleString()}</span>
      {/if}
    </div>
    {#if subtitle}
      <p class="text-sm text-base-content/65 mt-0.5">{subtitle}</p>
    {/if}
  </div>
  {#if children}{@render children()}{/if}
</div>
