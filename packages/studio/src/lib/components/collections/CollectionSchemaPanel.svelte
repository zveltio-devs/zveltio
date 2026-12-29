<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
import {
  Plus,
  Trash2,
  X,
  ArrowRight,
  GitFork,
  Columns,
  Languages,
  Calculator,
  Link2,
  EyeOff,
  FileSymlink,
} from '@lucide/svelte';
import { api, collectionsApi } from '#lib/api.js';
import { toast } from '#lib/stores/toast.svelte.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import TranslationsEditor from '#lib/components/collections/TranslationsEditor.svelte';
import AddFieldDrawer from '#lib/components/fields/AddFieldDrawer.svelte';
import FormulaEditor from '#lib/components/fields/FormulaEditor.svelte';
import LinkTargetsEditor from '#lib/components/fields/LinkTargetsEditor.svelte';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import { collectionLabel, fieldBadgeColor } from '#lib/components/collections/field-helpers.js';
import type {
  CollectionField,
  Relation,
  FieldType,
  CollectionSummary,
} from '#lib/components/collections/types.js';

// Schema tab for a collection: custom fields (add/drop via AddFieldDrawer),
// virtual relations (add/delete via the inline builder), and the read-only
// system-fields list. Extracted from collections/[name]/+page.svelte (H-07
// studio split). The page owns the canonical collection/relations state and
// re-fetches it on `onSchemaChanged`; this component only issues the mutating
// API calls + drives the schema UI. The Add Field / Add Relation header buttons
// live in the page header and reach in via `openAddField()` / `openRelForm()`.
let {
  collectionName,
  customFields,
  relations,
  fieldTypes,
  allCollections,
  m2oTargetMap,
  loading,
  ownerExtension = null,
  onSchemaChanged,
}: {
  collectionName: string;
  customFields: CollectionField[];
  relations: Relation[];
  fieldTypes: FieldType[];
  allCollections: CollectionSummary[];
  m2oTargetMap: Record<string, string>;
  loading: boolean;
  /** The extension that owns this collection (ADR 0012), if one does. */
  ownerExtension?: string | null;
  onSchemaChanged: () => Promise<void> | void;
} = $props();

// M2O fields already live in customFields (FK column in this table).
// O2M / M2M are virtual — no FK column here → shown only in Relations.
const virtualRelations = $derived(relations.filter((r) => r.type !== 'm2o'));

// ── Fields ────────────────────────────────────────────────────────────────
let addFieldOpen = $state(false);
export function openAddField() {
  addFieldOpen = true;
}

async function handleAddField(body: Record<string, unknown>) {
  const exists = customFields.find((f) => f.name === body.name);
  if (exists) throw new Error(`Field '${body.name}' already exists`);
  await api.post(`/api/collections/${collectionName}/fields`, body);
  await onSchemaChanged();
}

// ADR 0073: a field's labels and choice labels per locale (PATCH replaces its map).
let editing = $state<CollectionField | null>(null);
let editingOpen = $state(false);
const choicesOf = (f: CollectionField): string[] => {
  const v = (f.options as { values?: unknown } | undefined)?.values;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};
async function saveFieldTranslations(translations: Record<string, Record<string, unknown>>) {
  await api.patch(`/api/collections/${collectionName}/fields/${editing?.name}`, { translations });
  await onSchemaChanged();
}

// ADR 0089: a computed field's formula. The engine answers a new one with a job.
let formulaOf = $state<CollectionField | null>(null);
let formulaOpen = $state(false);
const formula = (f: CollectionField): string => {
  const e = (f.options as { expression?: unknown } | undefined)?.expression;
  return f.type === 'computed' && typeof e === 'string' ? e : '';
};
async function saveFormula(expression: string) {
  const { job_id } = await api.patch<{ job_id: string }>(
    `/api/collections/${collectionName}/fields/${formulaOf?.name}`,
    { expression },
  );
  await collectionsApi.waitForJob(job_id);
  await onSchemaChanged();
}

// ADR 0090: the collections an m2a field links to; none named is any.
let targetsOf = $state<CollectionField | null>(null);
let targetsOpen = $state(false);
const linkedTo = (f: CollectionField): string[] => {
  const list = (f.options as { related_collections?: unknown } | undefined)?.related_collections;
  return Array.isArray(list) ? (list as string[]) : [];
};
async function saveTargets(chosen: string[]) {
  await api.patch(`/api/collections/${collectionName}/fields/${targetsOf?.name}`, {
    related_collections: chosen.length > 0 ? chosen : null,
  });
  await onSchemaChanged();
}

// What an administrator permits on one field, by the id of the permit: to link
// records its writer cannot see (ADR 0102), to open the file its record owns
// (ADR 0106). An instance administrator's to read and to give, so for anyone else
// there is none here and no button.
type Permit = 'link_unreadable' | 'open_file';
const PERMITS = '/api/admin/field-permits';
const PERMIT_TEXT = {
  link_unreadable: 'fields.linkPermit',
  open_file: 'fields.filePermit',
} as const;
let permits = $state<Record<string, string> | null>(null);
const permitOn = (field: string, permit: Permit) => permits?.[`${permit} ${field}`];
async function loadPermits(collection: string) {
  try {
    const { field_permits } = await api.get<{
      field_permits: { id: string; field_name: string; permit: string }[];
    }>(`${PERMITS}?collection=${encodeURIComponent(collection)}`);
    if (collection !== collectionName) return;
    permits = Object.fromEntries(field_permits.map((p) => [`${p.permit} ${p.field_name}`, p.id]));
  } catch {
    if (collection === collectionName) permits = null;
  }
}
$effect(() => {
  void loadPermits(collectionName);
});
const makesLinks = (f: CollectionField): boolean =>
  ['m2o', 'reference', 'm2m', 'm2a'].includes(f.type) || !!m2oTargetMap[f.name];
/** The one permit that applies to the field, if any does. */
const permitOf = (f: CollectionField): Permit | null =>
  makesLinks(f) ? 'link_unreadable' : f.type === 'file' && f.ownsFile === true ? 'open_file' : null;

function togglePermit(field: string, permit: Permit) {
  const id = permitOn(field, permit);
  const text = PERMIT_TEXT[permit];
  confirmState = {
    open: true,
    title: m[text](),
    message: (id ? m[`${text}.takeMsg`] : m[`${text}.giveMsg`])({ field }),
    confirmLabel: id ? m[`${text}.take`]() : m[`${text}.give`](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        if (id) await api.delete(`${PERMITS}/${id}`);
        else {
          await api.post(PERMITS, {
            collection_name: collectionName,
            field_name: field,
            permit,
          });
        }
      } catch (err) {
        toast.error((err as Error).message);
      }
      await loadPermits(collectionName);
    },
  };
}

function deleteField(fieldName: string) {
  confirmState = {
    open: true,
    title: m['fields.deleteField'](),
    message: `Delete field '${fieldName}'? This will permanently DROP the column and all its data.`,
    confirmLabel: m['fields.dropField'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/collections/${collectionName}/fields/${fieldName}`);
        await onSchemaChanged();
        toast.success(`Field '${fieldName}' deleted`);
      } catch (err) {
        toast.error((err as Error).message);
      }
    },
  };
}

// ── Relations ─────────────────────────────────────────────────────────────
let showRelForm = $state(false);
let savingRel = $state(false);
let relFormError = $state('');
let relForm = $state({
  name: '',
  type: 'o2m' as string,
  source_field: '', // m2o: FK col in this table; o2m/m2m: virtual alias
  target_collection: '',
  target_field: '', // o2m only: FK col in target table
  on_delete: 'SET NULL',
});
let targetFields = $state<CollectionField[]>([]);

const relTypesMeta = [
  {
    value: 'm2o',
    symbol: '∞→1',
    label: () => m['relations.m2o.label'](),
    example: (src: string, tgt: string) =>
      m['relations.m2o.example']({ src: singular(src), tgt: singular(tgt) }),
  },
  {
    value: 'o2m',
    symbol: '1→∞',
    label: () => m['relations.o2m.label'](),
    example: (src: string, tgt: string) => m['relations.o2m.example']({ src: singular(src), tgt }),
  },
  {
    value: 'm2m',
    symbol: '∞↔∞',
    label: () => m['relations.m2m.label'](),
    example: (src: string, tgt: string) => m['relations.m2m.example']({ src, tgt }),
  },
];

function singular(name: string): string {
  return name.endsWith('ies')
    ? name.slice(0, -3) + 'y'
    : name.endsWith('s')
      ? name.slice(0, -1)
      : name;
}

// Auto-suggest the relation name + fields based on the chosen type+target.
// Saves the user from inventing names — they can still edit before submit.
function suggestRelDefaults() {
  if (!relForm.target_collection) return;
  const tgt = relForm.target_collection;
  if (!relForm.name) {
    relForm.name =
      relForm.type === 'm2o'
        ? `${collectionName}_${singular(tgt)}`
        : relForm.type === 'o2m'
          ? `${collectionName}_${tgt}`
          : `${collectionName}_${tgt}`;
  }
  if (!relForm.source_field) {
    relForm.source_field =
      relForm.type === 'm2o' ? `${singular(tgt)}_id` : relForm.type === 'o2m' ? tgt : tgt;
  }
  if (relForm.type === 'o2m' && !relForm.target_field) {
    relForm.target_field = `${singular(collectionName)}_id`;
  }
}

async function onRelTargetChange() {
  targetFields = [];
  if (!relForm.target_collection) return;
  const tgt = allCollections.find((c) => c.name === relForm.target_collection);
  if (tgt) {
    const f = typeof tgt.fields === 'string' ? JSON.parse(tgt.fields) : tgt.fields;
    targetFields = (f ?? []) as CollectionField[];
  }
  suggestRelDefaults();
}

function onRelTypeChange(newType: string) {
  relForm.type = newType;
  // Reset auto-generated fields so the suggestions match the new type.
  relForm.name = '';
  relForm.source_field = '';
  relForm.target_field = '';
  if (relForm.target_collection) suggestRelDefaults();
}

export function openRelForm() {
  relForm = {
    name: '',
    type: 'm2o',
    source_field: '',
    target_collection: '',
    target_field: '',
    on_delete: 'SET NULL',
  };
  targetFields = [];
  relFormError = '';
  showRelForm = true;
}

async function addRelation() {
  relFormError = '';
  if (!relForm.target_collection) {
    relFormError = m['relations.err.chooseTarget']();
    return;
  }
  if (!relForm.source_field.trim()) {
    relFormError =
      relForm.type === 'm2o' ? m['relations.err.chooseFkName']() : m['relations.err.chooseAlias']();
    return;
  }
  if (relForm.type === 'o2m' && !relForm.target_field.trim()) {
    relFormError = m['relations.err.chooseTargetFk']({ name: relForm.target_collection });
    return;
  }
  if (relForm.type === 'o2m' && relForm.source_field.trim() === relForm.target_field.trim()) {
    relFormError = m['relations.err.aliasFkSame']();
    return;
  }
  if (!relForm.name.trim()) {
    relForm.name = `${collectionName}_${relForm.source_field}`;
  }
  savingRel = true;
  try {
    const payload: Record<string, unknown> = {
      name: relForm.name,
      type: relForm.type,
      source_collection: collectionName,
      source_field: relForm.source_field,
      target_collection: relForm.target_collection,
    };
    // An m2m's is CASCADE, what its junction keys do; the engine refuses another.
    if (relForm.type !== 'm2m') payload.on_delete = relForm.on_delete;
    if (relForm.type === 'o2m') payload.target_field = relForm.target_field;
    await api.post('/api/relations', payload);
    await onSchemaChanged();
    showRelForm = false;
    toast.success(m['relations.created']());
  } catch (err) {
    relFormError = (err as Error).message || m['relations.err.createFailed']();
  } finally {
    savingRel = false;
  }
}

function deleteRelation(id: string, relName: string) {
  confirmState = {
    open: true,
    title: m['relations.deleteRelation'](),
    message: `Delete relation '${relName}'? For M2M relations, the junction table will also be dropped.`,
    confirmLabel: m['common.op.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/relations/${id}`);
        await onSchemaChanged();
        toast.success(`Relation deleted`);
      } catch (err) {
        toast.error((err as Error).message);
      }
    },
  };
}

function relBadgeColor(type: string): string {
  const m: Record<string, string> = {
    o2m: 'badge-primary',
    m2o: 'badge-secondary',
    m2m: 'badge-accent',
  };
  return m[type] ?? 'badge-ghost';
}

// ── Confirm modal (schema-local) ────────────────────────────────────────────
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });
</script>

<!-- Add Relation inline form -->
{#if showRelForm}
  <div class="card bg-base-100/60 border border-primary/20 mb-6">
    <div class="card-body gap-4 p-5">
      <div class="flex items-center justify-between">
        <div>
          <h3 class="font-semibold">{m['relations.newRelation']()}</h3>
          <p class="text-xs text-base-content/65 mt-0.5">
            {m['relations.howConnected']({ name: collectionName })}
          </p>
        </div>
        <button class="btn btn-ghost btn-xs btn-square" onclick={() => (showRelForm = false)} aria-label={m['common.close']()}>
          <X size={14} />
        </button>
      </div>

      <!-- Step 1: pick the target collection (drives the rest) -->
      <div class="form-control">
        <label class="label py-1" for="rel-target">
          <span class="label-text text-xs font-medium">{m['relations.step1']()}</span>
        </label>
        <select id="rel-target" bind:value={relForm.target_collection} onchange={onRelTargetChange} class="select select-sm">
          <option value="">{m['relations.chooseCollection']()}</option>
          {#each allCollections as col}
            <option value={col.name}>{collectionLabel(col, i18n.locale)}</option>
          {/each}
        </select>
      </div>

      <!-- Step 2: relationship shape, only after a target is picked -->
      {#if relForm.target_collection}
        <div>
          <p class="label-text text-xs font-medium mb-2">{m['relations.step2']()}</p>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {#each relTypesMeta as rt}
              <button
                class="p-3 rounded-xl border-2 text-left transition-[border-color,background-color]
                       {relForm.type === rt.value
                         ? 'border-primary bg-primary/5'
                         : 'border-base-300 bg-base-100 hover:border-base-400'}"
                onclick={() => onRelTypeChange(rt.value)}
              >
                <div class="font-mono text-xl font-bold text-primary/60 mb-1 leading-none">{rt.symbol}</div>
                <div class="font-semibold text-xs">{rt.label()}</div>
                <div class="text-[10px] text-base-content/65 mt-0.5 leading-tight">
                  {rt.example(collectionName, relForm.target_collection)}
                </div>
              </button>
            {/each}
          </div>
        </div>

        <!-- Step 3: column / alias names — auto-filled, editable -->
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {#if relForm.type === 'm2o'}
            <div class="form-control sm:col-span-2">
              <label class="label py-1" for="rel-source-field">
                <span class="label-text text-xs font-medium">
                  {m['relations.m2o.fkLabel']({ name: collectionName })}
                </span>
              </label>
              <input id="rel-source-field" type="text" bind:value={relForm.source_field}
                placeholder={m['fields.egForeignKey']({ name: singular(relForm.target_collection) })}
                class="input input-sm font-mono" autocomplete="off" />
              <p class="text-[10px] text-base-content/65 mt-1">
                {m['relations.m2o.fkHint']({ name: collectionName, target: singular(relForm.target_collection) })}
              </p>
            </div>
            <div class="form-control">
              <label class="label py-1" for="rel-on-delete">
                <span class="label-text text-xs font-medium">{m['relations.m2o.onDeleteLabel']({ target: singular(relForm.target_collection) })}</span>
              </label>
              <select id="rel-on-delete" bind:value={relForm.on_delete} class="select select-sm">
                <option value="SET NULL">{m['relations.onDelete.setNullKeep']()}</option>
                <option value="CASCADE">{m['relations.onDelete.cascadeThis']()}</option>
                <option value="RESTRICT">{m['relations.onDelete.restrict']()}</option>
                <option value="NO ACTION">{m['relations.onDelete.noAction']()}</option>
              </select>
            </div>
          {:else if relForm.type === 'o2m'}
            <div class="form-control">
              <label class="label py-1" for="rel-source-field-o2m">
                <span class="label-text text-xs font-medium">
                  {m['relations.aliasLabel']({ name: collectionName })}
                </span>
              </label>
              <input id="rel-source-field-o2m" type="text" bind:value={relForm.source_field}
                placeholder={relForm.target_collection || 'related'}
                class="input input-sm font-mono" autocomplete="off" />
              <p class="text-[10px] text-base-content/65 mt-1">
                {m['relations.o2m.aliasHint']()}
              </p>
            </div>
            <div class="form-control">
              <label class="label py-1" for="rel-target-field">
                <span class="label-text text-xs font-medium">
                  {m['relations.o2m.fkLabel']({ name: relForm.target_collection })}
                </span>
              </label>
              <input id="rel-target-field" type="text" bind:value={relForm.target_field}
                placeholder={m['fields.egForeignKey']({ name: singular(collectionName) })}
                class="input input-sm font-mono" autocomplete="off" />
              <p class="text-[10px] text-base-content/65 mt-1">
                {m['relations.o2m.fkHint']({ name: relForm.target_collection, source: singular(collectionName) })}
              </p>
            </div>
            <div class="form-control sm:col-span-2">
              <label class="label py-1" for="rel-on-delete-o2m">
                <span class="label-text text-xs font-medium">{m['relations.o2m.onDeleteLabel']({ source: singular(collectionName) })}</span>
              </label>
              <select id="rel-on-delete-o2m" bind:value={relForm.on_delete} class="select select-sm">
                <option value="SET NULL">{m['relations.onDelete.setNullRelated']()}</option>
                <option value="CASCADE">{m['relations.onDelete.cascadeRelated']()}</option>
                <option value="RESTRICT">{m['relations.onDelete.restrict']()}</option>
                <option value="NO ACTION">{m['relations.onDelete.noAction']()}</option>
              </select>
            </div>
          {:else}
            <!-- m2m -->
            <div class="form-control sm:col-span-2">
              <label class="label py-1" for="rel-source-field-m2m">
                <span class="label-text text-xs font-medium">
                  {m['relations.aliasLabel']({ name: collectionName })}
                </span>
              </label>
              <input id="rel-source-field-m2m" type="text" bind:value={relForm.source_field}
                placeholder={relForm.target_collection}
                class="input input-sm font-mono" autocomplete="off" />
              <p class="text-[10px] text-base-content/65 mt-1">
                {m['relations.m2m.junctionHint']({ name: `zvd_jnc_${collectionName}_${relForm.target_collection}` })}
              </p>
            </div>
          {/if}

          <div class="form-control sm:col-span-2">
            <label class="label py-1" for="rel-name">
              <span class="label-text text-xs font-medium opacity-75">{m['relations.internalName']()}</span>
            </label>
            <input id="rel-name" type="text" bind:value={relForm.name}
              placeholder="auto-generated" class="input input-sm" autocomplete="off" />
          </div>
        </div>
      {/if}

      {#if relFormError}
        <p class="text-error text-xs">{relFormError}</p>
      {/if}

      <div class="flex gap-2">
        <button class="btn btn-primary btn-sm" onclick={addRelation}
          disabled={savingRel || !relForm.target_collection}>
          {#if savingRel}<span class="loading loading-spinner loading-xs"></span>{/if}
          {m['relations.create']()}
        </button>
        <button class="btn btn-ghost btn-sm"
          onclick={() => { showRelForm = false; relFormError = ''; }}>
          {m['common.cancel']()}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if loading}
  <LoadingSkeleton type="list" rows={5} />
{:else}
  <div class="space-y-8">

    <!-- Section: Custom Fields -->
    <section>
      <h2 class="text-xs font-semibold text-base-content/65 uppercase tracking-widest mb-2.5">
        {m['schema.fieldsCount']({ count: customFields.length })}
      </h2>
      {#if customFields.length === 0}
        <div class="flex flex-col items-center justify-center py-10 rounded-xl border-2 border-dashed border-base-300 text-base-content/65 gap-2">
          <Columns size={28} strokeWidth={1.4} />
          <p class="text-sm">{m['fields.none']()}</p>
          <button class="btn btn-primary btn-sm btn-outline gap-1 mt-1"
            onclick={() => (addFieldOpen = true)}>
            <Plus size={13} /> {m['fields.addFirst']()}
          </button>
        </div>
      {:else}
        <div class="space-y-1.5">
          {#each customFields as field (field.name)}
            {const permit = $derived(permitOf(field))}
            <div class="flex items-center gap-3 px-4 py-2.5 rounded-lg bg-base-100
                        border border-base-200 hover:border-base-300 group transition-colors">
              <code class="font-mono text-sm font-semibold min-w-0 truncate flex-1">
                {field.name}
              </code>
              {#if field.label && field.label !== field.name}
                <span class="text-base-content/65 text-xs hidden lg:block">{field.label}</span>
              {/if}
              {#if field.type === 'm2a'}
                <span class="text-xs text-base-content/65 truncate max-w-xs">
                  {linkedTo(field).join(', ') || m['fields.linkTargets.any']()}
                </span>
              {/if}
              {#if formula(field)}
                <code class="font-mono text-xs text-base-content/65 truncate max-w-xs" title={formula(field)}>
                  = {formula(field)}
                </code>
              {/if}
              <div class="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                <span class="badge badge-xs badge-outline font-mono {fieldBadgeColor(field.type)}">
                  {field.type}
                </span>
                {#if m2oTargetMap[field.name]}
                  <span class="badge badge-xs badge-secondary gap-0.5 font-mono">
                    <ArrowRight size={9} />
                    {m2oTargetMap[field.name]}
                  </span>
                {/if}
                {#if field.required}<span class="badge badge-xs badge-warning">{m['common.required']()}</span>{/if}
                {#if field.unique}<span class="badge badge-xs badge-info">{m['fields.unique']()}</span>{/if}
                {#if field.indexed}<span class="badge badge-xs badge-ghost">{m['fields.indexed']()}</span>{/if}
                {#if permit && permitOn(field.name, permit)}
                  <span class="badge badge-xs badge-warning">{m[`${PERMIT_TEXT[permit]}.badge`]()}</span>
                {/if}
              </div>
              <!-- On an extension's collection too: the permit is the administrator's, not its schema. -->
              {#if permits && permit}
                <button
                  onclick={() => togglePermit(field.name, permit)}
                  class="btn btn-ghost btn-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                  title={m[PERMIT_TEXT[permit]]()}
                  aria-label={`${m[PERMIT_TEXT[permit]]()}: ${field.name}`}
                  aria-pressed={!!permitOn(field.name, permit)}
                >
                  {#if permit === 'open_file'}<FileSymlink size={13} />{:else}<EyeOff size={13} />{/if}
                </button>
              {/if}
              {#if field.type === 'm2a' && !ownerExtension}
                <button
                  onclick={() => {
                    targetsOf = field;
                    targetsOpen = true;
                  }}
                  class="btn btn-ghost btn-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                  title={m['fields.linkTargets']()}
                  aria-label={m['fields.linkTargets']()}
                >
                  <Link2 size={13} />
                </button>
              {/if}
              {#if formula(field) && !ownerExtension}
                <button
                  onclick={() => {
                    formulaOf = field;
                    formulaOpen = true;
                  }}
                  class="btn btn-ghost btn-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                  title={m['fields.formula.edit']()}
                  aria-label={m['fields.formula.edit']()}
                >
                  <Calculator size={13} />
                </button>
              {/if}
              {#if !ownerExtension}
                <button
                  onclick={() => {
                    editing = field;
                    editingOpen = true;
                  }}
                  class="btn btn-ghost btn-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                  title={m['col.translations']()}
                  aria-label={m['col.translations']()}
                >
                  <Languages size={13} />
                </button>
              {/if}
              <button
                onclick={() => deleteField(field.name)}
                class="btn btn-ghost btn-xs text-error opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                title={m['fields.deleteField']()}
              >
                <Trash2 size={13} />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <!-- Section: Relations (O2M / M2M — virtual, no FK column in this table) -->
    <section>
      <h2 class="text-xs font-semibold text-base-content/65 uppercase tracking-widest mb-2.5">
        {m['schema.relationsCount']({ count: virtualRelations.length })}
      </h2>
      {#if virtualRelations.length === 0}
        <div class="flex flex-col items-center justify-center py-10 rounded-xl border-2 border-dashed border-base-300 text-base-content/65 gap-2">
          <GitFork size={28} strokeWidth={1.4} />
          <p class="text-sm">{m['relations.none']()}</p>
          <button class="btn btn-outline btn-sm gap-1 mt-1" onclick={openRelForm}>
            <Plus size={13} /> {m['relations.add']()}
          </button>
        </div>
      {:else}
        <div class="space-y-1.5">
          {#each virtualRelations as rel (rel.id)}
            <div class="flex items-center gap-3 px-4 py-2.5 rounded-lg bg-base-100
                        border border-base-200 hover:border-base-300 group transition-colors">
              <span class="badge badge-sm {relBadgeColor(rel.type)} font-mono shrink-0">
                {rel.type.toUpperCase()}
              </span>
              <div class="flex-1 min-w-0">
                <span class="font-semibold text-sm">{rel.name}</span>
                <div class="flex items-center gap-1 text-xs text-base-content/65 font-mono mt-0.5 flex-wrap">
                  <span>{rel.source_collection}</span>
                  {#if rel.source_field}
                    <span class="text-base-content/55">.{rel.source_field}</span>
                  {/if}
                  <ArrowRight size={10} class="shrink-0" />
                  <span>{rel.target_collection}</span>
                  {#if rel.target_field}
                    <span class="text-base-content/55">.{rel.target_field}</span>
                  {/if}
                  {#if rel.junction_table}
                    <span class="text-base-content/55 ml-1">via {rel.junction_table}</span>
                  {/if}
                </div>
              </div>
              {#if rel.on_delete}
                <span class="badge badge-ghost badge-xs hidden sm:flex shrink-0">{rel.on_delete}</span>
              {/if}
              <button
                onclick={() => deleteRelation(rel.id, rel.name)}
                class="btn btn-ghost btn-xs text-error opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
              >
                <Trash2 size={13} />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <!-- Section: System Fields -->
    <section class="pt-2 border-t border-base-200">
      <h2 class="text-xs font-semibold text-base-content/55 uppercase tracking-widest mb-2.5">
        {m['schema.systemFields']()}
      </h2>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
        {#each [
          { name: 'id',         type: 'uuid'      },
          { name: 'created_at', type: 'timestamp' },
          { name: 'updated_at', type: 'timestamp' },
          { name: 'created_by', type: 'uuid'      },
          { name: 'updated_by', type: 'uuid'      },
        ] as sf}
          <div class="flex items-center gap-2 px-3 py-2 rounded-lg opacity-35 bg-base-200">
            <code class="font-mono text-xs flex-1">{sf.name}</code>
            <span class="badge badge-ghost badge-xs font-mono">{sf.type}</span>
          </div>
        {/each}
      </div>
    </section>

  </div>
{/if}

{#if editing}
  <TranslationsEditor
    bind:open={editingOpen}
    translations={editing.translations}
    field={{ name: editing.name, choices: choicesOf(editing) }}
    onsave={saveFieldTranslations}
  />
{/if}

{#if targetsOf}
  <LinkTargetsEditor
    bind:open={targetsOpen}
    field={targetsOf.name}
    current={linkedTo(targetsOf)}
    {allCollections}
    onsave={saveTargets}
  />
{/if}

{#if formulaOf}
  <FormulaEditor
    bind:open={formulaOpen}
    field={formulaOf.name}
    current={formula(formulaOf)}
    onsave={saveFormula}
  />
{/if}

<!-- AddFieldDrawer -->
<AddFieldDrawer
  bind:open={addFieldOpen}
  {fieldTypes}
  {allCollections}
  {collectionName}
  {ownerExtension}
  onsave={handleAddField}
/>

<!-- ConfirmModal (schema-local: field/relation deletes) -->
<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
