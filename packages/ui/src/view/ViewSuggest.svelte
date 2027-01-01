<script lang="ts">
/**
 * A text or `tags` field with the view's `suggest`: typed freely, while the
 * records of a collection are offered, read as the user. Choosing one writes
 * its `value` field: over the whole text, or, for `tags`, over the word after
 * the last comma.
 */
import { m } from './host.js';
import { listRecords, type SuggestHint } from './engine.js';
import { tagsText } from '../fields.js';

interface Props {
  suggest: SuggestHint;
  value: unknown;
  id: string;
  /** A list of words separated by commas. */
  tags: boolean;
  onchange: (text: string) => void;
}
const { suggest, value, id, tags, onchange }: Props = $props();

let options = $state<{ value: string; label: string }[]>([]);
let active = $state(-1);
let input = $state<HTMLInputElement>();
const text = $derived(value === null || value === undefined ? '' : tagsText(value));
const before = (t: string) => (tags ? t.slice(0, t.lastIndexOf(',') + 1) : '');
const word = (t: string) => t.slice(before(t).length).trim();

let seq = 0;
function offer(t: string) {
  const mine = ++seq;
  active = -1;
  const q = word(t);
  if (!q) {
    options = [];
    return;
  }
  listRecords(suggest.collection, { page: 1, limit: 8, search: q }).then(
    (res) => {
      if (mine !== seq) return;
      const taken = new Set(
        before(t)
          .split(',')
          .map((x) => x.trim().toLowerCase()),
      );
      options = res.records
        .map((r) => ({
          value: String(r[suggest.value] ?? ''),
          label: suggest.label ? String(r[suggest.label] ?? '') : '',
        }))
        .filter((o) => o.value && !taken.has(o.value.toLowerCase()));
    },
    () => {
      if (mine === seq) options = [];
    },
  );
}

function choose(picked: string) {
  const kept = before(text);
  onchange(tags ? `${kept}${kept ? ' ' : ''}${picked}, ` : picked);
  close();
  input?.focus();
}

function close() {
  seq++;
  options = [];
  active = -1;
}

function key(e: KeyboardEvent) {
  if (!options.length) return;
  if (e.key === 'ArrowDown') active = (active + 1) % options.length;
  else if (e.key === 'ArrowUp') active = (active <= 0 ? options.length : active) - 1;
  else if (e.key === 'Enter' && active >= 0) choose(options[active].value);
  else if (e.key === 'Escape') close();
  else return;
  e.preventDefault();
  e.stopPropagation();
}
</script>

<div
  class="relative"
  data-testid="view-suggest"
  onfocusout={(e) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) close();
  }}
>
  <input
    bind:this={input}
    {id}
    class="input input-bordered w-full"
    role="combobox"
    autocomplete="off"
    aria-expanded={options.length > 0}
    aria-controls={`${id}-options`}
    aria-activedescendant={active >= 0 ? `${id}-option-${active}` : undefined}
    value={text}
    oninput={(e) => {
      const t = e.currentTarget.value;
      onchange(t);
      offer(t);
    }}
    onkeydown={key}
  />
  {#if options.length}
    <ul
      id={`${id}-options`}
      role="listbox"
      aria-label={m['common.search']()}
      class="menu bg-base-100 border border-base-200 rounded-box w-full max-h-60 overflow-auto absolute z-10"
    >
      {#each options as o, i (o.value)}
        <li id={`${id}-option-${i}`} role="option" aria-selected={i === active}>
          <button
            type="button"
            tabindex="-1"
            class={{ 'menu-active': i === active }}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => choose(o.value)}
          >
            {o.label ? `${o.label} (${o.value})` : o.value}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>
