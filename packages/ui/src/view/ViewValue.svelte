<script lang="ts">
/**
 * One value as a view shows it. A `richtext` value is untrusted (ADR 0042
 * decision 10): in a `block` (a record's own fields) it is drawn inert in a
 * sandboxed frame (`ViewRichText`), elsewhere it is its text. A `file` value is
 * its files' names, each opening the file as the user. A relation is the names
 * of the records it links; one the reader may not read stays its id.
 */
import type { Field, Tone, ViewScope } from '@zveltio/sdk/view';
import { cellText, isBlank } from './labels.js';
import { i18n } from './host.js';
import { elapsed, linkedLabel, linksTo, type ViewHost } from './engine.js';
import ViewFiles from './ViewFiles.svelte';
import ViewRichText from './ViewRichText.svelte';
import { htmlText } from './untrusted-html.js';

interface Props {
  value: unknown;
  hint: Exclude<Field, string> | null;
  type?: string;
  /** The collection field, for its choice labels (ADR 0073). */
  field?: object;
  /** A record's own field, with room to draw it whole (a detail), not a cell. */
  block?: boolean;
  /** With `scope` (`$record` the record shown), what a `richtext` field's `remote` needs. */
  host?: ViewHost;
  scope?: ViewScope;
}
const { value, hint, type, field, block = false, host, scope }: Props = $props();
const target = $derived(linksTo(field));
const links = $derived(
  target ? (Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string') : [],
);
/** Labels by id, for the ids shown now; `null` until they are read. */
let names = $state<Map<string, string | undefined> | null>(null);
/** As text, so a list read again with the same links asks nothing. */
const wanted = $derived(JSON.stringify([target, links]));
$effect(() => {
  const [to, ids] = JSON.parse(wanted) as [string | null, string[]];
  names = null;
  if (!to || !ids.length) return;
  let live = true;
  Promise.all(ids.map(async (id) => [id, await linkedLabel(to, id)] as const)).then(
    (read) => {
      if (live) names = new Map(read);
    },
    () => {
      if (live) names = new Map();
    },
  );
  return () => {
    live = false;
  };
});
const text = $derived(
  cellText(
    { type, translations: (field as { translations?: unknown } | undefined)?.translations },
    value,
    i18n.locale,
  ),
);

const TONE: Record<Tone, string> = {
  neutral: 'badge-neutral',
  info: 'badge-info',
  success: 'badge-success',
  warning: 'badge-warning',
  danger: 'badge-error',
  muted: 'badge-ghost',
};
// Own keys only: a value `constructor` or `toString` is not a tone.
const tone = $derived(
  hint?.tones && Object.hasOwn(hint.tones, String(value)) ? hint.tones[String(value)] : undefined,
);
</script>

{#if isBlank(value)}
  <span class="text-base-content/40">—</span>
{:else if links.length}
  {names ? links.map((id) => names?.get(id) ?? id).join(', ') : '…'}
{:else if type === 'richtext'}
  {#if block}<ViewRichText html={value} remote={hint?.remote} {host} {scope} />{:else}{htmlText(value)}{/if}
{:else if type === 'file'}
  <ViewFiles {value} />
{:else if block && type === 'textarea'}
  <span class="whitespace-pre-wrap">{String(value)}</span>
{:else if hint?.display === 'badge' || tone}
  <span class={`badge badge-sm ${tone ? TONE[tone] : 'badge-ghost'}`}>{text}</span>
{:else if hint?.display === 'flag' || typeof value === 'boolean'}
  <span>{value ? '✓' : '—'}</span>
{:else if hint?.display === 'mono'}
  <code class="font-mono text-xs">{text}</code>
{:else if hint?.display === 'elapsed'}
  <span title={String(value)}>{elapsed(value)}</span>
{:else}
  {text}
{/if}
