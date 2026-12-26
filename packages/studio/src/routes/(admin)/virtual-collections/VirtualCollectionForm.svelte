<script lang="ts">
/** Creates a virtual collection, or changes where one reads and which fields it has. */
import { LoaderCircle, Plus, X } from '@lucide/svelte';
import { api, invalidateCollectionsCache } from '#lib/api.js';
import type { FieldType } from '#lib/components/collections/types.js';
import Modal from '#lib/components/common/Modal.svelte';
import { m } from '#lib/i18n.svelte.js';
import { fieldsOf, type SourceField, sourceTypes } from './source-fields.js';
import type { VirtualCollection } from './types.js';

let {
  open = $bindable(false),
  editing,
  fieldTypes,
  onsaved,
}: {
  open: boolean;
  editing: VirtualCollection | null;
  fieldTypes: FieldType[];
  onsaved: () => void;
} = $props();

const types = $derived(sourceTypes(fieldTypes));

// Read once: the page mounts the form anew each time it opens.
// svelte-ignore state_referenced_locally
const was = editing;
const config = was?.virtual_config;
// Each tenant has its own address and credential: neither is this form's to ask or send.
const perTenant = config?.source === 'tenant';
let form = $state({
  name: was?.name ?? '',
  displayName: '',
  source_url: config?.source_url ?? '',
  auth_type: config?.auth_type ?? 'none',
  auth_value: '',
  list_endpoint: config?.list_endpoint ?? '',
  get_endpoint: config?.get_endpoint ?? '',
  list_path: config?.list_path ?? '$.data',
  id_field: config?.id_field ?? 'id',
});
let fields = $state<SourceField[]>(
  (was?.fields ?? []).map((f) => ({
    name: f.name,
    type: f.type,
    source: config?.field_mapping?.[f.name] ?? f.name,
  })),
);
let saving = $state(false);
let testing = $state(false);
let problem = $state('');
let found = $state<{ count: number; sample: Record<string, unknown> | null } | null>(null);

const server = (url: string) => URL.parse(url.trim())?.origin;
// The engine keeps a stored credential for the server it was given for, and no other.
const keepsCredential = $derived(
  !!config &&
    config.auth_type === form.auth_type &&
    form.auth_type !== 'none' &&
    server(config.source_url ?? '') === server(form.source_url),
);
// The sample has the source's own names.
const noId = $derived(!!found?.sample && (found.sample[form.id_field.trim() || 'id'] ?? '') === '');
const failed = (e: unknown) => (e instanceof Error ? e.message : m['common.failed']());

/** What the form says of the source; the settings it does not show stay as they were. */
function source() {
  return {
    ...config,
    ...(!perTenant && {
      source_url: form.source_url.trim(),
      auth_type: form.auth_type,
      auth_value: (form.auth_type !== 'none' && form.auth_value) || undefined,
    }),
    list_endpoint: form.list_endpoint.trim() || undefined,
    get_endpoint: form.get_endpoint.trim() || undefined,
    list_path: form.list_path.trim() || '$.data',
    id_field: form.id_field.trim() || 'id',
  };
}

/**
 * Dialled by the engine, through the adapter the collection reads with: its
 * address checks and the credential stay there, not in this browser. Sent
 * without the mapping, so the sample has the source's own names.
 */
async function test() {
  testing = true;
  problem = '';
  found = null;
  try {
    const res = await api.post<{
      ok: boolean;
      error?: string;
      total?: number;
      sample?: Record<string, unknown> | null;
    }>('/api/collections/virtual-test', { ...source(), field_mapping: {} });
    if (res.ok) found = { count: res.total ?? 0, sample: res.sample ?? null };
    else problem = res.error ?? m['common.failed']();
  } catch (e) {
    problem = failed(e);
  } finally {
    testing = false;
  }
}

async function save() {
  saving = true;
  problem = '';
  const rows = fields.filter((f) => f.name.trim());
  const body = {
    fields: rows.map((f) => ({
      ...was?.fields.find((o) => o.name === f.name),
      name: f.name.trim(),
      type: f.type,
    })),
    virtual_config: {
      ...source(),
      field_mapping: Object.fromEntries(
        rows
          .filter((f) => f.source.trim() && f.source.trim() !== f.name.trim())
          .map((f) => [f.name.trim(), f.source.trim()]),
      ),
    },
  };
  try {
    if (was) await api.put(`/api/collections/${was.name}/virtual`, body);
    else {
      await api.post('/api/collections', {
        name: form.name.trim(),
        displayName: form.displayName.trim() || undefined,
        source_type: 'virtual',
        ...body,
      });
    }
    invalidateCollectionsCache();
    open = false;
    onsaved();
  } catch (e) {
    problem = failed(e);
  } finally {
    saving = false;
  }
}
</script>

<Modal bind:open title={was ? m['virtualCollections.edit']() : m['virtualCollections.newVC']()} size="lg" onSubmit={save}>
  <div class="space-y-4">
    {#if !was}
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="form-control">
          <label class="label" for="vc-name"><span class="label-text">{m['virtualCollections.collectionName']()}</span></label>
          <input id="vc-name" class="input w-full" placeholder="stripe_customers" bind:value={form.name} required aria-describedby="vc-name-hint" />
          <p id="vc-name-hint" class="text-xs text-base-content/65 mt-1">{m['virtualCollections.lowercaseNoSpaces']()}</p>
        </div>
        <div class="form-control">
          <label class="label" for="vc-display-name"><span class="label-text">{m['virtualCollections.displayName']()}</span></label>
          <input id="vc-display-name" class="input w-full" placeholder={m['virtualCollections.egStripeCustomers']()} bind:value={form.displayName} />
        </div>
      </div>
    {/if}

    {#if !perTenant}
      <div class="form-control">
        <label class="label" for="vc-source-url"><span class="label-text">{m['virtualCollections.sourceUrl']()}</span></label>
        <input id="vc-source-url" type="url" class="input font-mono w-full" placeholder="https://api.example.com/v1" bind:value={form.source_url} required />
      </div>
    {/if}

    <div class="grid gap-4 sm:grid-cols-2">
      <div class="form-control">
        <label class="label" for="vc-list-endpoint"><span class="label-text">{m['virtualCollections.listEndpoint']()}</span></label>
        <input id="vc-list-endpoint" class="input font-mono w-full" placeholder="/customers" pattern="/.*" bind:value={form.list_endpoint} />
      </div>
      <div class="form-control">
        <label class="label" for="vc-get-endpoint"><span class="label-text">{m['virtualCollections.getEndpoint']()}</span></label>
        <input id="vc-get-endpoint" class="input font-mono w-full" placeholder="/customers/:id" pattern="/.*:id.*" bind:value={form.get_endpoint} />
      </div>
      <div class="form-control">
        <label class="label" for="vc-list-path"><span class="label-text">{m['virtualCollections.itemsPath']()}</span></label>
        <input id="vc-list-path" class="input font-mono w-full" placeholder="$.data" bind:value={form.list_path} aria-describedby="vc-list-path-hint" />
        <p id="vc-list-path-hint" class="text-xs text-base-content/65 mt-1">{m['virtualCollections.egListPath']()}</p>
      </div>
      <div class="form-control">
        <label class="label" for="vc-id-field"><span class="label-text">{m['virtualCollections.idField']()}</span></label>
        <input id="vc-id-field" class="input font-mono w-full" placeholder="id" bind:value={form.id_field} />
      </div>
      {#if !perTenant}
        <div class="form-control">
          <label class="label" for="vc-auth-type"><span class="label-text">{m['virtualCollections.authType']()}</span></label>
          <select id="vc-auth-type" class="select w-full" bind:value={form.auth_type}>
            <option value="none">{m['virtualCollections.authNone']()}</option>
            <option value="bearer">Bearer token</option>
            <option value="api_key">{m['virtualCollections.authApiKeyHeader']()}</option>
            <option value="basic">Basic auth</option>
          </select>
        </div>
        {#if form.auth_type !== 'none'}
          <div class="form-control">
            <label class="label" for="vc-auth-value"><span class="label-text">{m['virtualCollections.authValue']()}</span></label>
            <input
              id="vc-auth-value"
              class="input w-full"
              type="password"
              autocomplete="off"
              placeholder={form.auth_type === 'basic' ? 'user:password' : 'token'}
              bind:value={form.auth_value}
              required={!keepsCredential}
              aria-describedby="vc-auth-value-hint"
            />
            {#if keepsCredential}
              <p id="vc-auth-value-hint" class="text-xs text-base-content/65 mt-1">{m['virtualCollections.credentialKept']()}</p>
            {/if}
          </div>
        {/if}
      {/if}
      {#if noId}
        <p class="text-warning text-sm w-full" role="status">{m['virtualCollections.noId']({ field: form.id_field.trim() || 'id' })}</p>
      {/if}
    </div>

    {#if !perTenant}
      <div class="flex flex-wrap items-center gap-3">
        <button
          type="button"
          class="btn btn-outline btn-sm"
          onclick={test}
          disabled={!form.source_url || testing || (form.auth_type !== 'none' && !form.auth_value)}
        >
          {testing ? m['virtualCollections.testing']() : m['common.testConnection']()}
        </button>
        {#if found}
          <span class="text-success text-sm" role="status">{m['virtualCollections.connectionOkRows']({ count: found.count })}</span>
          {#if found.sample}
            <button type="button" class="btn btn-ghost btn-sm" onclick={() => (fields = fieldsOf(found!.sample!, form.id_field.trim() || 'id'))}>
              {m['virtualCollections.takeFields']()}
            </button>
          {/if}
        {/if}
      </div>
    {/if}

    <fieldset class="space-y-2">
      <legend class="text-sm font-medium">{m['common.fields']()}</legend>
      {#if fields.length === 0}<p class="text-xs text-base-content/65">{m['virtualCollections.fieldsHint']()}</p>{/if}
      {#each fields as f, i}
        <div class="flex gap-2 items-center">
          <input class="input input-sm font-mono flex-1 min-w-0" aria-label={m['virtualCollections.fieldName']()} placeholder={m['virtualCollections.fieldName']()} bind:value={f.name} />
          <select class="select select-sm w-36" aria-label={m['common.col.type']()} bind:value={f.type}>
            {#each types as t (t.type)}<option value={t.type}>{t.label ?? t.type}</option>{/each}
          </select>
          <input class="input input-sm font-mono flex-1 min-w-0" aria-label={m['virtualCollections.inSource']()} placeholder={m['virtualCollections.inSource']()} bind:value={f.source} />
          <button type="button" class="btn btn-ghost btn-xs" aria-label="{m['common.remove']()}: {f.name}" onclick={() => fields.splice(i, 1)}><X size={14} /></button>
        </div>
      {/each}
      <button type="button" class="btn btn-ghost btn-sm" onclick={() => fields.push({ name: '', type: 'text', source: '' })}>
        <Plus size={14} /> {m['fields.addField']()}
      </button>
    </fieldset>

    <p class="text-xs text-base-content/65">{m['virtualCollections.visibleTo']()}</p>
    {#if problem}<p class="text-error text-sm" role="alert">{problem}</p>{/if}
  </div>
  <div class="modal-action">
    <button type="button" class="btn btn-ghost" onclick={() => (open = false)}>{m['common.cancel']()}</button>
    <button type="submit" class="btn btn-primary" disabled={saving}>
      {#if saving}<LoaderCircle size={14} class="animate-spin" />{/if}
      {was ? m['common.save']() : m['common.create']()}
    </button>
  </div>
</Modal>
