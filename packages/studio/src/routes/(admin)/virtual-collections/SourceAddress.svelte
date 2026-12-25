<script lang="ts">
/** Where a source answers and the credential it takes: the instance's own, or a tenant's. */
import { m } from '#lib/i18n.svelte.js';
import type { AuthType } from './types.js';

let {
  url = $bindable(),
  authType = $bindable(),
  authValue = $bindable(),
  stored,
  keptHint,
}: {
  url: string;
  authType: AuthType;
  authValue: string;
  /** What the engine holds now; it never says the credential. */
  stored?: { source_url?: string; auth_type?: AuthType } | null;
  keptHint: string;
} = $props();

const server = (raw: string) => URL.parse(raw.trim())?.origin;
// The engine keeps a stored credential for the server it was given for, and no other.
const keepsCredential = $derived(
  !!stored &&
    stored.auth_type === authType &&
    authType !== 'none' &&
    server(stored.source_url ?? '') === server(url),
);
</script>

<div class="form-control">
  <label class="label" for="vc-source-url"><span class="label-text">{m['virtualCollections.sourceUrl']()}</span></label>
  <input id="vc-source-url" type="url" class="input font-mono w-full" placeholder="https://api.example.com/v1" bind:value={url} required />
</div>
<div class="grid gap-4 sm:grid-cols-2">
  <div class="form-control">
    <label class="label" for="vc-auth-type"><span class="label-text">{m['virtualCollections.authType']()}</span></label>
    <select id="vc-auth-type" class="select w-full" bind:value={authType}>
      <option value="none">{m['virtualCollections.authNone']()}</option>
      <option value="bearer">Bearer token</option>
      <option value="api_key">{m['virtualCollections.authApiKeyHeader']()}</option>
      <option value="basic">Basic auth</option>
    </select>
  </div>
  {#if authType !== 'none'}
    <div class="form-control">
      <label class="label" for="vc-auth-value"><span class="label-text">{m['virtualCollections.authValue']()}</span></label>
      <input
        id="vc-auth-value"
        class="input w-full"
        type="password"
        autocomplete="off"
        placeholder={authType === 'basic' ? 'user:password' : 'token'}
        bind:value={authValue}
        required={!keepsCredential}
        aria-describedby={keepsCredential ? 'vc-auth-value-hint' : undefined}
      />
      {#if keepsCredential}
        <p id="vc-auth-value-hint" class="text-xs text-base-content/65 mt-1">{keptHint}</p>
      {/if}
    </div>
  {/if}
</div>
