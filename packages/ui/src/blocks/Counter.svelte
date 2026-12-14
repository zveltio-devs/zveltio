<script lang="ts">
/**
 * A figure that counts up when it scrolls into view (`@zveltio/ui/blocks`).
 *
 * The server and a visitor whose script never runs see the final figure: the
 * count is an enhancement. It runs only for a counter that starts below the
 * fold, so a figure already on screen never jumps back to zero, and never for
 * a reader who asked for reduced motion.
 */
import { onMount } from 'svelte';

let {
  value,
  prefix = '',
  suffix = '',
  label = '',
  duration = 1500,
}: {
  value: number;
  prefix?: string;
  suffix?: string;
  label?: string;
  /** Milliseconds the count takes. */
  duration?: number;
} = $props();

/** Decimals as authored, so 4.5 counts in tenths and 120 in whole numbers. */
const decimals = $derived(Math.min((String(value).split('.')[1] ?? '').length, 3));
let shown = $state<number | null>(null);
let el: HTMLElement | undefined = $state();

onMount(() => {
  if (!el || typeof IntersectionObserver === 'undefined') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  let frame = 0;
  let first = true;
  const io = new IntersectionObserver((entries) => {
    const seen = entries.some((e) => e.isIntersecting);
    if (first) {
      first = false;
      if (seen) {
        io.disconnect();
        return;
      }
      shown = 0;
      return;
    }
    if (!seen) return;
    io.disconnect();
    const start = performance.now();
    const ms = Math.max(0, duration);
    const step = (t: number) => {
      const p = ms === 0 ? 1 : Math.min((t - start) / ms, 1);
      shown = value * (1 - (1 - p) ** 3);
      if (p < 1) frame = requestAnimationFrame(step);
      else shown = null;
    };
    frame = requestAnimationFrame(step);
  });
  io.observe(el);
  return () => {
    io.disconnect();
    cancelAnimationFrame(frame);
  };
});
</script>

<div bind:this={el} class="text-center">
  <p class="text-4xl font-bold tabular-nums">
    {prefix}{(shown ?? value).toFixed(decimals)}{suffix}
  </p>
  {#if label}<p class="mt-1 text-sm opacity-60">{label}</p>{/if}
</div>
