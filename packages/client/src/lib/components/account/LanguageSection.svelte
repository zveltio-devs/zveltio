<script lang="ts">
import { CHECKED_LANGUAGES, languageName } from '@zveltio/ui/languages';
import { i18n, m } from '#lib/i18n.svelte.js';
import { workspaceFetch } from '#lib/tenant.js';

/** The language of the App here, and of what the engine writes to this person. */
let { engineUrl }: { engineUrl: string } = $props();

const checked = i18n.locales.filter((l) => CHECKED_LANGUAGES.includes(l));
const unchecked = i18n.locales.filter((l) => !CHECKED_LANGUAGES.includes(l));
let problem = $state(false);

async function choose(e: Event & { currentTarget: HTMLSelectElement }) {
  const language = e.currentTarget.value;
  const shown = await i18n.setLocale(language).then(
    () => true,
    () => false,
  );
  const res = await workspaceFetch(fetch)(`${engineUrl}/api/auth/update-user`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language }),
  }).catch(() => null);
  problem = !shown || !res?.ok;
}
</script>

<div class="card bg-base-100 shadow">
  <div class="card-body gap-3">
    <h2 class="card-title" id="account-language">{m['account.language']()}</h2>
    <p class="text-sm text-base-content/70">{m['account.language_intro']()}</p>
    {#if problem}<div role="alert" class="alert alert-error text-sm">{m['account.language_failed']()}</div>{/if}
    <select class="select w-full" aria-labelledby="account-language" value={i18n.locale} onchange={choose}>
      {#each checked as l (l)}<option value={l} lang={l}>{languageName(l)}</option>{/each}
      <optgroup label={m['account.languages_unchecked']()}>
        {#each unchecked as l (l)}<option value={l} lang={l}>{languageName(l)}</option>{/each}
      </optgroup>
    </select>
  </div>
</div>
