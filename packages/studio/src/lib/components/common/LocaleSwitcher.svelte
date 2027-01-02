<script lang="ts">
import { Languages } from '@lucide/svelte';
import { api } from '#lib/api.js';
import { CHECKED_LANGUAGES } from '@zveltio/ui/languages';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

interface Props {
  collapsed?: boolean;
}
let { collapsed = false }: Props = $props();

const labels: Record<string, () => string> = {
  en: () => m['shell.localeEn'](),
  ro: () => m['shell.localeRo'](),
  fr: () => m['shell.localeFr'](),
  de: () => m['shell.localeDe'](),
  es: () => m['shell.localeEs'](),
  it: () => m['shell.localeIt'](),
  pl: () => m['shell.localePl'](),
  nl: () => m['shell.localeNl'](),
  hu: () => m['shell.localeHu'](),
};

const checked = i18n.locales.filter((l) => CHECKED_LANGUAGES.includes(l));
const unchecked = i18n.locales.filter((l) => !CHECKED_LANGUAGES.includes(l));

function choose(e: Event) {
  const language = (e.currentTarget as HTMLSelectElement).value;
  // Another language is another file: offline, the page stays as it is and says so.
  i18n.setLocale(language).catch(() => toast.error(m['common.loadFailed']()));
  // What the engine writes to this person follows it. The page has changed either way.
  api
    .fetch('/api/auth/update-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language }),
    })
    .catch(() => {});
}
</script>

{#snippet choices(nameOf: (locale: string) => string)}
  {#each checked as loc (loc)}
    <option value={loc}>{nameOf(loc)}</option>
  {/each}
  <optgroup label={m['shell.localesUnchecked']()}>
    {#each unchecked as loc (loc)}
      <option value={loc}>{nameOf(loc)}</option>
    {/each}
  </optgroup>
{/snippet}

<div class="px-2 py-0.5">
  <label
    class="
      flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[12px] font-medium w-full
      text-base-content/65 hover:bg-base-300 hover:text-base-content transition-colors
      focus-within:outline-2 focus-within:outline-primary
      {collapsed ? 'justify-center' : ''}
    "
    title={m['shell.language']()}
  >
    <Languages size={16} class="shrink-0" aria-hidden="true" />
    {#if !collapsed}
      <span class="leading-none shrink-0">{m['shell.language']()}</span>
      <select
        class="select select-xs select-ghost flex-1 min-w-0 max-w-[7rem] ml-auto font-medium"
        aria-label={m['shell.language']()}
        value={i18n.locale}
        onchange={choose}
      >
        {@render choices((loc) => labels[loc]?.() ?? loc)}
      </select>
    {:else}
      <select
        class="select select-xs select-ghost w-10 px-0 text-center"
        aria-label={m['shell.language']()}
        value={i18n.locale}
        onchange={choose}
      >
        {@render choices((loc) => loc.toUpperCase())}
      </select>
    {/if}
  </label>
</div>
