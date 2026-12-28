<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
import {
  collectionLabel,
  fieldLabel,
  servedCollections,
} from '#lib/components/collections/field-helpers.js';
import type { CollectionField } from '#lib/components/collections/types.js';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { TableProperties, Plus, Trash2, Info, Check } from '@lucide/svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import { reason } from '#lib/utils/reason.js';
import { toast } from '#lib/stores/toast.svelte.js';

interface ColumnPermission {
  id: string;
  collection_name: string;
  column_name: string;
  role: string;
  can_read: boolean;
  can_write: boolean;
}

let permissions = $state<ColumnPermission[]>([]);
const BUILT_IN_ROLES = ['*', 'god', 'admin', 'member', 'tenant_member'];

let collections = $state<Array<{ name: string; fields?: CollectionField[] }>>([]);
let roles = $state<string[]>(BUILT_IN_ROLES);
let loading = $state(true);

let filterCollection = $state('');
let showForm = $state(false);
let editingId = $state<string | null>(null);
let saving = $state(false);

let form = $state({
  collection_name: '',
  column_name: '',
  role: 'member',
  can_read: true,
  can_write: false,
});

let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });

const filtered = $derived(
  filterCollection
    ? permissions.filter((p) => p.collection_name === filterCollection)
    : permissions,
);

const formFields = $derived(collections.find((c) => c.name === form.collection_name)?.fields ?? []);

function collectionName(name: string): string {
  const known = collections.find((c) => c.name === name);
  return known ? collectionLabel(known, i18n.locale) : name;
}

function fieldName(p: ColumnPermission): string {
  const f = collections
    .find((c) => c.name === p.collection_name)
    ?.fields?.find((x) => x.name === p.column_name);
  return f ? fieldLabel(f, i18n.locale) : p.column_name;
}

onMount(loadAll);

async function loadAll() {
  loading = true;
  try {
    const [permRes, colRes, roleRes] = await Promise.all([
      api.get<{ column_permissions: ColumnPermission[] }>('/api/admin/column-permissions'),
      api.get<{ collections: typeof collections }>('/api/collections'),
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      api.get<{ roles: any[] }>('/api/admin/roles'),
    ]);
    permissions = permRes.column_permissions ?? [];
    collections = servedCollections(colRes.collections);
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const customRoles = (roleRes.roles ?? []).map((r: any) => r.name);
    roles = [...new Set([...BUILT_IN_ROLES, ...customRoles])];
  } catch (err) {
    toast.error(reason(err, m['permissions.loadColumnsFailed']()));
  } finally {
    loading = false;
  }
}

function openNew() {
  editingId = null;
  form = {
    collection_name: filterCollection || (collections[0]?.name ?? ''),
    column_name: '',
    role: 'member',
    can_read: true,
    can_write: false,
  };
  showForm = true;
}

function openEdit(p: ColumnPermission) {
  editingId = p.id;
  form = {
    collection_name: p.collection_name,
    column_name: p.column_name,
    role: p.role,
    can_read: p.can_read,
    can_write: p.can_write,
  };
  showForm = true;
}

async function save() {
  if (!form.collection_name || !form.column_name || !form.role) return;
  saving = true;
  try {
    if (editingId) {
      await api.put(`/api/admin/column-permissions/${editingId}`, form);
      toast.success(m['colPerms.permUpdated']());
    } else {
      await api.post('/api/admin/column-permissions', form);
      toast.success(m['colPerms.permCreated']());
    }
    showForm = false;
    await loadAll();
  } catch (err) {
    toast.error(reason(err, m['permissions.saveFailed']()));
  } finally {
    saving = false;
  }
}

async function toggleField(
  p: ColumnPermission,
  field: 'can_read' | 'can_write',
  box: HTMLInputElement,
) {
  const updated = { ...p, [field]: !p[field] };
  try {
    await api.put(`/api/admin/column-permissions/${p.id}`, {
      can_read: updated.can_read,
      can_write: updated.can_write,
    });
    permissions = permissions.map((x) => (x.id === p.id ? { ...x, [field]: !x[field] } : x));
  } catch (err) {
    // The browser has already ticked it; the rule has not changed.
    box.checked = p[field];
    toast.error(reason(err, m['permissions.updateFailed']()));
  }
}

function confirmDelete(p: ColumnPermission) {
  confirmState = {
    open: true,
    title: m['colPerms.deleteTitle'](),
    message: m['colPerms.deleteMsg']({
      target: `${collectionName(p.collection_name)}, ${fieldName(p)}`,
      role: p.role,
    }),
    onconfirm: async () => {
      // See rls/+page.svelte: ConfirmModal leaves `open` to the caller.
      confirmState.open = false;
      try {
        await api.delete(`/api/admin/column-permissions/${p.id}`);
        toast.success(m['colPerms.permDeleted']());
        await loadAll();
      } catch (err) {
        toast.error(reason(err, m['permissions.deleteFailed']()));
      }
    },
  };
}
</script>

<PageHeader title={m['colPerms.title']()} subtitle={m['colPerms.subtitle']()}>
    <button onclick={openNew} class="btn btn-primary btn-sm gap-1">
      <Plus class="h-4 w-4" /> {m['colPerms.newRule']()}
    </button>
</PageHeader>

<!-- Info banner: DaisyUI alert adapts to light/dark themes. -->
<div role="status" class="mx-6 mb-4 alert alert-info alert-soft text-sm">
  <Info class="h-4 w-4 shrink-0" />
  <div>
    {m['colPerms.banner1']()}
    {m['colPerms.banner2']()}
    {m['colPerms.banner3']()}
    {m['colPerms.banner4']()}
  </div>
</div>

{#if loading}
  <div class="px-6"><LoadingSkeleton type="table" /></div>
{:else}
  <div class="px-6 space-y-4">

    <!-- Filter + form -->
    <div class="flex flex-wrap items-center gap-3">
      <select
        bind:value={filterCollection}
        aria-label={m['savedQueries.allCollections']()}
        class="select select-sm select-bordered"
      >
        <option value="">{m['savedQueries.allCollections']()}</option>
        {#each collections as col (col.name)}
          <option value={col.name}>{collectionLabel(col, i18n.locale)}</option>
        {/each}
      </select>
      <span class="text-xs text-base-content/65">{m['colPerms.ruleCount']({ count: filtered.length })}</span>
    </div>

    <!-- Add/Edit form -->
    {#if showForm}
      <div class="rounded-xl border border-base-content/10 bg-base-200 p-5 space-y-4">
        <h3 class="font-semibold">{editingId ? m['colPerms.editRule']() : m['colPerms.newRule']()}</h3>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">

          <div class="form-control">
            <label for="form-collection" class="label label-text text-xs">{m['common.col.collection']()}</label>
            <select
              id="form-collection"
              bind:value={form.collection_name}
              onchange={() => (form.column_name = '')}
              class="select select-sm select-bordered w-full"
            >
              <option value="">{m['colPerms.selectPh']()}</option>
              {#each collections as col (col.name)}
                <option value={col.name}>{collectionLabel(col, i18n.locale)}</option>
              {/each}
            </select>
          </div>

          <div class="form-control">
            <label for="form-column" class="label label-text text-xs">{m['common.col.field']()}</label>
            {#if formFields.length > 0}
              <select id="form-column" bind:value={form.column_name} class="select select-sm select-bordered w-full">
                <option value="">{m['colPerms.selectPh']()}</option>
                {#each formFields as f (f.name)}
                  <option value={f.name}>{fieldLabel(f, i18n.locale)}</option>
                {/each}
              </select>
            {:else}
              <input
                id="form-column"
                bind:value={form.column_name}
                type="text"
                placeholder="column_name"
                class="input input-sm input-bordered w-full"
              />
            {/if}
          </div>

          <div class="form-control">
            <label for="form-role" class="label label-text text-xs">{m['common.col.role']()}</label>
            <select id="form-role" bind:value={form.role} class="select select-sm select-bordered w-full">
              {#each roles as r}
                <option value={r}>{r === '*' ? m['rls.allRolesOpt']() : r}</option>
              {/each}
            </select>
          </div>

          <div class="form-control justify-end pb-1">
            <span class="label label-text text-xs">{m['colPerms.access']()}</span>
            <div class="flex gap-4">
              <label class="flex items-center gap-1.5 cursor-pointer text-sm">
                <input type="checkbox" bind:checked={form.can_read} class="checkbox checkbox-sm checkbox-primary" />
                {m['colPerms.read']()}
              </label>
              <label class="flex items-center gap-1.5 cursor-pointer text-sm">
                <input type="checkbox" bind:checked={form.can_write} class="checkbox checkbox-sm checkbox-primary" />
                {m['colPerms.write']()}
              </label>
            </div>
          </div>
        </div>

        <div class="flex justify-end gap-2">
          <button onclick={() => (showForm = false)} class="btn btn-ghost btn-sm">
            {m['common.cancel']()}
          </button>
          <button
            onclick={save}
            disabled={saving || !form.collection_name || !form.column_name}
            class="btn btn-primary btn-sm gap-1"
          >
            {#if saving}
              <span class="loading loading-spinner loading-xs"></span>
            {:else}
              <Check class="h-4 w-4" />
            {/if}
            {editingId ? m['rls.update']() : m['common.create']()}
          </button>
        </div>
      </div>
    {/if}

    <!-- Empty state -->
    {#if filtered.length === 0 && !showForm}
      <div class="flex flex-col items-center justify-center py-24 text-center">
        <div class="mb-4 rounded-full border border-base-content/10 bg-base-200 p-5">
          <TableProperties class="h-10 w-10 text-base-content/55" />
        </div>
        <h2 class="text-lg font-semibold">{m['colPerms.emptyTitle']()}</h2>
        <p class="mt-1 text-sm text-base-content/65">
          {m['colPerms.emptyDesc1']()}<br/>
          {m['colPerms.emptyDesc2']()}
        </p>
        <button onclick={openNew} class="btn btn-primary btn-sm mt-4 gap-1">
          <Plus class="h-4 w-4" /> {m['colPerms.newRule']()}
        </button>
      </div>

    {:else if filtered.length > 0}
      <div class="overflow-x-auto rounded-xl border border-base-content/10">
        <table class="table table-sm w-full">
          <thead>
            <tr class="text-xs text-base-content/65">
              <th>{m['common.col.collection']()}</th>
              <th>{m['common.col.field']()}</th>
              <th>{m['common.col.role']()}</th>
              <th class="text-center">{m['colPerms.canRead']()}</th>
              <th class="text-center">{m['colPerms.canWrite']()}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each filtered as perm (perm.id)}
              <tr class="hover:bg-base-200/50">
                <td class="font-semibold">{collectionName(perm.collection_name)}</td>
                <td class="text-primary">{fieldName(perm)}</td>
                <td>
                  <span class="badge badge-ghost badge-sm">{perm.role === '*' ? m['rls.allRolesOpt']() : perm.role}</span>
                </td>
                <td class="text-center">
                  <input
                    type="checkbox"
                    checked={perm.can_read}
                    onchange={(e) => toggleField(perm, 'can_read', e.currentTarget)}
                    aria-label="{m['colPerms.canRead']()}: {fieldName(perm)}, {perm.role}"
                    class="checkbox checkbox-sm checkbox-primary"
                  />
                </td>
                <td class="text-center">
                  <input
                    type="checkbox"
                    checked={perm.can_write}
                    onchange={(e) => toggleField(perm, 'can_write', e.currentTarget)}
                    aria-label="{m['colPerms.canWrite']()}: {fieldName(perm)}, {perm.role}"
                    class="checkbox checkbox-sm checkbox-success"
                  />
                </td>
                <td class="text-right">
                  <div class="flex justify-end gap-1">
                    <button onclick={() => openEdit(perm)} class="btn btn-ghost btn-xs">
                      {m['common.edit']()}
                    </button>
                    <button onclick={() => confirmDelete(perm)} class="btn btn-ghost btn-xs text-error" aria-label="{m['colPerms.deleteTitle']()}: {fieldName(perm)}, {perm.role}">
                      <Trash2 class="h-3.5 w-3.5" />
                    </button>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

  </div>
{/if}

<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
