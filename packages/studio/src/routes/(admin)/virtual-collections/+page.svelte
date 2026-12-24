<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { resolve } from '$app/paths';
import { RefreshCw, Plus, Plug, Trash2, ExternalLink } from '@lucide/svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

interface VirtualCollection {
  name: string;
  display_name: string;
  source_type: 'virtual';
  virtual_config: {
    source_url: string;
    auth_type: 'none' | 'bearer' | 'api_key' | 'basic';
    auth_value?: string;
    field_mapping: Record<string, string>;
    list_path: string;
    id_field: string;
  };
}

let collections = $state<VirtualCollection[]>([]);
let loading = $state(true);
let error = $state('');
let showCreate = $state(false);
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let testResult = $state<{ ok: boolean; message: string; sample?: any } | null>(null);
let testing = $state(false);

// Create form state
let form = $state({
  name: '',
  displayName: '',
  source_url: '',
  auth_type: 'none' as 'none' | 'bearer' | 'api_key' | 'basic',
  auth_value: '',
  list_path: '$.data',
  id_field: 'id',
  field_mapping_raw: '',
});

async function load() {
  loading = true;
  error = '';
  try {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const res = await api.get<{ collections: any[] }>('/api/collections');
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    collections = (res.collections || []).filter((c: any) => c.source_type === 'virtual');
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    error = e.message;
  } finally {
    loading = false;
  }
}

/**
 * Dial the draft source THROUGH THE ENGINE.
 *
 * What this replaces did two things it should not have. It first sent
 * `POST /api/data/<name>` — a record CREATE — so pressing "Test connection"
 * with the name of an existing collection inserted an empty row into it. When
 * that failed it fell back to fetching the typed URL straight from the browser
 * with the typed credential in the header: outside the engine's SSRF guard, on
 * the administrator's own network rather than the engine's, and sending the
 * token to whatever host had been typed. It could not even succeed — a
 * third-party API sends no CORS header for the Studio's origin, so the browser
 * refused to read the response and the check reported failure for sources that
 * were perfectly reachable.
 *
 * `POST /api/collections/virtual-test` runs the same adapter the collection
 * will use once created: `safeFetch`, every redirect hop re-validated, auth
 * headers, list_path and field mapping all applied. Green here means the real
 * read path works.
 */
async function testConnection() {
  testing = true;
  testResult = null;
  try {
    const res = await api.post<{ ok: boolean; error?: string; total?: number; sample?: unknown }>(
      '/api/collections/virtual-test',
      {
        source_url: form.source_url,
        auth_type: form.auth_type,
        auth_value: form.auth_value || undefined,
        list_path: form.list_path || '$.data',
        id_field: form.id_field || 'id',
        field_mapping: parseFieldMapping(),
      },
    );
    testResult = res.ok
      ? {
          ok: true,
          message: m['virtualCollections.connectionOkRows']({ count: res.total ?? 0 }),
          sample: res.sample,
        }
      : { ok: false, message: res.error ?? m['common.failed']() };
  } catch (e) {
    testResult = { ok: false, message: e instanceof Error ? e.message : m['common.failed']() };
  } finally {
    testing = false;
  }
}

function parseFieldMapping(): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const line of form.field_mapping_raw.split('\n')) {
    const parts = line.trim().split('=');
    if (parts.length === 2) {
      const [zveltio, external] = parts.map((s) => s.trim());
      if (zveltio && external) mapping[zveltio] = external;
    }
  }
  return mapping;
}

async function create() {
  if (!form.name || !form.source_url) return;
  try {
    await api.post('/api/collections', {
      name: form.name,
      displayName: form.displayName || form.name,
      source_type: 'virtual',
      fields: [{ name: 'id', type: 'uuid', required: true }], // placeholder
      virtual_config: {
        source_url: form.source_url,
        auth_type: form.auth_type,
        auth_value: form.auth_value || undefined,
        list_path: form.list_path || '$.data',
        id_field: form.id_field || 'id',
        field_mapping: parseFieldMapping(),
      },
    });
    showCreate = false;
    form = {
      name: '',
      displayName: '',
      source_url: '',
      auth_type: 'none',
      auth_value: '',
      list_path: '$.data',
      id_field: 'id',
      field_mapping_raw: '',
    };
    await load();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['vc.createFailed']());
  }
}

onMount(load);
</script>

<div class="space-y-6">
 <PageHeader title={m['nav.virtualCollections']()} subtitle={m['virtualCollections.subtitle']()}>
  <div class="flex gap-2">
  <button class="btn btn-ghost btn-sm" onclick={load}>
  <RefreshCw size={14} class={loading ? 'animate-spin' : ''} />
  </button>
  <button class="btn btn-primary btn-sm" onclick={() => (showCreate = true)}>
  <Plus size={14} /> {m['virtualCollections.newVC']()}
  </button>
  </div>
 </PageHeader>

 {#if error}
 <div class="alert alert-error mb-4">{error}</div>
 {/if}

 {#if loading}
 <PageSpinner py={20} />
 {:else if collections.length === 0}
 <div class="card bg-base-100 text-center py-16">
 <Plug size={40} class="mx-auto mb-4 text-base-content/55" />
 <p class="text-base-content/65 text-lg">{m['virtualCollections.noVC']()}</p>
 <p class="text-base-content/65 text-sm mt-1">
 {m['virtualCollections.connectDesc']()}
 </p>
 </div>
 {:else}
 <div class="grid gap-4">
 {#each collections as col}
 <div class="card bg-base-100 p-4">
 <div class="flex items-center justify-between">
 <div>
 <div class="font-semibold text-lg">{col.display_name || col.name}</div>
 <div class="text-sm text-base-content/65 font-mono">{col.virtual_config?.source_url}</div>
 <div class="flex gap-2 mt-1">
 <span class="badge badge-outline badge-sm">{col.virtual_config?.auth_type}</span>
 <span class="badge badge-outline badge-sm">{col.name}</span>
 </div>
 </div>
 <div class="flex gap-2">
 <a
 href={resolve(`collections/${col.name}`)}
 class="btn btn-ghost btn-sm"
 title={m['virtualCollections.browseData']()}
 >
 <ExternalLink size={14} />
 </a>
 </div>
 </div>
 </div>
 {/each}
 </div>
 {/if}
</div>

<!-- Create modal -->
{#if showCreate}
 <div class="modal modal-open">
 <div class="modal-box w-11/12 max-w-2xl">
 <h3 class="font-bold text-lg mb-4">{m['virtualCollections.newVC']()}</h3>

 <div class="grid grid-cols-2 gap-4 mb-4">
 <div class="form-control">
 <label class="label" for="vc-name"><span class="label-text">{m['virtualCollections.collectionName']()}</span></label>
 <input
 id="vc-name"
 class="input input-sm w-full"
 placeholder="stripe_customers"
 bind:value={form.name}
 />
 <p class="label"><span class="label-text-alt">{m['virtualCollections.lowercaseNoSpaces']()}</span></p>
 </div>
 <div class="form-control">
 <label class="label" for="vc-display-name"><span class="label-text">{m['virtualCollections.displayName']()}</span></label>
 <input
 id="vc-display-name"
 class="input input-sm w-full"
 placeholder={m['virtualCollections.egStripeCustomers']()}
 bind:value={form.displayName}
 />
 </div>
 </div>

 <div class="form-control mb-4">
 <label class="label" for="vc-source-url"><span class="label-text">{m['virtualCollections.sourceUrl']()}</span></label>
 <input
 id="vc-source-url"
 class="input input-sm font-mono w-full"
 placeholder="https://api.stripe.com/v1/customers"
 bind:value={form.source_url}
 />
 </div>

 <div class="grid grid-cols-2 gap-4 mb-4">
 <div class="form-control">
 <label class="label" for="vc-auth-type"><span class="label-text">{m['virtualCollections.authType']()}</span></label>
 <select id="vc-auth-type" class="select select-sm w-full" bind:value={form.auth_type}>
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
 class="input input-sm w-full"
 type="password"
 placeholder={form.auth_type === 'basic' ? 'user:password' : 'token'}
 bind:value={form.auth_value}
 />
 </div>
 {/if}
 </div>

 <div class="grid grid-cols-2 gap-4 mb-4">
 <div class="form-control">
 <label class="label" for="vc-list-path"><span class="label-text">{m['virtualCollections.itemsPath']()}</span></label>
 <input
 id="vc-list-path"
 class="input input-sm font-mono w-full"
 placeholder="$.data"
 bind:value={form.list_path}
 />
 <p class="label"><span class="label-text-alt">{m['virtualCollections.egListPath']()}</span></p>
 </div>
 <div class="form-control">
 <label class="label" for="vc-id-field"><span class="label-text">{m['virtualCollections.idField']()}</span></label>
 <input
 id="vc-id-field"
 class="input input-sm font-mono w-full"
 placeholder="id"
 bind:value={form.id_field}
 />
 </div>
 </div>

 <div class="form-control mb-4">
 <label class="label" for="vc-field-mapping">
 <span class="label-text">{m['virtualCollections.fieldMappingOpt']()}</span>
 <span class="label-text-alt">{m['virtualCollections.mappingHint']()}</span>
 </label>
 <textarea
 id="vc-field-mapping"
 class="textarea textarea-sm font-mono text-xs w-full"
 rows={4}
 placeholder={"customer_id=id\ncustomer_name=name\nemail=email_address"}
 bind:value={form.field_mapping_raw}
 ></textarea>
 </div>

 {#if testResult}
 <div class="alert {testResult.ok ? 'alert-success' : 'alert-error'} mb-4 text-sm">
 {testResult.message}
 </div>
 {/if}

 <div class="modal-action">
 <button class="btn btn-ghost btn-sm" onclick={() => (showCreate = false)}>{m['common.cancel']()}</button>
 <button class="btn btn-outline btn-sm" onclick={testConnection} disabled={!form.source_url || testing}>
 {testing ? m['virtualCollections.testing']() : m['common.testConnection']()}
 </button>
 <button class="btn btn-primary btn-sm" onclick={create} disabled={!form.name || !form.source_url}>
 {m['common.create']()}
 </button>
 </div>
 </div>
 <button class="modal-backdrop" aria-label={m['common.close']()} onclick={() => (showCreate = false)}></button>
 </div>
{/if}
