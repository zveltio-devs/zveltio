<script lang="ts">
import { api } from '#lib/api.js';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { certificatesIn, PROTOCOLS, readMetadata, type SsoProvider } from '#lib/sso.js';
import { reason } from '#lib/utils/reason.js';

/**
 * A provider, new or edited. The protocol and the issuer are its identity: they
 * are chosen once. An optional value once saved can be changed, not emptied,
 * because the engine keeps what an edit does not name.
 */
let {
  editing,
  onclose,
  onsaved,
}: {
  editing: SsoProvider | null;
  onclose: () => void;
  onsaved: (p: SsoProvider) => void;
} = $props();

// The form is made anew for each provider it opens on.
// svelte-ignore state_referenced_locally
const was = editing;
let protocol = $state<'saml' | 'oidc'>(was?.protocol ?? 'oidc');
let f = $state({
  name: was?.name ?? '',
  domain: was?.domain ?? '',
  issuer: was?.issuer ?? '',
  ssoUrl: was?.ssoUrl ?? '',
  certificates: was?.certificates?.join('\n') ?? '',
  nameIdFormat: was?.nameIdFormat ?? '',
  clientId: was?.clientId ?? '',
  clientSecret: '',
  scopes: was?.scopes?.join(' ') ?? '',
  mapEmail: was?.mapping?.email ?? '',
  mapName: was?.mapping?.name ?? '',
});
let problem = $state('');
let saving = $state(false);

async function fromFile(input: HTMLInputElement) {
  const file = input.files?.[0];
  if (!file) return;
  const read = readMetadata(await file.text());
  input.value = '';
  if (!read) {
    problem = m['sso.metadataUnread']();
    return;
  }
  problem = '';
  if (!was) f.issuer = read.issuer;
  f.ssoUrl = read.ssoUrl;
  if (read.certificates.length > 0) f.certificates = read.certificates.join('\n');
}

function body(): Record<string, unknown> {
  const mapping = {
    ...(f.mapEmail.trim() ? { email: f.mapEmail.trim() } : {}),
    ...(f.mapName.trim() ? { name: f.mapName.trim() } : {}),
  };
  const scopes = f.scopes.split(/[\s,]+/).filter(Boolean);
  return {
    name: f.name.trim(),
    domain: f.domain.trim(),
    ...(was ? {} : { protocol, issuer: f.issuer.trim() }),
    ...(was?.mapping || Object.keys(mapping).length > 0 ? { mapping } : {}),
    ...(protocol === 'saml'
      ? {
          ssoUrl: f.ssoUrl.trim(),
          certificates: certificatesIn(f.certificates),
          ...(f.nameIdFormat.trim() ? { nameIdFormat: f.nameIdFormat.trim() } : {}),
        }
      : {
          clientId: f.clientId.trim(),
          ...(f.clientSecret ? { clientSecret: f.clientSecret } : {}),
          ...(scopes.length > 0 ? { scopes } : {}),
        }),
  };
}

async function save() {
  problem = '';
  if (protocol === 'saml' && certificatesIn(f.certificates).length === 0) {
    problem = m['sso.noCertificate']();
    return;
  }
  saving = true;
  try {
    onsaved(
      was
        ? await api.patch<SsoProvider>(`/api/admin/sso-providers/${was.id}`, body())
        : await api.post<SsoProvider>('/api/admin/sso-providers', body()),
    );
  } catch (err) {
    problem = reason(err, m['common.saveFailed']());
  } finally {
    saving = false;
  }
}
</script>

{#snippet text(
  key: 'name' | 'domain' | 'issuer' | 'ssoUrl' | 'nameIdFormat' | 'clientId' | 'scopes' | 'mapEmail' | 'mapName',
  label: string,
  opts: { hint?: string; required?: boolean; placeholder?: string; type?: string; fixed?: boolean } = {},
)}
  <div class="form-control">
    <label class="label" for="sso-{key}"><span class="label-text font-medium">{label}</span></label>
    <input
      id="sso-{key}"
      type={opts.type ?? 'text'}
      class="input w-full"
      placeholder={opts.placeholder}
      required={opts.required}
      disabled={opts.fixed}
      autocomplete="off"
      aria-describedby={opts.hint ? `sso-${key}-hint` : undefined}
      bind:value={f[key]}
    />
    {#if opts.hint}<p id="sso-{key}-hint" class="text-xs text-base-content/65 mt-1">{opts.hint}</p>{/if}
  </div>
{/snippet}

<Modal open title={was ? m['sso.edit']({ name: was.name }) : m['sso.add']()} size="lg" onClose={onclose} onSubmit={save}>
  <div class="space-y-4">
    {#if !was}
      <div class="form-control">
        <label class="label" for="sso-protocol"><span class="label-text font-medium">{m['sso.protocol']()}</span></label>
        <select id="sso-protocol" class="select w-full" bind:value={protocol}>
          <option value="oidc">{PROTOCOLS.oidc}</option>
          <option value="saml">{PROTOCOLS.saml}</option>
        </select>
        <p class="text-xs text-base-content/65 mt-1">{m['sso.protocolHint']()}</p>
      </div>
    {/if}
    {@render text('name', m['common.col.name'](), { required: true, placeholder: 'Okta', hint: m['sso.nameHint']() })}
    {@render text('domain', m['sso.domain'](), { required: true, placeholder: 'example.com', hint: m['sso.domainHint']() })}

    {#if protocol === 'saml'}
      <div class="form-control">
        <label class="label" for="sso-metadata"><span class="label-text font-medium">{m['sso.metadata']()}</span></label>
        <input
          id="sso-metadata"
          type="file"
          accept=".xml,application/xml,text/xml,application/samlmetadata+xml"
          class="file-input w-full"
          onchange={(e) => fromFile(e.currentTarget)}
        />
        <p class="text-xs text-base-content/65 mt-1">{m['sso.metadataHint']()}</p>
      </div>
      {@render text('issuer', m['sso.entityId'](), { required: true, fixed: !!was })}
      {@render text('ssoUrl', m['sso.ssoUrl'](), { required: true, type: 'url', placeholder: 'https://' })}
      <div class="form-control">
        <label class="label" for="sso-cert"><span class="label-text font-medium">{m['sso.certificate']()}</span></label>
        <textarea
          id="sso-cert"
          class="textarea w-full font-mono text-xs"
          rows="5"
          placeholder="-----BEGIN CERTIFICATE-----"
          required
          bind:value={f.certificates}
        ></textarea>
        <p class="text-xs text-base-content/65 mt-1">{m['sso.certificateHint']()}</p>
      </div>
    {:else}
      {@render text('issuer', m['sso.issuer'](), { required: true, type: 'url', placeholder: 'https://example.okta.com', fixed: !!was, hint: m['sso.issuerHint']() })}
      {@render text('clientId', m['sso.clientId'](), { required: true })}
      <div class="form-control">
        <label class="label" for="sso-secret"><span class="label-text font-medium">{m['sso.clientSecret']()}</span></label>
        <input
          id="sso-secret"
          type="password"
          class="input w-full"
          autocomplete="off"
          required={!was}
          bind:value={f.clientSecret}
        />
        {#if was}<p class="text-xs text-base-content/65 mt-1">{m['sso.secretKept']()}</p>{/if}
      </div>
    {/if}

    <details class="collapse collapse-arrow border border-base-300">
      <summary class="collapse-title text-sm font-medium">{m['sso.more']()}</summary>
      <div class="collapse-content space-y-4">
        {@render text('mapEmail', m['sso.mapEmail'](), { placeholder: 'email', hint: m['sso.mapHint']() })}
        {@render text('mapName', m['sso.mapName'](), { placeholder: 'name' })}
        {#if protocol === 'saml'}
          {@render text('nameIdFormat', m['sso.nameIdFormat'](), { required: !!was?.nameIdFormat, placeholder: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress' })}
        {:else}
          {@render text('scopes', m['sso.scopes'](), { required: !!was?.scopes?.length, placeholder: 'openid email profile' })}
        {/if}
      </div>
    </details>

    {#if problem}<p role="alert" class="text-error text-sm">{problem}</p>{/if}
  </div>
  <div class="modal-action">
    <button type="button" class="btn btn-ghost" onclick={onclose}>{m['common.cancel']()}</button>
    <button type="submit" class="btn btn-primary" disabled={saving}>
      {#if saving}<span class="loading loading-spinner loading-sm"></span>{/if}
      {m['common.save']()}
    </button>
  </div>
</Modal>
