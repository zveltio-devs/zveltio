<script lang="ts">
/**
 * Where the tenant one is in keeps the records of each collection that takes a
 * source per tenant (ADR 0088). Shows nothing to who is not its administrator,
 * or when there is no such collection.
 */
import { LoaderCircle, Pencil, Trash2 } from '@lucide/svelte';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import SourceAddress from './SourceAddress.svelte';
import type { AuthType } from './types.js';

type Row = { name: string; display_name: string | null; has_source: boolean };
type Source = { source_url: string; auth_type: AuthType };

let { count = $bindable(0) }: { count?: number } = $props();

const URLS = '/api/tenants/current/virtual-sources';
let rows = $state<Row[]>([]);
let error = $state('');
let editing = $state<Row | null>(null);
let open = $state(false);
let stored = $state<Source | null>(null);
let form = $state({ source_url: '', auth_type: 'none' as AuthType, auth_value: '' });
let deleting = $state<Row | null>(null);
let saving = $state(false);
let problem = $state('');
let testing = $state(false);
/** How many records the source being tested has; null until a test succeeds. */
let found = $state<number | null>(null);

const reason = (e: unknown) => (e instanceof Error ? e.message : m['common.failed']());
const label = (r: Row) => r.display_name || r.name;

export async function load() {
  error = '';
  try {
    rows = (await api.get<{ collections: Row[] }>(URLS)).collections;
  } catch (e) {
    rows = [];
    // 403: not this tenant's administrator, so these are not theirs to set.
    if ((e as { status?: number }).status !== 403) error = reason(e);
  }
  count = rows.length;
}
onMount(load);

async function edit(r: Row) {
  try {
    stored = (await api.get<{ source: Source | null }>(`${URLS}/${r.name}`)).source;
  } catch (e) {
    toast.error(reason(e));
    return;
  }
  form = {
    source_url: stored?.source_url ?? '',
    auth_type: stored?.auth_type ?? 'none',
    auth_value: '',
  };
  problem = '';
  found = null;
  editing = r;
  open = true;
}

const body = () => ({
  source_url: form.source_url.trim(),
  auth_type: form.auth_type,
  auth_value: (form.auth_type !== 'none' && form.auth_value) || undefined,
});

/** Dialled by the engine, which also has the stored credential; nothing is saved. */
async function test() {
  if (!editing) return;
  testing = true;
  problem = '';
  found = null;
  try {
    const res = await api.post<{ ok: boolean; error?: string; total?: number }>(
      `${URLS}/${editing.name}/test`,
      body(),
    );
    if (res.ok) found = res.total ?? 0;
    else problem = res.error ?? m['common.failed']();
  } catch (e) {
    problem = reason(e);
  } finally {
    testing = false;
  }
}

async function save() {
  if (!editing) return;
  saving = true;
  problem = '';
  try {
    await api.put(`${URLS}/${editing.name}`, body());
    open = false;
    await load();
  } catch (e) {
    problem = reason(e);
  } finally {
    saving = false;
  }
}

async function remove() {
  const r = deleting;
  deleting = null;
  if (!r) return;
  try {
    await api.delete(`${URLS}/${r.name}`);
  } catch (e) {
    toast.error(reason(e));
  }
  await load();
}
</script>

{#if error}
  <div role="alert" class="alert alert-error">{error}</div>
{:else if rows.length > 0}
  <section class="space-y-3" aria-labelledby="vc-own">
    <div>
      <h2 id="vc-own" class="text-lg font-semibold">{m['virtualCollections.ownTitle']()}</h2>
      <p class="text-sm text-base-content/65">{m['virtualCollections.ownHint']()}</p>
    </div>
    <ul class="grid gap-2">
      {#each rows as r (r.name)}
        <li class="card bg-base-100 p-4 flex-row items-center justify-between gap-4">
          <div class="min-w-0 flex flex-wrap items-center gap-2">
            <span class="font-semibold">{label(r)}</span>
            <span class="badge badge-sm {r.has_source ? 'badge-success' : 'badge-warning'}">
              {r.has_source ? m['virtualCollections.ownSet']() : m['virtualCollections.ownMissing']()}
            </span>
          </div>
          <div class="flex gap-1">
            <button class="btn btn-ghost btn-sm" onclick={() => edit(r)} title={m['virtualCollections.ownEdit']({ name: label(r) })} aria-label={m['virtualCollections.ownEdit']({ name: label(r) })}>
              <Pencil size={14} />
            </button>
            {#if r.has_source}
              <button class="btn btn-ghost btn-sm text-error" onclick={() => (deleting = r)} title={m['virtualCollections.ownDeleteTitle']()} aria-label="{m['virtualCollections.ownDeleteTitle']()}: {label(r)}">
                <Trash2 size={14} />
              </button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#if open && editing}
  <Modal bind:open title={m['virtualCollections.ownEdit']({ name: label(editing) })} onSubmit={save}>
    <div class="space-y-4">
      <SourceAddress
        bind:url={form.source_url}
        bind:authType={form.auth_type}
        bind:authValue={form.auth_value}
        {stored}
        keptHint={m['virtualCollections.ownCredentialKept']()}
      />
      <div class="flex flex-wrap items-center gap-3">
        <button type="button" class="btn btn-outline btn-sm" onclick={test} disabled={!form.source_url.trim() || testing}>
          {testing ? m['virtualCollections.testing']() : m['common.testConnection']()}
        </button>
        {#if found !== null}
          <span class="text-success text-sm" role="status">{m['virtualCollections.connectionOkRows']({ count: found })}</span>
        {/if}
      </div>
      {#if problem}<p class="text-error text-sm" role="alert">{problem}</p>{/if}
    </div>
    <div class="modal-action">
      <button type="button" class="btn btn-ghost" onclick={() => (open = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary" disabled={saving}>
        {#if saving}<LoaderCircle size={14} class="animate-spin" />{/if}
        {m['common.save']()}
      </button>
    </div>
  </Modal>
{/if}

<ConfirmModal
  open={deleting !== null}
  title={m['virtualCollections.ownDeleteTitle']()}
  message={m['virtualCollections.ownDeleteMsg']({ name: deleting ? label(deleting) : '' })}
  confirmLabel={m['common.delete']()}
  onconfirm={remove}
  oncancel={() => (deleting = null)}
/>
