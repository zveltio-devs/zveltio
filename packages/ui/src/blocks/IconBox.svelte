<script lang="ts">
/**
 * An icon over a title and a line of text (`@zveltio/ui/blocks`), the unit of
 * a features row. The title links when `href` is set. Without a `path` the box
 * draws its text alone.
 */
import { isThemeColor } from '../theme.js';
import { safeHref } from './href.js';

let {
  path = '',
  title = '',
  text = '',
  href = '',
  color = '',
  size = 40,
  align = 'center',
}: {
  path?: string;
  title?: string;
  text?: string;
  href?: string;
  color?: string;
  size?: number;
  align?: 'left' | 'center';
} = $props();

const own = $derived(isThemeColor(color));
const link = $derived(href.trim() ? safeHref(href) : '');
</script>

<div class={['flex flex-col gap-3', align === 'left' ? 'items-start text-left' : 'items-center text-center']}>
  {#if path}
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      class={own ? undefined : 'text-primary'}
      style:color={own ? color : undefined}
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"><path d={path} /></svg>
  {/if}
  {#if title}
    <h3 class="text-lg font-semibold">
      {#if link}<a href={link} class="link link-hover">{title}</a>{:else}{title}{/if}
    </h3>
  {/if}
  {#if text}<p class="opacity-70">{text}</p>{/if}
</div>
