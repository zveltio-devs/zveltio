<script lang="ts">
import ReachFields from '#lib/components/collections/ReachFields.svelte';
import type { Reach } from '#lib/components/collections/types.js';
import LinkTargetsInput from '#lib/components/fields/LinkTargetsInput.svelte';
import { i18n, m } from '#lib/i18n.svelte.js';
import { collectionLabel } from '#lib/components/collections/field-helpers.js';
import { page } from '$app/state';
import { replaceState } from '$app/navigation';
import { onMount } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { collectionsApi } from '#lib/api.js';
import { loadSharesIn } from '#lib/shares.js';
import { Table, Trash2, Settings, Database, Shield, GitFork, Plus } from '@lucide/svelte';
import { resolve } from '$app/paths';
import {
  DEFAULT_DIMENSIONS,
  dimensionsOk,
  MAX_DIMENSIONS,
} from '#lib/components/fields/dimensions.js';
import FormulaInput from '#lib/components/fields/FormulaInput.svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import { slugify } from '#lib/utils/slug.js';
import { toast } from '#lib/stores/toast.svelte.js';
import CrudListPage from '#lib/components/common/CrudListPage.svelte';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let collections = $state<any[]>([]);
let loading = $state(true);
let creating = $state(false);
let newCollectionName = $state('');
/** What people call it; its name follows until someone types their own. */
let newLabel = $state('');
let ownName = false;
let nameError = $state('');
// What the last attempt to create was refused for: per field row, and for the
// form as a whole. Apart from `nameError`, which holds the button back: a
// mistake in a field must not, or correcting the field leaves it disabled.
let fieldErrors = $state<Record<number, string>>({});
let formError = $state('');
let showCreateModal = $state(false);

// `?new=1` opens the create dialog.
//
// This is what lets the command palette DO something rather than only navigate:
// an action is a URL, so it also survives a bookmark, a paste into chat, and a
// reload — none of which a function call does. The parameter is read once on
// mount; leaving it in the address bar would reopen the dialog on every back
// navigation, so it is cleared as soon as it has been honoured.
$effect(() => {
  if (page.url.searchParams.get('new') === '1') {
    showCreateModal = true;
    const url = new URL(page.url.href);
    url.searchParams.delete('new');
    replaceState(url, {});
  }
});

type NewField = {
  name: string;
  type: string;
  required: boolean;
  related_collection?: string;
  enum_values_raw?: string;
  dimensions?: number | null;
  expression?: string;
  result?: string;
  related_collections?: string[];
};
/** ADR 0074: each person's own reach, unless the new collection is the tree's. */
let newReadReach = $state<Reach>('member');
let newWriteReach = $state<Reach>('member');
let newFields = $state<NewField[]>([{ name: '', type: 'text', required: false }]);
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let fieldTypes = $state<any[]>([]);
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let allCollections = $state<any[]>([]);
let search = $state('');

const RELATION_NEEDS_TARGET = new Set(['m2o', 'reference', 'o2m', 'm2m']);
const SYSTEM_FIELDS = new Set([
  'id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'tenant_id',
  'search_vector',
  'search_text',
]);

const categories = [
  { id: 'text', label: () => m['fields.cat.text']() },
  { id: 'number', label: () => m['fields.cat.number']() },
  { id: 'date', label: () => m['fields.cat.date']() },
  { id: 'media', label: () => m['fields.cat.media']() },
  { id: 'relation', label: () => m['fields.cat.relation']() },
  { id: 'location', label: () => m['fields.cat.location']() },
  { id: 'special', label: () => m['fields.cat.special']() },
  { id: 'advanced', label: () => m['fields.cat.advanced']() },
];

function getCategoryTypes(category: string) {
  return fieldTypes.filter((t) => t.category === category);
}

function parseEnumValues(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });

// The gate trims and the needle did not, so a trailing space — what a paste or
// a double-tapped spacebar leaves behind — matched nothing and the page claimed
// no collection matched.
const filtered = $derived.by(() => {
  const q = search.trim().toLowerCase();
  if (!q) return collections;
  return collections.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      (c.display_name ?? '').toLowerCase().includes(q) ||
      collectionLabel(c, i18n.locale).toLowerCase().includes(q),
  );
});

// Bulk-select state (L29). System collections (zv_*) can't be deleted —
// they're excluded from bulk selection to keep the action safe.
//
// Scoped to `filtered`, not to `collections`: the grid renders the filtered
// list, and select-all over the unfiltered one made a single click select every
// collection in the instance — the ones the search had hidden included — with
// an irreversible drop of table and data sitting next to it.
let selectedNames = $state<Set<string>>(new SvelteSet());
const selectableCollections = $derived(filtered.filter((c) => !c.is_system));
const selectedCount = $derived(selectedNames.size);
const allSelectable = $derived(
  selectableCollections.length > 0 && selectableCollections.every((c) => selectedNames.has(c.name)),
);
const someSelected = $derived(selectedCount > 0 && !allSelectable);
function toggleSelectCol(name: string) {
  const next = new SvelteSet(selectedNames);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  selectedNames = next;
}
function toggleSelectAll() {
  const next = new SvelteSet(selectedNames);
  if (allSelectable) {
    for (const c of selectableCollections) next.delete(c.name);
  } else {
    for (const c of selectableCollections) next.add(c.name);
  }
  selectedNames = next;
}
function clearColSelection() {
  selectedNames = new SvelteSet();
}

onMount(async () => {
  try {
    const typesRes = await collectionsApi.fieldTypes();
    fieldTypes = typesRes.field_types ?? [];
  } catch {
    /* non-fatal */
  }
  await loadCollections();
  await loadSharedIn();
});

// Collections this unit reads through another unit's share (ADR 0080 d9): what
// a reader sees is wider than the unit's own rows, so say so where they live.
// Any member of the unit reads it; when the read fails there is simply no badge.
let sharedIn = $state<Record<string, string>>({});
async function loadSharedIn() {
  const got = await loadSharesIn();
  if (!got) return;
  const next: Record<string, string> = {};
  for (const s of got.shares) {
    next[s.collection] = m['tenants.sharedBy']({
      unit: s.owner_tenant_name ?? s.owner_tenant_id,
      access:
        s.access === 'read_write' ? m['tenants.accessReadWrite']() : m['tenants.accessRead'](),
    });
  }
  sharedIn = next;
}

// The schema is not this person's to change: they open the collections they may read.
let readOnly = $state(false);
async function loadCollections() {
  loading = true;
  try {
    const res = await collectionsApi.list();
    collections = res.collections;
    readOnly = res.readOnly === true;
    allCollections = res.collections ?? [];
  } finally {
    loading = false;
  }
}

function clearErrors() {
  nameError = '';
  fieldErrors = {};
  formError = '';
}

function addField() {
  newFields = [...newFields, { name: '', type: 'text', required: false }];
}

function removeField(i: number) {
  newFields = newFields.filter((_, idx) => idx !== i);
  fieldErrors = {};
}

function validateName(name: string): string {
  if (!name) return m['collections.err.nameRequired']();
  if (!/^[a-z][a-z0-9_]*$/.test(name)) return m['collections.err.nameFormat']();
  if (collections.some((c) => c.name === name)) return m['collections.err.exists']({ name });
  return '';
}

function fieldMistake(f: NewField): string {
  const name = f.name.trim();
  if (!name) return m['collections.err.nameRequired']();
  if (SYSTEM_FIELDS.has(name)) return m['collections.err.systemField']({ name });
  if (RELATION_NEEDS_TARGET.has(f.type) && !f.related_collection) {
    return m['collections.err.fieldNeedsTarget']({ name });
  }
  if (f.type === 'enum' && parseEnumValues(f.enum_values_raw).length === 0) {
    return m['collections.err.fieldNeedsEnum']({ name });
  }
  if (f.type === 'vector' && !dimensionsOk(f.dimensions)) {
    return m['fields.err.dimensions']({ max: MAX_DIMENSIONS });
  }
  if (f.type === 'computed' && !f.expression?.trim()) return m['fields.err.formula']();
  return '';
}

/** The engine's reasons, each at the field its pointer names (`/fields/1/…`). */
function showRefusal(err: unknown) {
  const e = err as {
    message?: string;
    errors?: Array<{ pointer?: string; detail?: string }>;
  } | null;
  for (const { pointer, detail } of e?.errors ?? []) {
    const at = /^\/fields\/(\d+)(\/|$)/.exec(pointer ?? '');
    if (at && detail) fieldErrors[Number(at[1])] = detail;
    else if (pointer === '/name' && detail) nameError = detail;
  }
  if (!nameError && Object.keys(fieldErrors).length === 0) {
    formError = e?.message ?? m['collections.createFailed']();
  }
}

async function createCollection() {
  clearErrors();
  nameError = validateName(newCollectionName.trim());
  if (nameError) return;
  for (const [i, f] of newFields.entries()) {
    const wrong = fieldMistake(f);
    if (wrong) fieldErrors[i] = wrong;
  }
  if (Object.keys(fieldErrors).length > 0) return;
  creating = true;
  try {
    const payloadFields = newFields.map((f) => {
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const options: Record<string, any> = {};
      if (RELATION_NEEDS_TARGET.has(f.type) && f.related_collection) {
        options.related_collection = f.related_collection;
      }
      if (f.type === 'enum') {
        const values = parseEnumValues(f.enum_values_raw);
        if (values.length > 0) options.values = values;
      }
      if (f.type === 'vector' && f.dimensions) options.dimensions = f.dimensions;
      if (f.type === 'm2a' && f.related_collections?.length) {
        options.related_collections = f.related_collections;
      }
      if (f.type === 'computed') {
        options.expression = f.expression?.trim();
        options.result = f.result ?? 'number';
      }
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const body: Record<string, any> = {
        name: f.name.trim(),
        type: f.type,
        required: f.required && f.type !== 'computed',
      };
      if (Object.keys(options).length > 0) body.options = options;
      return body;
    });
    await collectionsApi.create({
      name: newCollectionName.trim(),
      ...(newLabel.trim() ? { displayName: newLabel.trim() } : {}),
      ...(newReadReach === 'tree' ? { readReach: newReadReach, writeReach: newWriteReach } : {}),
      fields: payloadFields,
    });
    showCreateModal = false;
    newCollectionName = '';
    newLabel = '';
    ownName = false;
    newReadReach = 'member';
    newWriteReach = 'member';
    newFields = [{ name: '', type: 'text', required: false }];
    clearErrors();
    await loadCollections();
  } catch (err) {
    showRefusal(err);
  } finally {
    creating = false;
  }
}

async function deleteCollection(name: string) {
  confirmState = {
    open: true,
    title: m['confirm.deleteCollection.title'](),
    message: m['collections.deleteMsg']({ name }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await collectionsApi.delete(name);
        // A deleted collection must not stay in the selection: the bulk bar
        // would keep counting it and the bulk drop would 404 on it.
        const next = new SvelteSet(selectedNames);
        next.delete(name);
        selectedNames = next;
        await loadCollections();
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } catch (err: any) {
        toast.error(err?.message ?? m['collections.deleteFailed']());
      }
    },
  };
}

async function deleteSelectedCollections() {
  const names = Array.from(selectedNames);
  if (names.length === 0) return;
  confirmState = {
    open: true,
    title: m['collections.bulkDeleteTitle']({ count: names.length }),
    message: m['collections.bulkDeleteMsg']({ count: names.length }),
    confirmLabel: m['common.deleteCount']({ count: names.length }),
    onconfirm: async () => {
      confirmState.open = false;
      const results = await Promise.allSettled(names.map((n) => collectionsApi.delete(n)));
      const failures = results.filter((r) => r.status === 'rejected').length;
      if (failures > 0) {
        toast.error(
          m['collections.droppedPartial']({
            ok: names.length - failures,
            total: names.length,
            failed: failures,
          }),
        );
      } else {
        toast.success(m['collections.dropped']({ count: names.length }));
      }
      clearColSelection();
      await loadCollections();
    },
  };
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function fieldCount(col: any): number {
  const f = typeof col.fields === 'string' ? JSON.parse(col.fields) : col.fields;
  return f?.length ?? 0;
}

// Note: system fields (id, created_at, updated_at, created_by, updated_by)
// are added automatically to every collection — do NOT include them here.
const TEMPLATES = [
  {
    id: 'blog',
    label: 'Blog Posts',
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'content', type: 'richtext', required: false },
      { name: 'slug', type: 'text', required: false },
      { name: 'published_at', type: 'datetime', required: false },
      { name: 'author', type: 'text', required: false },
    ],
  },
  {
    id: 'products',
    label: 'Products',
    fields: [
      { name: 'name', type: 'text', required: true },
      { name: 'price', type: 'number', required: false },
      { name: 'description', type: 'text', required: false },
      { name: 'sku', type: 'text', required: false },
      { name: 'stock', type: 'number', required: false },
    ],
  },
  {
    id: 'team',
    label: 'Team Members',
    fields: [
      { name: 'name', type: 'text', required: true },
      { name: 'email', type: 'email', required: true },
      { name: 'role', type: 'text', required: false },
      { name: 'department', type: 'text', required: false },
    ],
  },
  {
    id: 'orders',
    label: 'Orders',
    fields: [
      { name: 'order_number', type: 'text', required: true },
      { name: 'customer_name', type: 'text', required: true },
      { name: 'amount', type: 'number', required: true },
      { name: 'payment_method', type: 'text', required: false },
      { name: 'notes', type: 'text', required: false },
    ],
  },
  {
    id: 'events',
    label: 'Events',
    fields: [
      { name: 'title', type: 'text', required: true },
      { name: 'description', type: 'text', required: false },
      { name: 'start_date', type: 'datetime', required: true },
      { name: 'end_date', type: 'datetime', required: false },
      { name: 'location', type: 'text', required: false },
    ],
  },
];

let selectedTemplate = $state<string | null>(null);

function applyTemplate(tmpl: (typeof TEMPLATES)[0]) {
  selectedTemplate = tmpl.id;
  newFields = tmpl.fields.map((f) => ({ ...f }));
  fieldErrors = {};
  if (!newCollectionName) {
    newCollectionName = tmpl.id;
    nameError = validateName(tmpl.id);
  }
}

function clearTemplate() {
  selectedTemplate = null;
  fieldErrors = {};
  newFields = [{ name: '', type: 'text', required: false }];
}
</script>

<CrudListPage
  title={m['nav.collections']()}
  subtitle={m['collections.subtitle']()}
  count={collections.length}
  visibleCount={filtered.length}
  {loading}
  search={search}
  onSearchChange={(v) => { search = v; clearColSelection(); }}
  actionLabel={readOnly ? undefined : m['dashboard.newCollection']()}
  onAction={() => { showCreateModal = true; clearErrors(); }}
  empty={readOnly ? {
    illustration: 'table',
    title: m['dashboard.noCollections'](),
    description: m['dashboard.noCollectionsDesc'](),
  } : {
    illustration: 'table',
    illustrationColor: 'text-primary',
    title: 'Build your first collection',
    description: 'Collections are the schema-less tables where Zveltio stores your data. Pick a template below or start blank.',
    actionLabel: m['collections.create'](),
    onAction: () => (showCreateModal = true),
  }}
  noSearchMatch={searchNoMatch}
>
  {#snippet headerExtras()}
    {#if selectedCount > 0}
      <div role="region" aria-label={m['common.bulkActions']()} class="card bg-primary/5 border border-primary/30">
        <div class="card-body p-3 flex flex-row items-center gap-3">
          <span class="text-sm">{m['common.selectedCount']({ count: selectedCount })}</span>
          <button type="button" class="btn btn-ghost btn-sm" onclick={clearColSelection} aria-label={m['common.clearSelection']()}>{m['common.clear']()}</button>
          <div class="grow"></div>
          <button type="button" class="btn btn-error btn-sm gap-2" onclick={deleteSelectedCollections} aria-label={m['collections.deleteSelected']()}>
            <Trash2 size={14} /> {m['data.deleteSelected']({ count: selectedCount })}
          </button>
        </div>
      </div>
    {:else if !readOnly && selectableCollections.length > 0}
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <label class="flex items-center gap-2 text-xs text-base-content/65 cursor-pointer w-fit">
          <input
            type="checkbox"
            class="checkbox checkbox-xs"
            checked={allSelectable}
            indeterminate={someSelected}
            onchange={toggleSelectAll}
            aria-label={m['collections.selectAll']()}
          />
          {m['data.selectAll']()}
        </label>
        <a href={resolve(`collections/erd`)} class="btn btn-ghost btn-xs gap-1.5" title={m['collections.viewDiagram']()}>
          <GitFork size={13} /> {m['erd.title']()}
        </a>
      </div>
    {/if}
  {/snippet}

  {#snippet list()}
    <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {#each filtered as col (col.name)}
        <!-- `relative` + acțiuni absolute: în flux, cele trei butoane invizibile
             (`opacity-0`) rezervau 93px dintr-un rând de 201px, deci titlul primea
             96px și „Contacts" se rupea „Cont / acts". -->
        <div class="group card relative bg-base-100 shadow-z1 transition-shadow hover:shadow-z2 border {selectedNames.has(col.name) ? 'border-primary' : 'border-transparent hover:border-base-300'}">
          <div class="card-body p-4 gap-3">
            <div class="flex items-start justify-between gap-2">
              <div class="flex min-w-0 flex-1 items-center gap-2">
                {#if !readOnly && !col.is_system}
                  <input
                    type="checkbox"
                    class="checkbox checkbox-xs shrink-0"
                    checked={selectedNames.has(col.name)}
                    onchange={() => toggleSelectCol(col.name)}
                    aria-label={m['collections.selectItem']({ name: collectionLabel(col, i18n.locale) })}
                  />
                {/if}
                <div class="p-1.5 rounded-lg bg-primary/10 shrink-0">
                  <Table size={14} class="text-primary" />
                </div>
                <div class="min-w-0">
                  <h3 class="truncate text-sm font-semibold" title={collectionLabel(col, i18n.locale)}>{collectionLabel(col, i18n.locale)}</h3>
                  <p class="truncate font-mono text-xs text-base-content/65" title={col.name}>{col.name}</p>
                </div>
              </div>
              <div class="absolute right-2 top-2 flex gap-0.5 rounded-lg bg-base-200/90 opacity-0 backdrop-blur-sm transition-opacity group-hover:bg-base-300/90 group-hover:opacity-100 focus-within:opacity-100">
                <a href={resolve(`collections/${col.name}`)} class="btn btn-ghost btn-xs" title={m['collections.openCollection']()} aria-label={m['collections.openItem']({ name: collectionLabel(col, i18n.locale) })}>
                  <Settings size={13} />
                </a>
                <a href={resolve(`permissions?collection=${col.name}`)} class="btn btn-ghost btn-xs" title={m['dashboard.collectionPerms']()} aria-label={m['collections.permsItem']({ name: collectionLabel(col, i18n.locale) })}>
                  <Shield size={13} />
                </a>
                {#if !readOnly && !col.is_system}
                  <button type="button"
                    onclick={() => deleteCollection(col.name)}
                    class="btn btn-ghost btn-xs text-error"
                    title={m['collections.deleteCollection']()}
                    aria-label={m['collections.deleteItem']({ name: collectionLabel(col, i18n.locale) })}
                  >
                    <Trash2 size={13} />
                  </button>
                {/if}
              </div>
            </div>
            <div class="flex gap-1.5 flex-wrap">
              <span class="badge badge-outline badge-xs">{m['schema.fieldsCount']({ count: fieldCount(col) })}</span>
              {#if col.route_group}
                <span class="badge badge-ghost badge-xs">{col.route_group}</span>
              {/if}
              {#if col.is_system}
                <span class="badge badge-info badge-xs">system</span>
              {/if}
              {#if sharedIn[col.name]}
                <span class="badge badge-accent badge-xs">{sharedIn[col.name]}</span>
              {/if}
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/snippet}
</CrudListPage>

{#snippet searchNoMatch(q: string)}
  <p class="text-center text-sm text-base-content/65 py-8">{m['collections.noMatch']({ query: q })}</p>
{/snippet}

<!-- Create Modal -->
{#if showCreateModal}
  <Modal bind:open={showCreateModal} title={m['dashboard.newCollection']()} size="lg" onSubmit={() => createCollection()}>

      <!-- Template picker -->
      <div class="mb-5">
        <p class="text-sm font-medium mb-2">{m['collections.fromTemplate']()}</p>
        <div class="grid grid-cols-3 gap-2">
          {#each TEMPLATES as tmpl}
            <button
              type="button"
              class="border rounded-lg p-2.5 text-left transition-[border-color,background-color]
                     {selectedTemplate === tmpl.id
                       ? 'border-primary bg-primary/5'
                       : 'border-base-300 hover:border-primary/40'}"
              onclick={() => applyTemplate(tmpl)}
            >
              <div class="font-medium text-xs">{tmpl.label}</div>
              <div class="text-base-content/65 text-[10px] mt-0.5">{m['common.fields']()}: {tmpl.fields.length}</div>
            </button>
          {/each}
          <button
            type="button"
            class="border rounded-lg p-2.5 text-left transition-[border-color,background-color]
                   {selectedTemplate === null
                     ? 'border-primary bg-primary/5'
                     : 'border-base-300 hover:border-primary/40'}"
            onclick={clearTemplate}
          >
            <div class="font-medium text-xs">{m['collections.blank']()}</div>
            <div class="text-base-content/65 text-[10px] mt-0.5">{m['collections.startEmpty']()}</div>
          </button>
        </div>
      </div>

      <div class="form-control mb-4">
        <label class="label" for="col-label">
          <span class="label-text font-medium">{m['common.col.name']()}</span>
        </label>
        <input
          id="col-label"
          type="text"
          bind:value={newLabel}
          oninput={() => {
            if (ownName) return;
            newCollectionName = slugify(newLabel);
            nameError = newCollectionName ? validateName(newCollectionName) : '';
          }}
          placeholder={m['onboarding.egBlogPosts']()}
          class="input w-full"
          maxlength="200"
          autocomplete="off"
        />
      </div>

      <div class="form-control mb-4">
        <label class="label" for="col-name">
          <span class="label-text font-medium">{m['onboarding.slug']()} <span class="text-base-content/65">{m['onboarding.autoGenerated']()}</span></span>
          <span class="label-text-alt text-base-content/65">{m['collections.nameHint']()}</span>
        </label>
        <input
          id="col-name"
          type="text"
          bind:value={newCollectionName}
          oninput={() => { ownName = newCollectionName !== ''; nameError = validateName(newCollectionName.trim()); }}
          placeholder={m['collections.namePlaceholder']()}
          class="input w-full {nameError ? 'input-error' : ''}"
          pattern="[a-z][a-z0-9_]*"
          maxlength="59"
          autocomplete="off"
        />
        {#if nameError}
          <span class="label text-error text-xs mt-1">{nameError}</span>
        {/if}
      </div>

      <div class="space-y-2 mb-5">
        <div class="flex items-center justify-between">
          <span class="text-sm font-medium">{m['common.fields']()}</span>
          <button type="button" class="btn btn-ghost btn-xs" onclick={addField}>
            <Plus size={13} /> {m['fields.addField']()}
          </button>
        </div>

        {#each newFields as field, i}
          {const isReserved = $derived(SYSTEM_FIELDS.has(field.name.trim()))}
          <div class="flex flex-wrap gap-2 items-start border rounded-lg p-3 {isReserved || fieldErrors[i] ? 'border-error/60 bg-error/5' : 'border-base-300'}">
            <div class="flex-1 min-w-36">
              <input
                type="text"
                bind:value={field.name}
                placeholder="field_name"
                class="input input-sm font-mono w-full {isReserved ? 'input-error' : ''}"
                pattern="[a-z][a-z0-9_]*"
                maxlength="63"
              />
              {#if isReserved}
                <p class="text-error text-[10px] mt-0.5">{m['collections.systemField']()}</p>
              {/if}
            </div>
            <select class="select select-sm w-44" aria-label={m['common.col.type']()} bind:value={field.type}>
              {#each categories as cat}
                {const types = $derived(getCategoryTypes(cat.id))}
                {#if types.length > 0}
                  <optgroup label={cat.label()}>
                    {#each types as t}
                      <option value={t.type}>{t.label}</option>
                    {/each}
                  </optgroup>
                {/if}
              {/each}
            </select>
            {#if field.type !== 'computed'}
              <label class="flex items-center gap-1.5 text-xs whitespace-nowrap self-center">
                <input type="checkbox" bind:checked={field.required} class="checkbox checkbox-xs" />
                {m['common.required']()}
              </label>
            {/if}
            {#if newFields.length > 1}
              <button type="button" onclick={() => removeField(i)} class="btn btn-ghost btn-xs text-error self-center" aria-label={`${m['common.delete']()} ${field.name}`}>
                <Trash2 size={13} />
              </button>
            {/if}
            {#if RELATION_NEEDS_TARGET.has(field.type)}
              <div class="w-full">
                <select class="select select-sm w-full" bind:value={field.related_collection}>
                  <option value="">{m['collections.targetCollection']()}</option>
                  {#each allCollections as c}
                    <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
                  {/each}
                </select>
              </div>
            {/if}
            {#if field.type === 'enum'}
              <div class="w-full">
                <textarea
                  class="textarea textarea-sm w-full font-mono"
                  rows="2"
                  placeholder={m['collections.enumPlaceholder']()}
                  bind:value={field.enum_values_raw}
                ></textarea>
              </div>
            {/if}
            {#if field.type === 'vector'}
              <label class="w-full flex flex-wrap items-center gap-2 text-xs">
                {m['fields.dimensions']()}
                <input
                  type="number"
                  min="1"
                  max={MAX_DIMENSIONS}
                  step="1"
                  placeholder={String(DEFAULT_DIMENSIONS)}
                  class="input input-sm w-28"
                  bind:value={field.dimensions}
                />
                <span class="text-base-content/65">{m['fields.hint.dimensions']()}</span>
              </label>
            {/if}
            {#if field.type === 'm2a'}
              <LinkTargetsInput bind:chosen={field.related_collections} {allCollections} />
            {/if}
            {#if field.type === 'computed'}
              <FormulaInput id="new_formula_{i}" bind:expression={field.expression} bind:result={field.result} />
            {/if}
            {#if fieldErrors[i] && !isReserved}
              <p role="alert" class="w-full text-error text-xs">{fieldErrors[i]}</p>
            {/if}
          </div>
        {/each}
      </div>

      <!-- Folded: one unit, or a collection each unit keeps to itself, needs none of it. -->
      <details class="mb-5 rounded-lg border border-base-300 p-3" open={newReadReach === 'tree'}>
        <summary class="cursor-pointer text-sm font-medium">{m['col.reach.title']()}</summary>
        <div class="mt-3 flex flex-col gap-3">
          <p class="text-xs text-base-content/65">{m['col.reach.hint']()}</p>
          <ReachFields bind:read={newReadReach} bind:write={newWriteReach} />
        </div>
      </details>

      {#if formError}
        <p role="alert" class="text-error text-sm">{formError}</p>
      {/if}

      <div class="modal-action">
        <button type="button" class="btn btn-ghost" onclick={() => { showCreateModal = false; clearErrors(); }}>{m['common.cancel']()}</button>
        <button type="submit" class="btn btn-primary" disabled={creating || !!nameError}>
          {#if creating}<span class="loading loading-spinner loading-sm"></span>{/if}
          {m['collections.create']()}
        </button>
      </div>
  </Modal>
{/if}

<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
