<script lang="ts">
/**
 * One colour of a block (ADR 0077 decision 5): the theme's colours first, then
 * "my own value". A theme colour is stored by name (`primary`), so the block
 * follows the theme when it changes and in dark mode; an own value is any CSS
 * colour the page draws (`cssColor`).
 */
import { type Theme, type ThemeColor, cssColor, isThemeToken } from '@zveltio/sdk/theme';
import { themeName, themeStyle } from '@zveltio/ui/theme';
import { useHost } from '../host.js';

const { m } = useHost();

let {
  label,
  value,
  tokens,
  theme = null,
  onChange,
}: {
  label: string;
  /** The stored colour; `undefined` or empty when the block sets none. */
  value: string | undefined;
  tokens: readonly ThemeColor[];
  /** The theme the swatches are drawn with: the site's. */
  theme?: Theme | null;
  onChange: (value: string | undefined) => void;
} = $props();

/** The author asked for the own-value row; a stored own value shows it anyway. */
let opened = $state(false);
const token = $derived(isThemeToken(value) ? value : null);
const own = $derived(opened || (!!value && !token));
/** The stored token is always among the choices, so the panel shows what is set. */
const offered = $derived(token && !tokens.includes(token) ? [token, ...tokens] : tokens);
/** The native picker takes `#rrggbb` only. */
const picker = $derived(/^#[0-9a-f]{6}$/i.test(value ?? '') ? value : '#000000');
const valid = $derived(!value || cssColor(value) !== undefined);

function pick(next: string | undefined) {
  opened = false;
  onChange(next);
}
</script>

<div role="group" aria-label={label}>
  <div class="mb-1 flex items-baseline justify-between gap-2 text-[10px] text-base-content/65">
    <span>{label}</span>
    <span class="font-mono">{value || m['pageBuilder.themeDefault']!()}</span>
  </div>
  <div class="flex flex-wrap gap-1" data-theme={themeName(theme)} style={themeStyle(theme)}>
    <button
      type="button"
      class="grid size-6 place-items-center rounded border border-base-content/20 text-xs"
      class:outline-2={!value}
      class:outline-primary={!value}
      title={m['pageBuilder.themeDefault']!()}
      aria-label={m['pageBuilder.themeDefault']!()}
      aria-pressed={!value}
      onclick={() => pick(undefined)}>×</button>
    {#each offered as t (t)}
      <button
        type="button"
        data-token={t}
        class="size-6 rounded border border-base-content/20"
        class:outline-2={token === t}
        class:outline-primary={token === t}
        class:outline-offset-1={token === t}
        style:background-color={cssColor(t)}
        title={t}
        aria-label={t}
        aria-pressed={token === t}
        onclick={() => pick(t)}></button>
    {/each}
  </div>
  {#if own}
    <div class="mt-1 flex items-center gap-1">
      <input
        type="color"
        class="h-6 w-8 shrink-0 cursor-pointer rounded border border-base-300 p-0.5"
        aria-label={`${label}: ${m['pageBuilder.ownValue']!()}`}
        value={picker}
        oninput={(e) => {
          opened = true;
          onChange(e.currentTarget.value);
        }}
      />
      <input
        class="input input-xs flex-1 font-mono"
        class:input-error={!valid}
        aria-label={m['pageBuilder.ownValue']!()}
        aria-invalid={!valid}
        value={value ?? ''}
        oninput={(e) => {
          opened = true;
          onChange(e.currentTarget.value.trim() || undefined);
        }}
      />
    </div>
    {#if !valid}<p class="mt-0.5 text-[10px] text-error">{m['pageBuilder.notAColor']!()}</p>{/if}
  {:else}
    <button type="button" class="btn btn-ghost btn-xs mt-0.5 px-1 text-[10px]" onclick={() => (opened = true)}>
      {m['pageBuilder.ownValue']!()}
    </button>
  {/if}
</div>
