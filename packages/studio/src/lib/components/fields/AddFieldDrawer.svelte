<script lang="ts">
import LinkTargetsInput from './LinkTargetsInput.svelte';
import { m } from '#lib/i18n.svelte.js';
import { DEFAULT_DIMENSIONS, dimensionsOk, MAX_DIMENSIONS } from './dimensions.js';
import FormulaInput from './FormulaInput.svelte';
import { OPERATOR_FIELD_PREFIX } from '@zveltio/sdk/extension';
import { modalFocus } from '#lib/utils/modal-focus.js';
import { fromAction } from 'svelte/attachments';
import {
  X,
  Plus,
  Type,
  Pilcrow,
  FileText,
  Mail,
  Lock,
  Hash,
  Link2,
  Phone,
  Calendar,
  Clock,
  Image,
  File,
  GitBranch,
  Network,
  Share2,
  MapPin,
  Braces,
  ToggleLeft,
  List,
  ScanLine,
  Binary,
  Database,
  Layers,
  SquareCheck,
  Barcode,
  Globe,
  StickyNote,
  Calculator,
} from '@lucide/svelte';

let {
  open = $bindable(false),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  fieldTypes = [] as any[],
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  allCollections = [] as any[],
  collectionName = '',
  ownerExtension = null,
  onsave,
}: {
  open: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  fieldTypes: any[];
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  allCollections: any[];
  collectionName: string;
  /** The extension that owns the collection: a field added to it carries the operator prefix. */
  ownerExtension?: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  onsave: (field: any) => Promise<void>;
} = $props();

// Category definitions with icons and colors
const categories = [
  { id: 'text', label: () => m['fields.cat.text'](), Icon: Type, color: 'text-blue-500' },
  { id: 'number', label: () => m['fields.cat.number'](), Icon: Hash, color: 'text-green-500' },
  { id: 'date', label: () => m['fields.cat.date'](), Icon: Calendar, color: 'text-orange-500' },
  { id: 'media', label: () => m['fields.cat.media'](), Icon: Image, color: 'text-purple-500' },
  {
    id: 'relation',
    label: () => m['fields.cat.relation'](),
    Icon: GitBranch,
    color: 'text-pink-500',
  },
  { id: 'location', label: () => m['fields.cat.location'](), Icon: MapPin, color: 'text-teal-500' },
  { id: 'special', label: () => m['fields.cat.special'](), Icon: Layers, color: 'text-yellow-500' },
  {
    id: 'advanced',
    label: () => m['fields.cat.advanced'](),
    Icon: Database,
    color: 'text-gray-500',
  },
];

// Per-type icons for the grid cards
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
const TYPE_ICONS: Record<string, any> = {
  text: Type,
  longtext: Pilcrow,
  richtext: FileText,
  email: Mail,
  password: Lock,
  slug: Barcode,
  url: Globe,
  phone: Phone,
  int: Hash,
  float: Binary,
  decimal: Binary,
  number: Hash,
  boolean: ToggleLeft,
  checkbox: SquareCheck,
  date: Calendar,
  time: Clock,
  datetime: Calendar,
  timestamp: Clock,
  image: Image,
  file: File,
  m2o: GitBranch,
  o2m: Network,
  m2m: Share2,
  m2a: Share2,
  reference: Link2,
  location: MapPin,
  json: Braces,
  jsonb: Braces,
  enum: List,
  uuid: ScanLine,
  text_array: Layers,
  note: StickyNote,
  computed: Calculator,
};

const RELATION_NEEDS_TARGET = new Set(['m2o', 'reference', 'o2m', 'm2m']);

let selectedCategory = $state('text');
let saving = $state(false);
let error = $state('');

let form = $state({
  name: '',
  type: 'text',
  label: '',
  description: '',
  required: false,
  unique: false,
  indexed: false,
  related_collection: '',
  enum_values_raw: '',
  dimensions: null as number | null,
  expression: '',
  result: 'number',
  related_collections: [] as string[],
});

// Shown, never added silently: the engine refuses a name without it (ADR 0012 am. 2).
const prefix = $derived(ownerExtension ? OPERATOR_FIELD_PREFIX : '');
const fullName = $derived(prefix + form.name);

const visibleTypes = $derived(fieldTypes.filter((t) => t.category === selectedCategory));

const selectedTypeDef = $derived(fieldTypes.find((t) => t.type === form.type));

function selectType(type: string) {
  form.type = type;
  // auto-switch category to match the selected type
  const def = fieldTypes.find((t) => t.type === type);
  if (def?.category) selectedCategory = def.category;
}

function close() {
  open = false;
  error = '';
}

function reset() {
  form = {
    name: '',
    type: 'text',
    label: '',
    description: '',
    required: false,
    unique: false,
    indexed: false,
    related_collection: '',
    enum_values_raw: '',
    dimensions: null,
    expression: '',
    result: 'number',
    related_collections: [],
  };
  selectedCategory = 'text';
  error = '';
}

$effect(() => {
  if (!open) reset();
});

// Auto-select first type of a category when switching
$effect(() => {
  const typesInCat = fieldTypes.filter((t) => t.category === selectedCategory);
  if (typesInCat.length > 0 && !typesInCat.some((t) => t.type === form.type)) {
    form.type = typesInCat[0].type;
  }
});

function parseEnumValues(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function submit() {
  error = '';
  if (!form.name.trim()) {
    error = m['fields.err.nameRequired']();
    return;
  }
  if (!/^[a-z][a-z0-9_]*$/.test(fullName)) {
    error = m['fields.err.nameFormat']();
    return;
  }
  if (RELATION_NEEDS_TARGET.has(form.type) && !form.related_collection) {
    error = m['fields.err.selectTarget']();
    return;
  }
  let enumValues: string[] = [];
  if (form.type === 'enum') {
    enumValues = parseEnumValues(form.enum_values_raw);
    if (enumValues.length === 0) {
      error = m['fields.err.enumNeedsValue']();
      return;
    }
  }

  if (form.type === 'vector' && !dimensionsOk(form.dimensions)) {
    error = m['fields.err.dimensions']({ max: MAX_DIMENSIONS });
    return;
  }

  if (form.type === 'computed' && !form.expression.trim()) {
    error = m['fields.err.formula']();
    return;
  }

  saving = true;
  try {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const body: Record<string, any> = {
      name: fullName,
      type: form.type,
      label: form.label || fullName,
      description: form.description || undefined,
      // The engine works a computed field out; it cannot be asked of whoever writes.
      required: form.required && form.type !== 'computed',
      unique: form.unique && form.type !== 'm2a',
      indexed: form.indexed,
    };
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const options: Record<string, any> = {};
    // A target or a size typed for a type since left behind is not this field's.
    if (RELATION_NEEDS_TARGET.has(form.type)) options.related_collection = form.related_collection;
    if (enumValues.length > 0) options.values = enumValues;
    if (form.type === 'vector' && form.dimensions) options.dimensions = form.dimensions;
    if (form.type === 'm2a' && form.related_collections.length > 0) {
      options.related_collections = form.related_collections;
    }
    if (form.type === 'computed') {
      options.expression = form.expression.trim();
      options.result = form.result;
    }
    if (Object.keys(options).length > 0) body.options = options;

    await onsave(body);
    close();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    error = e.message || m['fields.err.addFailed']();
  } finally {
    saving = false;
  }
}
</script>

<!-- Full-screen overlay -->
<div
  class="fixed inset-0 z-50 flex flex-col {open ? '' : 'pointer-events-none'}"
  aria-modal="true"
  role="dialog"
  aria-labelledby="add-field-drawer-title"
  aria-hidden={!open}
  tabindex="-1"
  {...{ inert: !open || undefined }}
  {@attach fromAction(modalFocus, () => ({ open, onEscape: close }))}
>
  <!-- Backdrop -->
  <div
    class="absolute inset-0 bg-black/50 backdrop-blur-sm transition-opacity duration-200 {open ? 'opacity-100' : 'opacity-0'}"
    onclick={close}
    role="presentation"
  ></div>

  <!-- Full-screen panel -->
  <div
    class="absolute inset-4 md:inset-6 lg:inset-8 flex flex-col bg-base-100 rounded-2xl shadow-2xl overflow-hidden
           transition-[opacity,transform] duration-200 {open ? 'opacity-100 scale-100' : 'opacity-0 scale-95'}"
  >
    <!-- ── Header ─────────────────────────────────────────────── -->
    <div class="flex items-center justify-between px-6 py-4 border-b border-base-200 shrink-0">
      <div class="flex items-center gap-3">
        <div class="bg-primary/10 p-2 rounded-lg shrink-0">
          <Plus size={20} class="text-primary" />
        </div>
        <div>
          <h2 id="add-field-drawer-title" class="font-bold text-lg leading-tight">{m['fields.addField']()}</h2>
          <p class="text-xs text-base-content/65 mt-0.5">
            {m['fields.toCollection']({ name: collectionName })}
          </p>
        </div>
      </div>
      <button class="btn btn-ghost btn-sm btn-square" onclick={close} aria-label={m['common.close']()}>
        <X size={18} />
      </button>
    </div>

    <!-- ── Body ──────────────────────────────────────────────── -->
    <div class="flex-1 flex overflow-hidden">

      <!-- Left sidebar: categories -->
      <aside class="w-52 shrink-0 border-r border-base-200 bg-base-200/30 flex flex-col py-3 px-2 gap-0.5 overflow-y-auto">
        <p class="px-3 pb-2 text-[10px] font-semibold uppercase tracking-widest text-base-content/65">{m['common.col.category']()}</p>
        {#each categories as cat}
          {const count = $derived(fieldTypes.filter((t) => t.category === cat.id).length)}
          {#if count > 0}
            <button
              type="button"
              class="flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm transition-[background-color,color] text-left
                {selectedCategory === cat.id
                  ? 'bg-primary text-primary-content font-semibold shadow-sm'
                  : 'text-base-content/65 hover:bg-base-200 hover:text-base-content'}"
              onclick={() => (selectedCategory = cat.id)}
            >
              <cat.Icon
                size={18}
                class={(selectedCategory === cat.id ? 'text-primary-content' : cat.color) + ' shrink-0'}
              />
              <span class="flex-1 truncate">{cat.label()}</span>
              <span class="badge badge-xs shrink-0
                {selectedCategory === cat.id
                  ? 'bg-primary-content/20 text-primary-content border-0'
                  : 'badge-ghost'}">
                {count}
              </span>
            </button>
          {/if}
        {/each}
      </aside>

      <!-- Right panel: type grid + config form -->
      <div class="flex-1 overflow-y-auto">

        <!-- Type grid section -->
        <div class="px-6 pt-5">
          <div class="flex items-center gap-2 mb-4">
            {#each categories as cat}{#if cat.id === selectedCategory}
              <cat.Icon size={16} class={cat.color} />
            {/if}{/each}
            <h3 class="text-sm font-semibold text-base-content/70">
              {m['fields.categoryFields']({ category: categories.find((c) => c.id === selectedCategory)?.label() ?? '' })}
            </h3>
          </div>

          <div class="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
            {#each visibleTypes as ft}
              {const TypeIcon = $derived(TYPE_ICONS[ft.type] ?? Database)}
              <button
                type="button"
                class="group text-left p-4 rounded-xl border-2 transition-[border-color,background-color] duration-150
                  {form.type === ft.type
                    ? 'border-primary bg-primary/6 shadow-sm ring-1 ring-primary/20'
                    : 'border-base-200 bg-base-100 hover:border-primary/50 hover:shadow-sm'}"
                onclick={() => selectType(ft.type)}
                title={ft.description || ft.label}
              >
                <TypeIcon
                  size={22}
                  class={'mb-2.5 transition-colors ' + (form.type === ft.type
                    ? 'text-primary'
                    : 'text-base-content/55 group-hover:text-base-content/65')}
                />
                <p class="font-semibold text-sm leading-tight {form.type === ft.type ? 'text-primary' : ''}">
                  {ft.label}
                </p>
                {#if ft.description}
                  <p class="text-xs text-base-content/65 mt-1 leading-relaxed line-clamp-3">
                    {ft.description}
                  </p>
                {:else}
                  <p class="text-xs font-mono text-base-content/55 mt-1">{ft.type}</p>
                {/if}
              </button>
            {/each}
          </div>
        </div>

        <!-- Divider -->
        <div class="mx-6 my-5 border-t border-base-200"></div>

        <!-- Configuration form -->
        <div class="px-6 pb-6 space-y-4">
          <!-- Section title + selected type chip -->
          <div class="flex items-center gap-2">
            <h3 class="text-sm font-semibold text-base-content/65 uppercase tracking-wider">{m['mkt.configure']()}</h3>
            <span class="badge badge-primary badge-sm font-mono">{form.type}</span>
            {#if selectedTypeDef?.description}
              <span class="text-xs text-base-content/65 hidden sm:inline">{selectedTypeDef.description}</span>
            {/if}
          </div>

          <!-- Name + Label row -->
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div class="form-control">
              <label class="label py-1" for="afd_name">
                <span class="label-text text-xs font-medium">
                  {m['fields.fieldName']()} <span class="text-error">*</span>
                </span>
              </label>
              {#if prefix}
                <label class="input input-sm font-mono flex items-center gap-0">
                  <span class="text-base-content/65 select-none">{prefix}</span>
                  <input
                    id="afd_name"
                    type="text"
                    bind:value={form.name}
                    placeholder={m['fields.egFieldName']()}
                    class="grow"
                    autocomplete="off"
                  />
                </label>
              {:else}
                <input
                  id="afd_name"
                  type="text"
                  bind:value={form.name}
                  placeholder={m['fields.egFieldName']()}
                  class="input input-sm font-mono"
                  autocomplete="off"
                />
              {/if}
              <div class="label py-0.5">
                <span class="label-text-alt text-base-content/65 text-[11px]">
                  {#if ownerExtension}
                    {m['fields.operatorPrefixHint']({ extension: ownerExtension, prefix })}
                  {:else}
                    lowercase_with_underscores
                  {/if}
                </span>
              </div>
            </div>

            <div class="form-control">
              <label class="label py-1" for="afd_label">
                <span class="label-text text-xs font-medium">{m['fields.displayLabel']()}</span>
              </label>
              <input
                id="afd_label"
                type="text"
                bind:value={form.label}
                placeholder={m['fields.egDisplayLabel']()}
                class="input input-sm"
              />
              <div class="label py-0.5">
                <span class="label-text-alt text-base-content/65 text-[11px]">{m['fields.shownInStudio']()}</span>
              </div>
            </div>
          </div>

          <!-- Description -->
          <div class="form-control">
            <label class="label py-1" for="afd_desc">
              <span class="label-text text-xs font-medium">{m['common.col.description']()} <span class="text-base-content/65">{m['common.optionalParen']()}</span></span>
            </label>
            <input
              id="afd_desc"
              type="text"
              bind:value={form.description}
              placeholder={m['fields.whatStores']()}
              class="input input-sm"
            />
          </div>

          <!-- Relation target -->
          {#if RELATION_NEEDS_TARGET.has(form.type)}
            <div class="form-control">
              <label class="label py-1" for="afd_related">
                <span class="label-text text-xs font-medium">
                  {m['fields.targetCollection']()} <span class="text-error">*</span>
                </span>
              </label>
              <select id="afd_related" class="select select-sm" bind:value={form.related_collection}>
                <option value="">{m['fields.selectCollection']()}</option>
                {#each allCollections as col}
                  <option value={col.name}>{col.display_name || col.name}</option>
                {/each}
              </select>
              <div class="label py-0.5">
                <span class="label-text-alt text-base-content/65 text-[11px]">
                  {form.type === 'o2m'
                    ? m['fields.hint.o2mTarget']()
                    : form.type === 'm2m'
                    ? m['fields.hint.m2mTarget']()
                    : m['fields.hint.m2oTarget']()}
                </span>
              </div>
            </div>
          {/if}

          <!-- Enum values -->
          {#if form.type === 'enum'}
            <div class="form-control">
              <label class="label py-1" for="afd_enum">
                <span class="label-text text-xs font-medium">
                  {m['fields.allowedValues']()} <span class="text-error">*</span>
                </span>
                <span class="label-text-alt text-base-content/65 text-[11px]">{m['fields.commaOrNewline']()}</span>
              </label>
              <textarea
                id="afd_enum"
                class="textarea textarea-sm font-mono text-sm"
                rows="3"
                placeholder="active, pending, archived"
                bind:value={form.enum_values_raw}
              ></textarea>
              {#if form.enum_values_raw}
                <div class="label py-1 flex-wrap gap-1">
                  {#each parseEnumValues(form.enum_values_raw) as v}
                    <span class="badge badge-xs badge-ghost font-mono">{v}</span>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}

          <!-- Vector size -->
          {#if form.type === 'vector'}
            <div class="form-control">
              <label class="label py-1" for="afd_dimensions">
                <span class="label-text text-xs font-medium">{m['fields.dimensions']()}</span>
              </label>
              <input
                id="afd_dimensions"
                type="number"
                min="1"
                max={MAX_DIMENSIONS}
                step="1"
                placeholder={String(DEFAULT_DIMENSIONS)}
                class="input input-sm"
                bind:value={form.dimensions}
              />
              <div class="label py-0.5">
                <span class="label-text-alt text-base-content/65 text-[11px]">{m['fields.hint.dimensions']()}</span>
              </div>
            </div>
          {/if}

          {#if form.type === 'm2a'}
            <LinkTargetsInput bind:chosen={form.related_collections} {allCollections} />
          {/if}

          {#if form.type === 'computed'}
            <FormulaInput id="afd_formula" bind:expression={form.expression} bind:result={form.result} />
          {/if}

          <!-- Constraints -->
          <div>
            <p class="text-xs font-medium text-base-content/65 mb-2">{m['fields.constraints']()}</p>
            <div class="flex flex-wrap gap-6">
              {#if form.type !== 'computed'}
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" bind:checked={form.required} class="checkbox checkbox-sm checkbox-error" />
                  <div>
                    <span class="label-text text-sm font-medium">{m['common.required']()}</span>
                    <p class="text-xs text-base-content/65">{m['fields.cannotBeEmpty']()}</p>
                  </div>
                </label>
              {/if}
              {#if form.type !== 'm2a'}
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" bind:checked={form.unique} class="checkbox checkbox-sm checkbox-warning" />
                  <div>
                    <span class="label-text text-sm font-medium">{m['fields.unique']()}</span>
                    <p class="text-xs text-base-content/65">{m['fields.noDuplicates']()}</p>
                  </div>
                </label>
              {/if}
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" bind:checked={form.indexed} class="checkbox checkbox-sm checkbox-info" />
                <div>
                  <span class="label-text text-sm font-medium">{m['fields.indexed']()}</span>
                  <p class="text-xs text-base-content/65">{m['fields.fasterQueries']()}</p>
                </div>
              </label>
            </div>
          </div>

        </div>
      </div>
    </div>

    <!-- Outside the scrolling body, so a refusal shows wherever the form stands. -->
    {#if error}
      <div class="shrink-0 px-6 pb-3">
        <div class="alert alert-error py-2.5 text-sm" role="alert">
          <X size={16} />
          <span>{error}</span>
        </div>
      </div>
    {/if}

    <!-- ── Footer ─────────────────────────────────────────────── -->
    <div class="shrink-0 flex items-center justify-between px-6 py-4 border-t border-base-200 bg-base-100">
      <div class="text-xs text-base-content/65 hidden sm:block">
        {#if form.name}
          <span class="font-mono text-base-content/70">{fullName}</span>
          <span class="mx-1">·</span>
          <span class="badge badge-outline badge-xs font-mono">{form.type}</span>
          {#if form.required && form.type !== 'computed'}<span class="badge badge-error badge-xs ml-1">{m['common.required']()}</span>{/if}
          {#if form.unique}<span class="badge badge-warning badge-xs ml-1">{m['fields.unique']()}</span>{/if}
        {:else}
          <span class="italic">{m['fields.fillNameToContinue']()}</span>
        {/if}
      </div>
      <div class="flex items-center gap-3 ml-auto">
        <button class="btn btn-ghost btn-sm" onclick={close} disabled={saving}>{m['common.cancel']()}</button>
        <button
          class="btn btn-primary btn-sm gap-2"
          onclick={submit}
          disabled={saving || !form.name}
        >
          {#if saving}
            <span class="loading loading-spinner loading-xs"></span>
            {m['fields.adding']()}
          {:else}
            <Plus size={15} />
            {m['fields.addField']()}
          {/if}
        </button>
      </div>
    </div>
  </div>
</div>
