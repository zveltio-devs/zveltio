<script lang="ts">
/**
 * Days, hours, minutes and seconds left until a moment (`@zveltio/ui/blocks`).
 *
 * The clock is the reader's: the server draws dashes and the browser fills
 * them in once mounted, so a page cached for an hour never shows a stale
 * count. Unit names come from the reader's language (`Intl`, the page's
 * `lang`), so a site needs no translation for them. Once the moment has passed
 * it shows `expiredText`, or zeros when there is none.
 */
import { onMount } from 'svelte';

let {
  target,
  label = '',
  expiredText = '',
}: {
  /** The moment, as milliseconds since the epoch. */
  target: number;
  label?: string;
  expiredText?: string;
} = $props();

const UNITS = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
] as const;

let now = $state<number | null>(null);
let lang = $state<string | undefined>(undefined);

onMount(() => {
  lang = document.documentElement.lang || undefined;
  now = Date.now();
  const timer = setInterval(() => (now = Date.now()), 1000);
  return () => clearInterval(timer);
});

const left = $derived(now === null ? null : Math.max(0, target - now));

/** `n` split into a figure and its unit name, in the reader's language. */
function unitName(unit: string, n: number): string {
  try {
    const parts = new Intl.NumberFormat(lang, {
      style: 'unit',
      unit,
      unitDisplay: 'long',
    }).formatToParts(n);
    return parts
      .filter((p) => p.type === 'unit')
      .map((p) => p.value)
      .join('');
  } catch {
    return unit;
  }
}

const cells = $derived(
  UNITS.map(([unit, ms], i) => {
    // Before mount the reader's language is not known yet: no name, so the
    // server's and the browser's first drawing agree.
    if (left === null) return { unit, value: '--', name: '' };
    const above = i === 0 ? Number.POSITIVE_INFINITY : UNITS[i - 1][1];
    const n = Math.floor((left % above) / ms);
    return { unit, value: String(n).padStart(i === 0 ? 1 : 2, '0'), name: unitName(unit, n) };
  }),
);
</script>

<div class="text-center">
  {#if label}<p class="mb-3 font-semibold">{label}</p>{/if}
  {#if left === 0 && expiredText}
    <p class="text-2xl font-bold">{expiredText}</p>
  {:else}
    <div class="inline-flex flex-wrap justify-center gap-3" role="timer" aria-live="off">
      {#each cells as cell (cell.unit)}
        <div class="bg-base-200 rounded-box min-w-20 px-3 py-4">
          <p class="text-3xl font-bold tabular-nums">{cell.value}</p>
          <p class="mt-1 min-h-4 text-xs opacity-60">{cell.name}</p>
        </div>
      {/each}
    </div>
  {/if}
</div>
