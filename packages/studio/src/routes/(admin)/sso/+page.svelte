<!--
  Single sign-on (ADR 0064): the SAML and OpenID Connect providers of the
  organization Studio stands in. The engine answers 404 while the operator has
  single sign-on off, and the page then says how it is turned on.
-->
<script lang="ts">
import { KeyRound, Plus } from '@lucide/svelte';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import SsoProviderCard from '#lib/components/admin/SsoProviderCard.svelte';
import SsoProviderForm from '#lib/components/admin/SsoProviderForm.svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import EmptyState from '#lib/components/common/EmptyState.svelte';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import { m } from '#lib/i18n.svelte.js';
import type { SsoProvider } from '#lib/sso.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { reason } from '#lib/utils/reason.js';

let providers = $state<SsoProvider[]>([]);
let status = $state<'loading' | 'ready' | 'off' | 'failed'>('loading');
let problem = $state('');
/** The provider in the form; null for a new one, undefined while it is closed. */
let form = $state<SsoProvider | null | undefined>();
let deleting = $state<SsoProvider | null>(null);

onMount(async () => {
  try {
    providers = (await api.get<{ providers: SsoProvider[] }>('/api/admin/sso-providers')).providers;
    status = 'ready';
  } catch (err) {
    status = (err as { status?: number }).status === 404 ? 'off' : 'failed';
    problem = reason(err, m['common.loadFailed']());
  }
});

function put(p: SsoProvider) {
  providers = providers.some((x) => x.id === p.id)
    ? providers.map((x) => (x.id === p.id ? p : x))
    : [...providers, p];
}

async function remove(p: SsoProvider) {
  deleting = null;
  try {
    await api.delete(`/api/admin/sso-providers/${p.id}`);
    providers = providers.filter((x) => x.id !== p.id);
  } catch (err) {
    toast.error(reason(err, m['common.deleteFailed']()));
  }
}
</script>

<div class="space-y-6 max-w-3xl">
  <PageHeader title={m['sso.title']()} subtitle={m['sso.subtitle']()}>
    {#if status === 'ready'}
      <button class="btn btn-primary btn-sm gap-1" onclick={() => (form = null)}>
        <Plus size={14} /> {m['sso.add']()}
      </button>
    {/if}
  </PageHeader>

  {#if status === 'loading'}
    <LoadingSkeleton type="table" />
  {:else if status === 'failed'}
    <div role="alert" class="alert alert-error">{problem}</div>
  {:else if status === 'off'}
    <div role="status" class="alert alert-info alert-soft">
      <div class="space-y-2">
        <p>{m['sso.off']()}</p>
        <code class="select-all">ZVELTIO_SSO_ENABLED=1</code>
      </div>
    </div>
  {:else}
    {#each providers as p (p.id)}
      <SsoProviderCard
        provider={p}
        onedit={() => (form = p)}
        ondelete={() => (deleting = p)}
        onverified={put}
      />
    {:else}
      <EmptyState icon={KeyRound} title={m['sso.empty']()} description={m['sso.emptyHint']()} />
    {/each}
  {/if}
</div>

{#if form !== undefined}
  <SsoProviderForm
    editing={form}
    onclose={() => (form = undefined)}
    onsaved={(p) => {
      put(p);
      form = undefined;
      toast.success(m['common.saved']());
    }}
  />
{/if}

<ConfirmModal
  open={deleting !== null}
  title={m['sso.deleteTitle']({ name: deleting?.name ?? '' })}
  message={m['sso.deleteMsg']()}
  confirmLabel={m['common.delete']()}
  onconfirm={() => deleting && remove(deleting)}
  oncancel={() => (deleting = null)}
/>
