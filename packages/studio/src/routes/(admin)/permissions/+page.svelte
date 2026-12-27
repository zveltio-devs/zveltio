<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import {
  Shield,
  Save,
  Plus,
  Trash2,
  LoaderCircle,
  GitBranch,
  ChevronRight,
  ArrowRight,
  Database,
  Puzzle,
  Globe,
  Users,
} from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import SearchBar from '#lib/components/common/SearchBar.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

type Resource = {
  name: string;
  display_name: string;
  type: 'collection' | 'extension';
  actions: string[];
};

let resources = $state<Resource[]>([]);
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let roles = $state<any[]>([]);
let permissions = $state(new Map<string, Set<string>>());
// The rules' version as loaded: a save made from a stale load is refused (409).
let permissionsVersion = '';
let loading = $state(true);
let saving = $state(false);
let saved = $state(false);
let tab = $state<'matrix' | 'roles' | 'hierarchy'>('matrix');
let selectedRoleId = $state<string>('');

let newRoleName = $state('');
let newRoleDesc = $state('');
let creatingRole = $state(false);

let hierarchy = $state<Array<{ child: string; parent: string }>>([]);
let hierChild = $state('');
let hierParent = $state('');
let hierSaving = $state(false);
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });

/** The role the engine reads a visitor without a session as (ADR 0017). It is an ordinary role, made here. */
const PUBLIC_ROLE = 'public';
const hasPublicRole = $derived(roles.some((r) => r.name === PUBLIC_ROLE));

/** What every account holds (engine `MEMBER_ROLE`): the first thing a new instance is asked. */
const MEMBER_ROLE = 'member';

const roleNames = $derived([
  ...new Set(['god', 'admin', MEMBER_ROLE, ...roles.map((r) => r.name)]),
]);

let matrixFilter = $state('');

const collections = $derived(
  resources
    .filter((r) => r.type === 'collection')
    .filter(
      (r) =>
        !matrixFilter ||
        r.display_name.toLowerCase().includes(matrixFilter.toLowerCase()) ||
        r.name.toLowerCase().includes(matrixFilter.toLowerCase()),
    ),
);
const extensionResources = $derived(
  resources
    .filter((r) => r.type === 'extension')
    .filter(
      (r) =>
        !matrixFilter ||
        r.display_name.toLowerCase().includes(matrixFilter.toLowerCase()) ||
        r.name.toLowerCase().includes(matrixFilter.toLowerCase()),
    ),
);
const totalCollections = $derived(resources.filter((r) => r.type === 'collection').length);
// A collection an extension declares also carries `execute` (its actions);
// the column shows only when one listed does, empty where a row has none.
const COLLECTION_ACTIONS = ['read', 'create', 'update', 'delete'];
const COLLECTION_ACTIONS_EXEC = [...COLLECTION_ACTIONS, 'execute'];
const collectionsExecute = $derived(collections.some((r) => r.actions.includes('execute')));
const totalExtensionResources = $derived(resources.filter((r) => r.type === 'extension').length);

onMount(async () => {
  await loadAll();
  await loadHierarchy();
});

async function loadAll() {
  loading = true;
  try {
    const [resRes, rolRes, permRes] = await Promise.all([
      api.get<{ resources: Resource[] }>('/api/admin/resources'),
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      api.get<{ roles: any[] }>('/api/admin/roles'),
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      api.get<{ permissions: any[]; version: string }>('/api/admin/permissions'),
    ]);
    resources = resRes.resources || [];
    const listed = rolRes.roles || [];
    roles = [
      ...listed.filter((r) => r.name === MEMBER_ROLE),
      ...listed.filter((r) => r.name !== MEMBER_ROLE),
    ];
    if (!selectedRoleId && roles.length > 0) selectedRoleId = roles[0].id;

    const map = new Map<string, Set<string>>();
    for (const p of permRes.permissions || []) {
      const key = `${p.role_id}:${p.resource}`;
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(p.action);
    }
    permissions = map;
    permissionsVersion = permRes.version;
  } finally {
    loading = false;
  }
}

async function loadHierarchy() {
  const res = await api.get<{ hierarchy: Array<{ child: string; parent: string }> }>(
    '/api/admin/roles/hierarchy',
  );
  hierarchy = res.hierarchy ?? [];
}

function has(roleId: string, resource: string, action: string) {
  return permissions.get(`${roleId}:${resource}`)?.has(action) ?? false;
}

function toggle(roleId: string, resource: string, action: string) {
  const key = `${roleId}:${resource}`;
  if (!permissions.has(key)) permissions.set(key, new Set());
  const s = permissions.get(key)!;
  s.has(action) ? s.delete(action) : s.add(action);
  permissions = new Map(permissions);
}

async function saveMatrix() {
  saving = true;
  saved = false;
  try {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const list: any[] = [];
    for (const [key, acts] of permissions) {
      const [role_id, resource] = key.split(':');
      for (const action of acts) list.push({ role_id, resource, action, conditions: {} });
    }
    await api.post('/api/admin/permissions/bulk', {
      permissions: list,
      version: permissionsVersion,
    });
    saved = true;
    toast.success(m['permissions.saved']());
    setTimeout(() => (saved = false), 3000);
  } catch (err) {
    // Someone changed the rules since this screen loaded: say so, then show what holds now.
    if ((err as { status?: number }).status === 409) {
      toast.error(m['permissions.changedReload']());
      await loadAll();
    } else {
      toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
    }
  } finally {
    saving = false;
  }
}

async function createRole(name: string, description: string) {
  if (!name.trim()) return;
  creatingRole = true;
  try {
    await api.post('/api/admin/roles', { name: name.trim(), description: description.trim() });
    newRoleName = '';
    newRoleDesc = '';
    await loadAll();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['roles.createFailed']());
  } finally {
    creatingRole = false;
  }
}

async function deleteRole(id: string, name: string) {
  confirmState = {
    open: true,
    title: m['confirm.deleteRole.title'](),
    message: m['confirm.deleteRole.message']({ name }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/admin/roles/${id}`);
        if (selectedRoleId === id) selectedRoleId = roles.find((r) => r.id !== id)?.id ?? '';
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : m['roles.deleteFailed']());
      }
    },
  };
}

async function addInheritance() {
  if (!hierChild || !hierParent) return;
  hierSaving = true;
  try {
    await api.post('/api/admin/roles/hierarchy', { child: hierChild, parent: hierParent });
    hierChild = '';
    hierParent = '';
    await loadHierarchy();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['perms.addInheritanceFailed']());
  } finally {
    hierSaving = false;
  }
}

async function removeInheritance(child: string, parent: string) {
  try {
    await api.delete('/api/admin/roles/hierarchy', { child, parent });
    await loadHierarchy();
  } catch (e) {
    // An unhandled rejection left the edge on screen as though it were gone:
    // the role kept inheriting, and nothing said so.
    toast.error(e instanceof Error ? e.message : m['permissions.updateFailed']());
  }
}

const selectedRole = $derived(roles.find((r) => r.id === selectedRoleId));
</script>

<div class="space-y-6">
  <PageHeader title={m['nav.permissions']()} subtitle={m['permissions.subtitle']()}>
    {#if tab === 'matrix'}
    <button class="btn {saved ? 'btn-success' : 'btn-primary'} btn-sm" onclick={saveMatrix} disabled={saving}>
      {#if saving}<LoaderCircle size={16} class="animate-spin" />{:else}<Save size={16} />{/if}
      {saved ? `✓ ${m['common.saved']()}` : m['common.save']()}
    </button>
    {/if}
  </PageHeader>

  <div class="tabs tabs-bordered">
    <button class="tab {tab === 'matrix' ? 'tab-active' : ''}" onclick={() => (tab = 'matrix')}>{m['permissions.matrix']()}</button>
    <button class="tab {tab === 'roles' ? 'tab-active' : ''}" onclick={() => (tab = 'roles')}>{m['permissions.rolesCount']({ count: roles.length })}</button>
    <button class="tab {tab === 'hierarchy' ? 'tab-active' : ''}" onclick={() => (tab = 'hierarchy')}>{m['permissions.hierarchy']()}</button>
  </div>

  {#if loading}
    <LoadingSkeleton type="table" rows={5} />
  {:else if tab === 'matrix'}

    {#if roles.length === 0}
      <div class="alert alert-info">
        <Shield size={20} />
        <span>{m['permissions.needRole']()}</span>
      </div>
    {:else}

      <!-- Role selector tabs -->
      <div class="flex gap-1 flex-wrap border-b border-base-300 pb-3">
        {#each roles as role}
        <button
          class="btn btn-sm {selectedRoleId === role.id ? 'btn-primary' : 'btn-ghost'}"
          onclick={() => (selectedRoleId = role.id)}
        >
          <Shield size={13} />
          {role.name}
        </button>
        {/each}
      </div>

      {#if selectedRole}
      <div class="space-y-6">

        {#if selectedRole.name === PUBLIC_ROLE}
          <div class="alert alert-warning text-sm" role="note">
            <Globe size={16} class="shrink-0" />
            <span>{m['permissions.publicRoleWarning']()}</span>
          </div>
        {/if}

        {#if selectedRole.name === MEMBER_ROLE}
          <div class="alert text-sm" role="note">
            <Users size={16} class="shrink-0" />
            <span>{m['permissions.memberHint']()}</span>
          </div>
        {/if}

        {#if totalCollections > 8}
          <SearchBar
            value={matrixFilter}
            onchange={(v) => (matrixFilter = v)}
            placeholder={m['permissions.filterResources']()}
          />
        {/if}

        <!-- Collections section -->
        {#if collections.length > 0}
        <div>
          <div class="flex items-center gap-2 mb-3">
            <Database size={15} class="text-base-content/65" />
            <span class="text-sm font-semibold text-base-content/65 uppercase tracking-wider">
              {matrixFilter
                ? m['permissions.collectionsFiltered']({ count: collections.length, total: totalCollections })
                : m['permissions.collectionsCount']({ count: collections.length })}
            </span>
          </div>

          <div class="border border-base-300 rounded-xl overflow-x-auto">
            <table class="table table-sm w-full">
              <thead class="bg-base-200">
                <tr>
                  <th class="w-1/3">{m['common.col.collection']()}</th>
                  <th class="text-center text-info">{m['common.view']()}</th>
                  <th class="text-center text-success">{m['common.create']()}</th>
                  <th class="text-center text-warning">{m['common.op.update']()}</th>
                  <th class="text-center text-error">{m['common.delete']()}</th>
                  {#if collectionsExecute}
                  <th class="text-center text-secondary">{m['permissions.execute']()}</th>
                  {/if}
                </tr>
              </thead>
              <tbody>
                {#each collections as res}
                <tr class="hover">
                  <td class="font-medium">{res.display_name}</td>
                  {#each collectionsExecute ? COLLECTION_ACTIONS_EXEC : COLLECTION_ACTIONS as action}
                  <td class="text-center">
                    {#if res.actions.includes(action)}
                    <input
                      type="checkbox"
                      class="checkbox checkbox-sm checkbox-primary"
                      aria-label={m['permissions.actionOnResource']({ action, resource: res.display_name })}
                      checked={has(selectedRole.id, res.name, action)}
                      onchange={() => toggle(selectedRole.id, res.name, action)}
                    />
                    {/if}
                  </td>
                  {/each}
                </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
        {/if}

        <!-- Extension resources section -->
        {#if extensionResources.length > 0}
        <div>
          <div class="flex items-center gap-2 mb-3">
            <Puzzle size={15} class="text-base-content/65" />
            <span class="text-sm font-semibold text-base-content/65 uppercase tracking-wider">
              {matrixFilter
                ? m['permissions.extensionResourcesFiltered']({ count: extensionResources.length, total: totalExtensionResources })
                : m['permissions.extensionResourcesCount']({ count: extensionResources.length })}
            </span>
          </div>

          <div class="border border-base-300 rounded-xl overflow-x-auto">
            <table class="table table-sm w-full">
              <thead class="bg-base-200">
                <tr>
                  <th class="w-1/3">{m['permissions.extensionResource']()}</th>
                  <th class="text-center text-info">{m['common.view']()}</th>
                  <th class="text-center text-success">{m['common.create']()}</th>
                  <th class="text-center text-warning">{m['common.op.update']()}</th>
                  <th class="text-center text-error">{m['common.delete']()}</th>
                  <th class="text-center text-secondary">{m['permissions.execute']()}</th>
                </tr>
              </thead>
              <tbody>
                {#each extensionResources as res}
                <tr class="hover">
                  <td class="font-medium font-mono text-xs">{res.display_name}</td>
                  <!-- By column, not by position: `$edge` offers `execute` alone. -->
                  {#each COLLECTION_ACTIONS_EXEC as action}
                  <td class="text-center">
                    {#if res.actions.includes(action)}
                    <input
                      type="checkbox"
                      class="checkbox checkbox-sm checkbox-primary"
                      aria-label={m['permissions.actionOnResource']({ action, resource: res.display_name })}
                      checked={has(selectedRole.id, res.name, action)}
                      onchange={() => toggle(selectedRole.id, res.name, action)}
                    />
                    {/if}
                  </td>
                  {/each}
                </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </div>
        {/if}

        {#if resources.length === 0}
        <div class="text-center text-base-content/65 py-8 text-sm">
          {m['permissions.noResources']()}
        </div>
        {/if}

      </div>
      {/if}

    {/if}

  {:else if tab === 'roles'}
    <div class="space-y-4">
      <div class="card bg-base-100">
        <div class="card-body p-4">
          <h3 class="font-semibold mb-3">{m['permissions.createRole']()}</h3>
          <div class="flex gap-2">
            <input class="input input-sm flex-1" bind:value={newRoleName} placeholder={m['permissions.rolePlaceholder']()} />
            <input class="input input-sm flex-1" bind:value={newRoleDesc} placeholder={m['permissions.descPlaceholder']()} />
            <button class="btn btn-primary btn-sm" onclick={() => createRole(newRoleName, newRoleDesc)} disabled={!newRoleName.trim() || creatingRole}>
              {#if creatingRole}<LoaderCircle size={14} class="animate-spin" />{:else}<Plus size={14} />{/if}
              {m['common.create']()}
            </button>
          </div>
        </div>
      </div>

      {#if !hasPublicRole}
        <div class="alert text-sm" role="note">
          <Globe size={16} class="shrink-0" />
          <span>{m['permissions.publicRoleHint']({ role: PUBLIC_ROLE })}</span>
          <button class="btn btn-sm" onclick={() => createRole(PUBLIC_ROLE, '')} disabled={creatingRole}>
            {m['permissions.publicRoleCreate']({ role: PUBLIC_ROLE })}
          </button>
        </div>
      {/if}

      {#if roles.length === 0}
        <p class="text-center text-base-content/65 py-8 text-sm">{m['permissions.noRoles']()}</p>
      {:else}
        <div class="space-y-2">
          {#each roles as role}
          <div class="card bg-base-100">
            <div class="card-body p-3 flex-row items-center justify-between">
              <div class="flex items-center gap-2">
                <Shield size={16} class="opacity-40" />
                <span class="font-medium">{role.name}</span>
                {#if role.description}<span class="text-sm text-base-content/65">{role.description}</span>{/if}
              </div>
              {#if !role.builtin}
                <button class="btn btn-ghost btn-xs text-error" aria-label={m['confirm.deleteRole.title']()} onclick={() => deleteRole(role.id, role.name)}>
                  <Trash2 size={14} />
                </button>
              {/if}
            </div>
          </div>
          {/each}
        </div>
      {/if}
    </div>

  {:else}
    <!-- Role Hierarchy tab -->
    <div class="space-y-6">

      <div class="alert alert-info text-sm">
        <GitBranch size={16} class="shrink-0" />
        <div>
          <p class="font-semibold">{m['permissions.casbinInheritance']()}</p>
          <p class="text-xs mt-0.5 opacity-80">
            {m['permissions.inheritanceExplained']({ example: 'manager → employee' })}
          </p>
        </div>
      </div>

      <div class="card bg-base-100">
        <div class="card-body p-4">
          <h3 class="font-semibold mb-3">{m['permissions.addInheritance']()}</h3>
          <div class="flex items-center gap-3 flex-wrap">
            <select class="select select-sm flex-1 min-w-32" bind:value={hierChild}>
              <option value="">{m['permissions.childRole']()}</option>
              {#each roleNames as r}<option value={r}>{r}</option>{/each}
            </select>
            <ArrowRight size={16} class="text-base-content/65 shrink-0" />
            <select class="select select-sm flex-1 min-w-32" bind:value={hierParent}>
              <option value="">{m['permissions.parentRole']()}</option>
              {#each roleNames as r}<option value={r}>{r}</option>{/each}
            </select>
            <button
              class="btn btn-primary btn-sm"
              onclick={addInheritance}
              disabled={!hierChild || !hierParent || hierChild === hierParent || hierSaving}
            >
              {#if hierSaving}<LoaderCircle size={14} class="animate-spin" />{:else}<Plus size={14} />{/if}
              {m['common.add']()}
            </button>
          </div>
          <p class="text-xs text-base-content/65 mt-2">{m['permissions.readsAs']()} <em>{m['permissions.inheritExplain']()}</em></p>
        </div>
      </div>

      <div>
        <h3 class="text-sm font-semibold text-base-content/65 uppercase tracking-wider mb-3">
          {m['permissions.activeRules']({ count: hierarchy.length })}
        </h3>
        {#if hierarchy.length === 0}
          <div class="text-center py-10 text-base-content/65">
            <GitBranch size={32} class="mx-auto mb-2 opacity-40" />
            <p class="text-sm">{m['permissions.noInheritance']()}</p>
            <p class="text-xs mt-1">{m['permissions.builtIn']()} <code>admin → *</code>, <code>god → admin</code></p>
          </div>
        {:else}
          <div class="space-y-2">
            {#each hierarchy as edge}
            <div class="card bg-base-100 hover:bg-base-300 transition-colors">
              <div class="card-body p-3 flex-row items-center gap-3">
                <div class="flex items-center gap-2 flex-1 min-w-0">
                  <span class="badge badge-outline badge-sm font-mono">{edge.child}</span>
                  <ChevronRight size={14} class="text-base-content/55 shrink-0" />
                  <span class="badge badge-primary badge-sm font-mono">{edge.parent}</span>
                  <span class="text-xs text-base-content/65 ml-1">{m['permissions.inherits']()}</span>
                </div>
                <button
                  class="btn btn-ghost btn-xs text-error shrink-0"
                  onclick={() => removeInheritance(edge.child, edge.parent)}
                  title={m['permissions.removeInheritance']()}
                ><Trash2 size={13} /></button>
              </div>
            </div>
            {/each}
          </div>
        {/if}
      </div>

      <div class="text-xs text-base-content/65 border border-base-300 rounded-lg p-3">
        <p class="font-semibold mb-1">{m['permissions.builtInRoles']()}</p>
        <ul class="space-y-0.5 ml-2">
          <li>• <code>god</code> {m['permissions.roleGod']()}</li>
          <li>• <code>admin</code> {m['permissions.roleAdmin']()}</li>
          <li>• <code>member</code> {m['permissions.roleMember']()}</li>
          <li>• <code>employee</code> {m['permissions.roleEmployee']()}</li>
          <li>• <code>manager</code> {m['permissions.roleManager']()}</li>
          <li>• <code>client</code> {m['permissions.roleClient']()}</li>
        </ul>
      </div>

    </div>
  {/if}
</div>

<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  confirmLabel={confirmState.confirmLabel ?? 'Confirm'}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
