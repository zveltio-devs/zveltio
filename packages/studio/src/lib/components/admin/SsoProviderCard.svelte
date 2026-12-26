<script lang="ts">
import { Copy, Pencil, Trash2 } from '@lucide/svelte';
import { api } from '#lib/api.js';
import { copyText } from '#lib/clipboard.js';
import { m } from '#lib/i18n.svelte.js';
import { PROTOCOLS, type SsoProvider, signInLink } from '#lib/sso.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { reason } from '#lib/utils/reason.js';

/** One provider: what the identity provider is given, the proof of the domain, the link people use. */
let {
  provider: p,
  onedit,
  ondelete,
  onverified,
}: {
  provider: SsoProvider;
  onedit: () => void;
  ondelete: () => void;
  onverified: (p: SsoProvider) => void;
} = $props();

let checking = $state(false);
let missing = $state(false);

const given = $derived(
  p.protocol === 'saml'
    ? [
        [m['sso.spEntityId'](), p.serviceProvider.entityId],
        [m['sso.spAcs'](), p.serviceProvider.acsUrl],
        [m['sso.spMetadata'](), p.serviceProvider.metadataUrl],
      ]
    : [[m['sso.redirectUri'](), p.serviceProvider.redirectUri]],
);

async function copy(text: string) {
  if (await copyText(text)) toast.success(m['common.copied']());
}

async function verify() {
  checking = true;
  missing = false;
  try {
    onverified(await api.post<SsoProvider>(`/api/admin/sso-providers/${p.id}/verify-domain`, {}));
    toast.success(m['sso.domainProven']());
  } catch (err) {
    if ((err as { code?: string }).code === 'domain_not_verified') missing = true;
    else toast.error(reason(err, m['common.failed']()));
  } finally {
    checking = false;
  }
}
</script>

{#snippet value(label: string, text: string)}
  <div>
    <dt class="text-xs text-base-content/65">{label}</dt>
    <dd class="flex items-start gap-1">
      <code class="text-xs break-all select-all py-1">{text}</code>
      <button
        type="button"
        class="btn btn-ghost btn-xs shrink-0"
        onclick={() => copy(text)}
        aria-label="{m['common.copyShort']()}: {label}"
      >
        <Copy size={13} />
      </button>
    </dd>
  </div>
{/snippet}

<section class="card bg-base-100" aria-label={p.name}>
  <div class="card-body gap-4">
    <div class="flex flex-wrap items-center gap-2">
      <h2 class="card-title text-base">{p.name}</h2>
      <span class="badge badge-ghost badge-sm">{PROTOCOLS[p.protocol]}</span>
      <span class="badge badge-ghost badge-sm">{p.domain}</span>
      <span class="grow"></span>
      <button class="btn btn-ghost btn-sm" onclick={onedit}><Pencil size={14} /> {m['common.edit']()}</button>
      <button class="btn btn-ghost btn-sm text-error" onclick={ondelete}>
        <Trash2 size={14} /> {m['common.delete']()}
      </button>
    </div>

    <div>
      <h3 class="text-sm font-medium">{m['sso.give']()}</h3>
      <dl class="mt-1 space-y-1">
        {#each given as [label, text] (label)}
          {#if text}{@render value(label ?? '', text)}{/if}
        {/each}
      </dl>
    </div>

    <div>
      <h3 class="text-sm font-medium flex items-center gap-2">
        {m['sso.proof']()}
        {#if p.domainVerification.verifiedAt}
          <span class="badge badge-success badge-sm">{m['sso.proven']()}</span>
        {:else}
          <span class="badge badge-warning badge-sm">{m['sso.unproven']()}</span>
        {/if}
      </h3>
      {#if p.domainVerification.verifiedAt}
        <p class="text-sm text-base-content/65 mt-1">{fmtDateTime(p.domainVerification.verifiedAt)}</p>
      {:else}
        <p class="text-sm text-base-content/65 mt-1">{m['sso.proofHint']()}</p>
        <dl class="mt-1 space-y-1">
          {@render value(m['sso.dnsName'](), p.domainVerification.record)}
          {@render value(m['sso.dnsValue'](), p.domainVerification.token)}
        </dl>
        {#if missing}<p role="alert" class="text-error text-sm mt-1">{m['sso.dnsMissing']()}</p>{/if}
        <button class="btn btn-sm mt-2" onclick={verify} disabled={checking}>
          {#if checking}<span class="loading loading-spinner loading-xs"></span>{/if}
          {m['sso.check']()}
        </button>
      {/if}
    </div>

    <div>
      <h3 class="text-sm font-medium">{m['sso.link']()}</h3>
      <p class="text-sm text-base-content/65 mt-1">{m['sso.linkHint']()}</p>
      <dl class="mt-1">{@render value(m['sso.linkLabel'](), signInLink(p))}</dl>
    </div>
  </div>
</section>
