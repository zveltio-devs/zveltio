<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
import TranslationsEditor from '#lib/components/collections/TranslationsEditor.svelte';
import ReachSettings from '#lib/components/collections/ReachSettings.svelte';
import { collectionLabel } from '#lib/components/collections/field-helpers.js';
import { page } from '$app/state';
import { goto } from '$app/navigation';
import { collectionsApi, api, invalidateCollectionsCache, unlessForbidden } from '#lib/api.js';
import { Plus, Code, Database, Layers, Settings, GitFork, Columns } from '@lucide/svelte';
import { resolve } from '$app/paths';
import SnippetGenerator from '#lib/components/admin/SnippetGenerator.svelte';
import Breadcrumb from '#lib/components/common/Breadcrumb.svelte';
import EmptyState from '#lib/components/common/EmptyState.svelte';
import LoadingSkeleton from '#lib/components/common/LoadingSkeleton.svelte';
import Slot from '#lib/components/common/Slot.svelte';
import RecordDrawer from '#lib/components/collections/RecordDrawer.svelte';
import CollectionDataTable from '#lib/components/collections/CollectionDataTable.svelte';
import type {
  CollectionField,
  CollectionSummary,
  CollectionRecord,
  Relation,
  FieldType,
  Reach,
  ReachKey,
} from '#lib/components/collections/types.js';
import CollectionSchemaPanel from '#lib/components/collections/CollectionSchemaPanel.svelte';
import { auth } from '#lib/auth.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { defaultFields } from '@zveltio/sdk/view';

const collectionName = $derived(page.params.name ?? '');

// ── Core data ──────────────────────────────────────────────────────────────
let collection = $state<CollectionSummary | null>(null);
let relations = $state<Relation[]>([]);
// The schema is not this person's to change: they work with the records alone.
let readOnly = $state(false);
let loading = $state(true);
let missing = $state(false);
// Data-table state (records, pagination, search/sort/selection, realtime) now
// lives in CollectionDataTable; the page holds a ref to call reload() after a
// RecordDrawer save.
let dataTable = $state<{ reload: () => void } | undefined>();
let fieldTypes = $state<FieldType[]>([]);
let allCollections = $state<CollectionSummary[]>([]);

// Its records and fields are an external source's: no table, relation or reach.
const virtual = $derived(collection?.source_type === 'virtual');

// ── Tabs ──────────────────────────────────────────────────────────────────
type Tab = 'data' | 'schema' | 'api' | 'settings';
const TABS: Tab[] = ['data', 'schema', 'api', 'settings'];
const activeTab = $derived<Tab>(
  !readOnly && TABS.includes(page.url.searchParams.get('tab') as Tab)
    ? (page.url.searchParams.get('tab') as Tab)
    : 'data',
);
function setTab(t: Tab) {
  goto(
    t === 'data'
      ? resolve(`collections/${collectionName}`)
      : resolve(`collections/${collectionName}?tab=${t}`),
    { reset: false },
  );
}

// ── Derived fields ────────────────────────────────────────────────────────
const customFields = $derived.by<CollectionField[]>(() => {
  if (!collection) return [];
  const f = collection.fields;
  return (typeof f === 'string' ? JSON.parse(f) : (f ?? [])) as CollectionField[];
});

// The collection's fields, with the m2o relation FK fields merged in.
const knownFields = $derived.by<CollectionField[]>(() => {
  const fields: CollectionField[] = customFields.filter((f) => !f.is_system).map((f) => ({ ...f }));
  const seen = new Set(fields.map((f) => f.name));
  for (const rel of relations) {
    // An m2m field is a value of the row (ADR 0079): its picker lists the target.
    if (rel.type === 'm2m' && rel.source_field) {
      const idx = fields.findIndex((f) => f.name === rel.source_field && f.type === 'm2m');
      if (idx >= 0 && !fields[idx].options?.related_collection) {
        fields[idx] = {
          ...fields[idx],
          options: { ...(fields[idx].options ?? {}), related_collection: rel.target_collection },
        };
      }
      continue;
    }
    if ((rel.type === 'm2o' || rel.type === 'reference') && rel.source_field) {
      if (!seen.has(rel.source_field)) {
        fields.push({
          name: rel.source_field,
          label: rel.name.replace(/_/g, ' '),
          type: 'm2o',
          options: { related_collection: rel.target_collection },
        });
        seen.add(rel.source_field);
      } else {
        // Enhance existing field with relation dropdown capability
        const idx = fields.findIndex((f) => f.name === rel.source_field);
        if (idx >= 0 && !fields[idx].options?.related_collection) {
          fields[idx] = {
            ...fields[idx],
            type: 'm2o',
            options: { ...(fields[idx].options ?? {}), related_collection: rel.target_collection },
          };
        }
      }
    }
  }
  return fields;
});

// The insert form offers all but the computed ones: the engine works those out.
// Nor one this person may not write: a create that names it is refused whole.
const insertableFields = $derived(
  knownFields.filter((f) => f.type !== 'computed' && f.readonly !== true),
);

// What a row of the table's filter can name: the same fields, with the relation
// targets their pickers need, but only those the collection itself declares —
// the engine refuses a filter on any other.
const filterFields = $derived(
  knownFields.filter((f) => customFields.some((c) => c.name === f.name)),
);

// The collection's generated default list (`@zveltio/sdk/view`, ADR 0042):
// the columns a `view/2` list shows when it names none, so this screen and an
// extension's generated view agree. No system field, at most 8.
const tableColumns = $derived(defaultFields(customFields, 'list'));

// ── Load ──────────────────────────────────────────────────────────────────
//
// One page instance serves every collection: the route parameter changes and
// the component does not remount, so two loads can be in flight at once. There
// is no cancellation to be had — four requests are already running in parallel
// — so the newest load wins by sequence number and an older response that
// arrives after it is discarded. Without this, walking quickly through the
// collections list could paint one collection's schema under another's name.
let loadSeq = 0;

$effect(() => {
  const name = collectionName;
  if (name) loadAll(name);
});

// Kept for who changes the schema: a field names its target on its own.
const relationsOf = (name: string) =>
  unlessForbidden(api.get<{ relations: Relation[] }>(`/api/relations?collection=${name}`), () => ({
    relations: [],
  }));

async function loadAll(name: string) {
  const seq = ++loadSeq;
  loading = true;
  missing = false;
  try {
    const [colRes, relsRes, typesRes, colsRes] = await Promise.all([
      collectionsApi.get(name),
      relationsOf(name),
      unlessForbidden(collectionsApi.fieldTypes(), () => ({ field_types: [] })),
      collectionsApi.list(),
    ]);
    if (seq !== loadSeq) return; // a newer collection is already loading
    collection = colRes.collection as CollectionSummary;
    readOnly = colRes.readOnly === true;
    relations = relsRes.relations ?? [];
    fieldTypes = (typesRes.field_types ?? []) as FieldType[];
    allCollections = ((colsRes.collections ?? []) as CollectionSummary[]).filter(
      (c) => c.name !== name,
    );
  } catch (e) {
    if (seq !== loadSeq) return;
    if ((e as { status?: number }).status === 404) missing = true;
    else toast.error((e as Error).message || m['col.loadFailed']());
  } finally {
    // Only the newest load owns the spinner; a stale one clearing it would
    // report the page as settled while the current request is still out.
    if (seq === loadSeq) loading = false;
  }
}

// Display helpers (humanize, fieldLabel, fmtCell, fieldBadgeColor)
// live in $lib/components/collections/field-helpers.ts and are
// imported at the top — shared with RecordDrawer + future collection components.

async function reloadSchema() {
  try {
    const [colRes, relsRes] = await Promise.all([
      collectionsApi.get(collectionName),
      relationsOf(collectionName),
    ]);
    collection = colRes.collection as CollectionSummary;
    relations = relsRes.relations ?? [];
  } catch (e) {
    toast.error((e as Error).message || m['col.reloadFailed']());
  }
}

// ADR 0073: the collection's labels per locale (PATCH replaces the whole map).
let translationsOpen = $state(false);
async function saveTranslations(translations: Record<string, Record<string, unknown>>) {
  await api.patch(`/api/collections/${collectionName}`, { translations });
  invalidateCollectionsCache();
  await reloadSchema();
}

// ADR 0074: the instance's schema sets a reach; an extension's or a system
// collection cannot carry one, so the card is not shown for them.
const reachEditable = $derived(
  !!collection && !collection.owner_extension && !collection.is_system && !virtual,
);
const unownedFileFields = $derived(
  customFields.filter((f) => f.type === 'file' && f.ownsFile !== true).map((f) => f.name),
);
async function saveReach(reach: { readReach: Reach; writeReach: Reach }) {
  await api.patch(`/api/collections/${collectionName}`, reach);
  invalidateCollectionsCache();
  await reloadSchema();
  toast.success(m['col.reach.saved']());
}

// ── Record drawer (create/edit) ────────────────────────────────────────────
// Extracted to $lib/components/collections/RecordDrawer.svelte. Held via
// bind:this so the header button + table rows can call openCreate()/openEdit().
let recordDrawer = $state<
  { openCreate: () => void; openEdit: (record: CollectionRecord) => void } | undefined
>();

// ── Schema tab (fields + relations) ─────────────────────────────────────────
// Extracted to $lib/components/collections/CollectionSchemaPanel.svelte. Held via
// bind:this so the header "Add Field" / "Add Relation" buttons can open its
// drawers; schema mutations call back through onSchemaChanged → reloadSchema.
let schemaPanel = $state<{ openAddField: () => void; openRelForm: () => void } | undefined>();

// Lookup: field name → target collection name for M2O FK fields
const m2oTargetMap = $derived.by(() => {
  const map: Record<string, string> = {};
  for (const rel of relations) {
    if (rel.type === 'm2o' && rel.source_field) map[rel.source_field] = rel.target_collection;
  }
  for (const f of customFields) {
    if ((f.type === 'm2o' || f.type === 'reference') && f.options?.related_collection) {
      map[f.name] = f.options.related_collection;
    }
  }
  return map;
});
</script>

<!-- ── Page shell ───────────────────────────────────────────────────────── -->
<div class="space-y-0 pb-16">

  <Breadcrumb crumbs={[
    { label: m['nav.collections'](), href: resolve(`collections`) },
    { label: (collection ? collectionLabel(collection, i18n.locale) : collectionName) },
  ]} />

  {#if missing}
    <EmptyState
      icon={Database}
      title={m['col.notFound']({ name: collectionName })}
      description=""
      actionLabel={m['nav.collections']()}
      actionHref={resolve(`collections`)}
    />
  {:else}
  <!-- Header -->
  <div class="flex items-start justify-between mt-4 mb-5">
    <div>
      <h1 class="text-2xl font-bold tracking-tight">
        {(collection ? collectionLabel(collection, i18n.locale) : collectionName)}
      </h1>
      <p class="text-sm text-base-content/65 font-mono mt-0.5">{virtual ? collectionName : `zvd_${collectionName}`}</p>
      <!-- S3-03: collection-detail.header — extensions inject badges,
           status pills, sync indicators below the title.
           ctx carries the collection name so contributions can be
           per-collection (e.g. "show only for zvd_orders"). -->
      <Slot name="collection-detail.header" ctx={{ user: auth.user, collection: collectionName }} />
    </div>
    <!-- Extension actions slot — extensions inject contextual actions next
         to the header (e.g. "Generate schema with AI", "Sync to Stripe").
         Rendered before the built-in primary action. -->
    <Slot name="collection-detail.actions" ctx={{ user: auth.user, collection: collectionName, activeTab }} />
    <!-- Context-sensitive header actions -->
    {#if activeTab === 'data'}
      <button onclick={() => recordDrawer?.openCreate()} class="btn btn-primary btn-sm gap-1.5">
        <Plus size={14} /> {m['records.new']()}
      </button>
    {:else if activeTab === 'schema' && !virtual}
      <div class="flex gap-2">
        <button onclick={() => schemaPanel?.openAddField()} class="btn btn-primary btn-sm gap-1.5">
          <Columns size={14} /> {m['fields.addField']()}
        </button>
        <button onclick={() => schemaPanel?.openRelForm()} class="btn btn-outline btn-sm gap-1.5">
          <GitFork size={14} /> {m['relations.add']()}
        </button>
      </div>
    {/if}
  </div>

  <!-- Tabs -->
  {#if !readOnly}
  <div class="border-b border-base-200 mb-6">
    <div class="flex gap-0">
      {#each [
        { id: 'data' as Tab,     label: m['collections.tab.data'](),     Icon: Database  },
        { id: 'schema' as Tab,   label: m['collections.tab.schema'](),   Icon: Layers    },
        { id: 'api' as Tab,      label: 'API',                           Icon: Code      },
        { id: 'settings' as Tab, label: m['collections.tab.settings'](), Icon: Settings  },
      ] as tab}
        <button
          onclick={() => setTab(tab.id)}
          class="px-4 py-2.5 text-sm font-medium border-b-2 transition-colors gap-1.5 flex items-center
                 {activeTab === tab.id
                   ? 'border-primary text-primary'
                   : 'border-transparent text-base-content/65 hover:text-base-content'}"
        >
          <tab.Icon size={13} />{tab.label}
        </button>
      {/each}
    </div>
  </div>
  {/if}

  <!-- ── DATA TAB ─────────────────────────────────────────────────────────── -->
  {#if activeTab === 'data' && collection?.name !== collectionName}

    <!-- The table's first read names the relations to expand, so it waits for the
         schema: read before it, every relation shows a raw id until a reload. -->
    {#if loading}<LoadingSkeleton type="table" rows={6} cols={5} />{/if}

  {:else if activeTab === 'data'}

    <CollectionDataTable
      bind:this={dataTable}
      external={virtual}
      {collectionName}
      {customFields}
      {tableColumns}
      {m2oTargetMap}
      {filterFields}
      {fieldTypes}
      onCreate={() => recordDrawer?.openCreate()}
      onEdit={(r) => recordDrawer?.openEdit(r)}
    />

  <!-- ── SCHEMA TAB ──────────────────────────────────────────────────────── -->
  {:else if activeTab === 'schema' && virtual}
    <div class="card bg-base-100 border border-base-200 max-w-lg">
      <div class="card-body gap-3 p-5">
        <p class="text-sm">{m['virtualCollections.sourceOnly']()}</p>
        <a class="btn btn-outline btn-sm self-start" href={resolve(`virtual-collections?edit=${encodeURIComponent(collectionName)}`)}>
          {m['virtualCollections.edit']()}
        </a>
      </div>
    </div>

  {:else if activeTab === 'schema'}

    <CollectionSchemaPanel
      bind:this={schemaPanel}
      {collectionName}
      {customFields}
      {relations}
      {fieldTypes}
      {allCollections}
      {m2oTargetMap}
      {loading}
      ownerExtension={collection?.owner_extension}
      onSchemaChanged={reloadSchema}
    />

  <!-- ── API TAB ─────────────────────────────────────────────────────────── -->
  {:else if activeTab === 'api'}
    <SnippetGenerator collectionName={collectionName} fields={customFields} />

  <!-- ── SETTINGS TAB ────────────────────────────────────────────────────── -->
  {:else if activeTab === 'settings'}
    <div class="space-y-5 max-w-lg">

      <!-- Collection info -->
      {#if collection}
        <div class="card bg-base-100 border border-base-200">
          <div class="card-body gap-3 p-5">
            <h2 class="font-semibold text-sm">{m['col.info']()}</h2>
            <div class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm items-center">
              {#if !virtual}
                <span class="text-base-content/65">{m['col.table']()}</span>
                <code class="font-mono text-xs">zvd_{collectionName}</code>
              {/if}
              {#if collection.description}
                <span class="text-base-content/65">{m['common.col.description']()}</span>
                <span>{collection.description}</span>
              {/if}
              <span class="text-base-content/65">{m['common.fields']()}</span>
              <!-- 6: DDLManager.createTable adds id, created_at, updated_at,
                   created_by, updated_by and tenant_id to every table; `status`
                   is the collection's own field since migration 085.
                   (search_vector / search_text are added on top when the
                   collection has a text field, and are never user-visible.) -->
              <span>{m['col.fieldCounts']({ custom: customFields.length, system: virtual ? 1 : 6 })}</span>
              <span class="text-base-content/65">{m['col.relations']()}</span>
              <span>{relations.length}</span>
            </div>
            {#if !collection.owner_extension}
              <button class="btn btn-outline btn-sm self-start" onclick={() => (translationsOpen = true)}>
                {m['col.translations']()}
              </button>
            {/if}
          </div>
        </div>
      {/if}

      {#if collection && reachEditable}
        <ReachSettings
          readReach={collection.read_reach}
          writeReach={collection.write_reach}
          {unownedFileFields}
          loadKeys={async () =>
            (await api.get<{ keys: ReachKey[] }>(`/api/collections/${collectionName}/reach-keys`)).keys}
          onsave={saveReach}
        />
      {/if}

    </div>
  {/if}
  {/if}

</div>

<TranslationsEditor
  bind:open={translationsOpen}
  translations={collection?.translations}
  onsave={saveTranslations}
/>

<!-- Record create/edit drawer (extracted). Triggered via bind:this from the
     header "New Record" button, the empty state, and the table row actions. -->
<RecordDrawer
  bind:this={recordDrawer}
  {collectionName}
  {insertableFields}
  onSaved={() => dataTable?.reload()}
  onGoToSchema={() => setTab('schema')}
/>

