<script lang="ts">
/**
 * Unit-to-unit shares of one collection (ADR 0080 d9): what this unit shares
 * out, and what other units share with it. A share widens which units a reader
 * sees, so it is shown where the unit is administered.
 */
import { onMount } from 'svelte';
import { Plus } from '@lucide/svelte';
import { api, collectionsApi } from '#lib/api.js';
import { servedCollections } from '#lib/components/collections/field-helpers.js';
import { m } from '#lib/i18n.svelte.js';
import { fmtDate, instantOf } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';

type Unit = { id: string; name: string };
type Share = {
  id: string;
  owner_tenant_id: string;
  grantee_tenant_id: string;
  collection: string;
  access: 'read' | 'read_write';
  expires_at: string | null;
  owner_tenant_name?: string;
  grantee_tenant_name?: string;
};

let { unit, units }: { unit: Unit; units: Unit[] } = $props();

let out = $state<Share[]>([]);
let into = $state<Share[]>([]);
let collections = $state<string[]>([]);
let grantee = $state('');
let collection = $state('');
let access = $state<'read' | 'read_write'>('read');
let expires = $state('');
let saving = $state(false);
let removing = $state<Share | null>(null);

const others = $derived(units.filter((u) => u.id !== unit.id));
const nameOf = (id: string) => units.find((u) => u.id === id)?.name ?? id;
const accessLabel = (a: string) =>
  a === 'read_write' ? m['tenants.accessReadWrite']() : m['tenants.accessRead']();

async function load() {
  try {
    const [o, i] = await Promise.all([
      api.get<{ shares: Share[] }>(`/api/tenants/${unit.id}/shares`),
      api.get<{ shares: Share[] }>(`/api/tenants/${unit.id}/shared-with-me`),
    ]);
    out = o.shares;
    into = i.shares;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['common.loadFailed']());
  }
}

onMount(async () => {
  await load();
  try {
    const res = await collectionsApi.list();
    collections = servedCollections(res.collections).map((c: { name: string }) => c.name);
  } catch {
    // The form stays empty; the lists still work.
  }
});

async function add() {
  if (!grantee || !collection) return;
  saving = true;
  try {
    await api.post(`/api/tenants/${unit.id}/shares`, {
      grantee_tenant_id: grantee,
      collection,
      access,
      expires_at: expires ? instantOf(`${expires}T00:00:00`) : null,
    });
    grantee = collection = expires = '';
    await load();
    toast.success(m['tenants.shareSaved']());
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['tenants.shareFailed']());
  } finally {
    saving = false;
  }
}

async function remove(s: Share) {
  removing = null;
  try {
    await api.delete(`/api/tenants/${unit.id}/shares/${s.id}`);
    await load();
    toast.success(m['tenants.shareRemoved']());
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['tenants.shareRemoveFailed']());
  }
}
</script>

<div class="divider my-3"></div>
<span class="text-sm font-semibold opacity-70">{m['tenants.sharesOut']()}</span>
<div class="overflow-x-auto mt-2">
  <table class="table table-xs">
    <tbody>
      {#each out as s (s.id)}
        <tr>
          <td>{s.grantee_tenant_name ?? nameOf(s.grantee_tenant_id)}</td>
          <td class="font-mono">{s.collection}</td>
          <td><span class="badge badge-sm badge-outline">{accessLabel(s.access)}</span></td>
          <td class="text-xs opacity-70">
            {#if s.expires_at}{fmtDate(s.expires_at)}{/if}
          </td>
          <td class="text-right">
            <button
              class="btn btn-ghost btn-xs text-error"
              title={m['tenants.shareRemove']()}
              onclick={() => (removing = s)}>{m['common.remove']()}</button>
          </td>
        </tr>
      {/each}
      {#if out.length === 0}
        <tr><td class="text-xs opacity-50">{m['tenants.noSharesOut']()}</td></tr>
      {/if}
    </tbody>
  </table>
</div>
<div class="flex flex-wrap items-center gap-2 mt-2">
  <select class="select select-bordered select-xs" aria-label={m['tenants.shareWith']()} bind:value={grantee}>
    <option value="">{m['tenants.shareWith']()}</option>
    {#each others as u (u.id)}<option value={u.id}>{u.name}</option>{/each}
  </select>
  <select class="select select-bordered select-xs" aria-label={m['tenants.shareCollection']()} bind:value={collection}>
    <option value="">{m['tenants.shareCollection']()}</option>
    {#each collections as c (c)}<option value={c}>{c}</option>{/each}
  </select>
  <select class="select select-bordered select-xs" aria-label={m['tenants.accessRead']()} bind:value={access}>
    <option value="read">{m['tenants.accessRead']()}</option>
    <option value="read_write">{m['tenants.accessReadWrite']()}</option>
  </select>
  <input
    type="date"
    class="input input-bordered input-xs"
    aria-label={m['tenants.shareExpires']()}
    title={m['tenants.shareExpires']()}
    bind:value={expires}
  />
  <button class="btn btn-primary btn-xs gap-1" disabled={saving || !grantee || !collection} onclick={add}>
    <Plus size={12} />
    {m['tenants.shareAdd']()}
  </button>
</div>

<span class="text-sm font-semibold opacity-70 block mt-3">{m['tenants.sharedWithUnit']()}</span>
<div class="overflow-x-auto mt-2">
  <table class="table table-xs">
    <tbody>
      {#each into as s (s.id)}
        <tr>
          <td>{s.owner_tenant_name ?? nameOf(s.owner_tenant_id)}</td>
          <td class="font-mono">{s.collection}</td>
          <td><span class="badge badge-sm badge-info">{accessLabel(s.access)}</span></td>
          <td class="text-xs opacity-70">
            {#if s.expires_at}{fmtDate(s.expires_at)}{/if}
          </td>
        </tr>
      {/each}
      {#if into.length === 0}
        <tr><td class="text-xs opacity-50">{m['tenants.noSharedIn']()}</td></tr>
      {/if}
    </tbody>
  </table>
</div>

<ConfirmModal
  open={removing !== null}
  title={m['tenants.shareRemove']()}
  message={removing
    ? m['tenants.shareRemoveMsg']({
        collection: removing.collection,
        unit: removing.grantee_tenant_name ?? nameOf(removing.grantee_tenant_id),
      })
    : ''}
  confirmLabel={m['common.remove']()}
  onconfirm={() => removing && remove(removing)}
  oncancel={() => (removing = null)}
/>
