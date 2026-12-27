<script lang="ts">
/**
 * The mails the engine writes to a person about their account, one language at a
 * time. A changed text is saved in place of the engine's own (the
 * `account_mail_texts` setting); putting the engine's back removes it.
 */
import { onMount } from 'svelte';
import { api, settingsApi } from '#lib/api.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

interface Text {
  subject: string;
  body: string;
}
interface Mail {
  id: string;
  texts: Record<string, Text>;
  placeholders: string[];
  required: string[];
}
type Replaced = Record<string, Record<string, Text>>;

const NAMES: Record<string, () => string> = {
  reset_password: () => m['settings.mails.reset_password'](),
  verify_email: () => m['settings.mails.verify_email'](),
  sign_in_link: () => m['settings.mails.sign_in_link'](),
  sign_in_code: () => m['settings.mails.sign_in_code'](),
  invitation: () => m['settings.mails.invitation'](),
  factor_changed: () => m['settings.mails.factor_changed'](),
  account_blocked: () => m['settings.mails.account_blocked'](),
  account_blocked_until: () => m['settings.mails.account_blocked_until'](),
  account_unblocked: () => m['settings.mails.account_unblocked'](),
  new_browser: () => m['settings.mails.new_browser'](),
};

let mails = $state.raw<Mail[]>([]);
let replaced = $state.raw<Replaced>({});
let id = $state('');
let language = $state(i18n.locale);
let subject = $state('');
let body = $state('');
let loadError = $state('');
let saving = $state(false);

const mail = $derived(mails.find((x) => x.id === id));
const languages = $derived(Object.keys(mail?.texts ?? {}));
const inForce = $derived(replaced[id]?.[language] ?? mail?.texts[language]);
const changed = $derived(!!inForce && (subject !== inForce.subject || body !== inForce.body));
const languageName = (code: string) =>
  new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(code) ?? code;

function show() {
  subject = inForce?.subject ?? '';
  body = inForce?.body ?? '';
}

async function load() {
  try {
    const [list, all] = await Promise.all([
      api.get<{ mails: Mail[] }>('/api/settings/account-mails'),
      settingsApi.getAll(),
    ]);
    mails = list.mails;
    replaced = (all.account_mail_texts as Replaced | null) ?? {};
    id ||= mails[0]?.id ?? '';
    loadError = '';
    show();
  } catch (err) {
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  }
}

/** The whole setting, read again first: another administrator may have changed another mail. */
async function write(text: Text | null) {
  saving = true;
  try {
    const now = ((await settingsApi.getAll()).account_mail_texts as Replaced | null) ?? {};
    const { [language]: _, ...others } = now[id] ?? {};
    await settingsApi.updateBulk({
      account_mail_texts: { ...now, [id]: text ? { ...others, [language]: text } : others },
    });
    toast.success(m['settings.saved']());
    await load();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    saving = false;
  }
}

onMount(load);
</script>

<section class="space-y-4 border-t border-base-300 pt-4" aria-labelledby="account-mails-title">
  <div>
    <h3 id="account-mails-title" class="font-semibold">{m['settings.mails.title']()}</h3>
    <p class="text-sm text-base-content/65">{m['settings.mails.intro']()}</p>
  </div>
  {#if loadError}
    <div class="alert alert-error" role="alert">
      <span>{loadError}</span>
      <button type="button" class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
    </div>
  {:else if mail}
    <div class="grid gap-4 sm:grid-cols-2">
      <div class="form-control">
        <label class="label" for="account-mail"><span class="label-text font-medium">{m['settings.mails.which']()}</span></label>
        <select id="account-mail" class="select w-full" bind:value={id} onchange={show}>
          {#each mails as x (x.id)}
            <option value={x.id}>{NAMES[x.id]?.() ?? x.id}</option>
          {/each}
        </select>
      </div>
      <div class="form-control">
        <label class="label" for="account-mail-language"><span class="label-text font-medium">{m['shell.language']()}</span></label>
        <select id="account-mail-language" class="select w-full" bind:value={language} onchange={show}>
          {#each languages as code (code)}
            <option value={code}>{languageName(code)}</option>
          {/each}
        </select>
      </div>
    </div>
    <div class="form-control">
      <label class="label" for="account-mail-subject"><span class="label-text font-medium">{m['settings.mails.subject']()}</span></label>
      <input id="account-mail-subject" class="input w-full" maxlength="200" bind:value={subject} />
    </div>
    <div class="form-control">
      <label class="label" for="account-mail-body"><span class="label-text font-medium">{m['settings.mails.body']()}</span></label>
      <textarea id="account-mail-body" class="textarea w-full" rows="9" maxlength="5000" bind:value={body} aria-describedby="account-mail-hint"></textarea>
      <p id="account-mail-hint" class="text-xs text-base-content/65 mt-1">
        {m['settings.mails.placeholders']({ list: mail.placeholders.map((p) => `{${p}}`).join(', ') })}
        {#if mail.required.length > 0}
          {m['settings.mails.required']({ list: mail.required.map((p) => `{${p}}`).join(', ') })}
        {/if}
      </p>
    </div>
    <div class="flex flex-wrap gap-2">
      <button type="button" class="btn btn-sm btn-primary" disabled={!changed || saving} onclick={() => write({ subject, body })}>
        {m['settings.mails.save']()}
      </button>
      {#if replaced[id]?.[language]}
        <button type="button" class="btn btn-sm btn-ghost" disabled={saving} onclick={() => write(null)}>
          {m['settings.mails.restore']()}
        </button>
      {/if}
    </div>
  {/if}
</section>
