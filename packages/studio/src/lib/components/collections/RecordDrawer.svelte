<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
// Create/Edit record slide-over. Extracted from collections/[name]/+page.svelte
// (H-07 studio split). Self-contained form: the parent passes the collection
// name + the insertable field list and an `onSaved` callback; this component
// owns the drawer open/mode state and exposes `openCreate()` / `openEdit()` so
// the page header + data-table rows can trigger it via `bind:this`.
import { X, Layers, Save, Plus, History, ChevronDown } from '@lucide/svelte';
import { api, dataApi } from '#lib/api.js';
import ViewFiles from '@zveltio/ui/view/ViewFiles.svelte';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { recordLabel } from '@zveltio/sdk/view';
import RecordComments, { recordComments } from '@zveltio/ui/RecordComments.svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import { FieldValueError, inputKind } from '@zveltio/ui/fields';
import AnyLinksInput from './AnyLinksInput.svelte';
import { choiceLabel, fieldBadgeColor, fieldDescription, fieldLabel } from './field-helpers.js';
import { modalFocus } from '#lib/utils/modal-focus.js';
import { fromAction } from 'svelte/attachments';
import { asWritten, changed, isFile, seed } from './record-form.js';
import type { CollectionField, CollectionRecord } from './types.js';

interface Props {
  collectionName: string;
  insertableFields: CollectionField[];
  /** Called after a successful create/update so the parent can reload rows. */
  onSaved: () => void | Promise<void>;
  /** Called from the "no fields → go to Schema" link. */
  onGoToSchema: () => void;
}
const { collectionName, insertableFields, onSaved, onGoToSchema }: Props = $props();

// ── Who changed this, and when ───────────────────────────
//
// There is a global audit page, and the question a person actually asks standing
// in front of a record is narrower: "who changed THIS". Answering it meant
// leaving the record, opening another screen and filtering it down — so in
// practice nobody asked.
//
// `zv_revisions` was built for exactly this query and the Studio never ran it
// here: the table carries an index on `(collection, record_id, created_at DESC)`
// and nothing else uses it that way.
type Revision = {
  id: string;
  action: 'create' | 'update' | 'delete';
  delta: Record<string, unknown> | null;
  user_email: string | null;
  user_id: string | null;
  created_at: string;
};

let history = $state<Revision[]>([]);
let historyLoading = $state(false);
let historyOpen = $state(false);
let historyError = $state<string | null>(null);

async function loadHistory() {
  if (!drawerRecordId) return;
  historyLoading = true;
  historyError = null;
  try {
    const res = await api.get<{ revisions: Revision[] }>(
      `/api/admin/revisions?collection=${encodeURIComponent(collectionName)}` +
        `&record_id=${encodeURIComponent(drawerRecordId)}&limit=20`,
    );
    history = res.revisions ?? [];
  } catch (e) {
    // NOT swallowed into an empty list. "Could not load the history" and "this
    // record has no history" are different sentences, and showing the second
    // when the first is true is the same lie this codebase has spent the day
    // removing — the first version of this function did exactly that, and hid a
    // missing import behind "No changes recorded yet".
    historyError = (e as Error).message || m['common.failed']();
    history = [];
  } finally {
    historyLoading = false;
  }
}

/** The version being put back, once confirmed. */
let restoring = $state<Revision | null>(null);

async function restore() {
  const rev = restoring;
  restoring = null;
  if (!rev) return;
  try {
    const { skipped = [] } = await api.post<{ skipped?: { field: string }[] }>(
      `/api/revisions/${rev.id}/revert`,
      {},
    );
    if (skipped.length > 0) {
      const fields = skipped.map(({ field }) => {
        const f = insertableFields.find((x) => x.name === field);
        return f ? fieldLabel(f, i18n.locale) : field;
      });
      toast.warning(m['record.restoredWithout']({ fields: fields.join(', ') }));
    } else toast.success(m['record.restored']());
    drawerOpen = false;
    await onSaved();
  } catch (e) {
    toast.error((e as Error).message || m['common.failed']());
  }
}

/** The fields a revision touched, as the form names them, which is the part worth reading. */
function changedFields(r: Revision): string[] {
  if (!r.delta || typeof r.delta !== 'object') return [];
  return Object.keys(r.delta)
    .filter((k) => k !== 'updated_by' && k !== 'updated_at')
    .map((k) => {
      const field = insertableFields.find((f) => f.name === k);
      return field ? fieldLabel(field, i18n.locale) : k;
    });
}

let drawerOpen = $state(false);
let drawerMode = $state<'create' | 'edit'>('create');
let drawerRecordId = $state<string | null>(null);
// biome-ignore lint/suspicious/noExplicitAny: form values bind to <input> (string|number|boolean|Date) — `unknown` breaks bind:value
let insertForm = $state<Record<string, any>>({});
let inserting = $state(false);
let relOptions = $state<Record<string, { id: string; label: string }[]>>({});
// Why a second map rather than an empty list: "the related collection has no
// records" and "we could not read the related collection" are different
// sentences, and the empty list says the first while the second is true. The
// history loader three functions up already learned this; the dropdown had
// kept the `catch { return [] }` that produces the lie.
let relErrors = $state<Record<string, string>>({});
let loadingRelOpts = $state(false);
let formErrors = $state<Record<string, string>>({});
// What each input held when the edit opened. Only what differs is sent: a field
// nobody touched is not written back in the form its input holds it.
let opened: Record<string, unknown> = {};

// A select field's `options` is a legacy-polymorphic display shape —
// `{ choices: [...] }`, or an array of bare strings, or an array of
// `{ value, label }`. Typing it fully isn't worth it for rendering a dropdown;
// the values are coerced to strings by the <option>.
// biome-ignore lint/suspicious/noExplicitAny: legacy-polymorphic options shape (see above)
function selectChoices(field: CollectionField): any[] {
  // biome-ignore lint/suspicious/noExplicitAny: legacy-polymorphic options shape
  const o = field.options as any;
  return o?.choices ?? o?.values ?? o ?? [];
}

async function loadRelOptions() {
  loadingRelOpts = true;
  const errors: Record<string, string> = {};
  const relFields = insertableFields.filter(
    (f) =>
      (f.type === 'm2o' || f.type === 'reference' || f.type === 'm2m') &&
      f.options?.related_collection,
  );
  const entries = await Promise.all(
    relFields.map(async (f) => {
      try {
        const res = await dataApi.list(f.options!.related_collection as string, { limit: '200' });
        const opts = (res.records ?? []).map((r: CollectionRecord) => ({
          id: r.id,
          label: recordLabel(r),
        }));
        // A linked row past the first 200 stays an option: dropped from the
        // list, the multi-select would unlink it on save.
        const linked = f.type === 'm2m' ? (insertForm[f.name] ?? []) : [];
        for (const id of linked as string[]) {
          if (!opts.some((o: { id: string }) => o.id === id)) opts.push({ id, label: id });
        }
        return [f.name, opts] as const;
      } catch (e) {
        errors[f.name] = (e as Error).message || m['common.failed']();
        return [f.name, [] as { id: string; label: string }[]] as const;
      }
    }),
  );
  relOptions = Object.fromEntries(entries);
  relErrors = errors;
  loadingRelOpts = false;
}

/** Everything cached for the record that was on screen before. One instance of
 *  this drawer serves every row of the table, so a history list or a relation
 *  error left behind is attributed to whichever record is opened next. */
function resetPerRecordState() {
  insertForm = {};
  opened = {};
  formErrors = {};
  relErrors = {};
  history = [];
  historyOpen = false;
  historyError = null;
  historyLoading = false;
}

export function openCreate() {
  drawerMode = 'create';
  drawerRecordId = null;
  resetPerRecordState();
  drawerOpen = true;
  loadRelOptions();
}

export function openEdit(record: CollectionRecord) {
  drawerMode = 'edit';
  drawerRecordId = record.id;
  resetPerRecordState();
  insertForm = seed(insertableFields, record);
  opened = seed(insertableFields, record);
  drawerOpen = true;
  loadRelOptions();
}

/** Light client-side validation — required fields, basic email/url patterns,
 *  numeric range. Server-side validation still runs and is authoritative. */
function validateForm(): boolean {
  formErrors = {};
  let ok = true;
  for (const f of insertableFields) {
    const v = insertForm[f.name];
    const present =
      v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
    // An edit never holds the stored secret: left empty, it is kept.
    if (f.required && !present && !(drawerMode === 'edit' && f.type === 'secret')) {
      formErrors[f.name] = m['common.required']();
      ok = false;
      continue;
    }
    if (!present) continue;
    if (f.type === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v))) {
      formErrors[f.name] = m['val.invalidEmail']();
      ok = false;
    }
    if (f.type === 'url' && !/^https?:\/\//i.test(String(v))) {
      formErrors[f.name] = m['val.mustBeUrl']();
      ok = false;
    }
    try {
      asWritten(f, v);
    } catch (e) {
      const reason = e instanceof FieldValueError ? e.reason : 'number';
      formErrors[f.name] = {
        json: m['mkt.invalidJson'],
        location: m['val.invalidLocation'],
        vector: m['val.invalidVector'],
        number: m['val.mustBeNumber'],
      }[reason]();
      ok = false;
    }
    if ((f.type === 'integer' || f.type === 'smallint') && !Number.isInteger(Number(v))) {
      formErrors[f.name] = m['val.mustBeInteger']();
      ok = false;
    }
  }
  formErrors = { ...formErrors };
  return ok;
}

async function saveRecord() {
  if (!validateForm()) return;
  inserting = true;
  try {
    // On create, an empty input means "say nothing" so the column default
    // applies. On update it means "clear this" — dropping the key leaves the
    // old value in place while the toast says the record was updated, which is
    // a save reporting a change it did not make.
    const payload: Record<string, unknown> = {};
    for (const f of insertableFields) {
      const v = insertForm[f.name];
      if (v === undefined) continue;
      if (drawerMode === 'edit' && !changed(v, opened[f.name])) continue;
      if (v === '' || (v === null && f.type !== 'secret')) {
        // A secret is never shown, so an empty input is "keep it", not "clear it".
        if (drawerMode === 'edit' && f.type !== 'secret') payload[f.name] = null;
        continue;
      }
      payload[f.name] = asWritten(f, v);
    }
    if (drawerMode === 'create') {
      await dataApi.create(collectionName, payload);
      toast.success(m['record.created']());
    } else if (drawerRecordId && Object.keys(payload).length) {
      await dataApi.update(collectionName, drawerRecordId, payload);
      toast.success(m['record.updated']());
    }
    drawerOpen = false;
    insertForm = {};
    drawerRecordId = null;
    await onSaved();
  } catch (e) {
    toast.error((e as Error).message || m['data.saveRecordFailed']());
  } finally {
    inserting = false;
  }
}
</script>

<!-- ── Insert Record Drawer (right slide-over) ──────────────────────────── -->
{#if drawerOpen}
  <div
    class="fixed inset-0 z-50 flex"
    role="dialog"
    aria-modal="true"
    aria-labelledby="record-drawer-title"
    tabindex="-1"
    {@attach fromAction(modalFocus, () => ({ open: true, onEscape: () => (drawerOpen = false) }))}
  >
    <!-- Backdrop -->
    <div
      class="flex-1 bg-black/30 backdrop-blur-[1px]"
      role="button"
      tabindex="-1"
      onclick={() => (drawerOpen = false)}
      onkeydown={(e) => e.key === 'Escape' && (drawerOpen = false)}
    ></div>

    <!-- Panel -->
    <div class="w-120 max-w-[95vw] bg-base-100 shadow-2xl flex flex-col h-full border-l border-base-200">

      <!-- Panel header -->
      <div class="flex items-center justify-between px-6 py-4 border-b border-base-200 shrink-0">
        <div>
          <h2 id="record-drawer-title" class="font-bold text-lg">
            {drawerMode === 'edit' ? m['data.editRecord']() : m['record.new']()}
          </h2>
          <p class="text-xs text-base-content/65 font-mono mt-0.5">
            {collectionName}{drawerMode === 'edit' && drawerRecordId ? ` · ${drawerRecordId.slice(0, 8)}…` : ''}
          </p>
        </div>
        <button class="btn btn-ghost btn-sm btn-square" onclick={() => (drawerOpen = false)} aria-label={m['common.close']()}>
          <X size={16} />
        </button>
      </div>

      <!-- Panel body (scrollable) -->
      <div class="flex-1 overflow-y-auto px-6 py-5 space-y-5">

        {#if insertableFields.length === 0}
          <div class="flex flex-col items-center justify-center h-full py-16 text-base-content/65 gap-3">
            <Layers size={36} strokeWidth={1.2} />
            <p class="text-sm text-center">
              {m['fields.noneDefined']()}
            </p>
            <button
              class="btn btn-link btn-sm"
              onclick={() => { drawerOpen = false; onGoToSchema(); }}
            >
              {m['fields.goToSchema']()}
            </button>
          </div>
        {:else}

          {#each insertableFields as field (field.name)}
            <div class="space-y-1.5">

              <!-- Field label row -->
              <div class="flex items-center gap-2">
                <label for="ins-{field.name}" class="text-sm font-semibold leading-none">
                  {fieldLabel(field, i18n.locale)}
                </label>
                <span class="badge badge-xs badge-outline font-mono {fieldBadgeColor(field.type)}">
                  {field.type}
                </span>
                {#if field.required}
                  <span class="text-error text-xs font-bold ml-auto">{m['common.required']()}</span>
                {/if}
              </div>

              {#if fieldDescription(field, i18n.locale)}
                <p class="text-xs text-base-content/65">{fieldDescription(field, i18n.locale)}</p>
              {/if}

              <!-- Input control based on field type -->
              {#if field.type === 'boolean'}
                <label class="flex items-center gap-3 cursor-pointer py-1" for="ins-{field.name}">
                  <input
                    id="ins-{field.name}"
                    type="checkbox"
                    class="toggle toggle-primary toggle-sm"
                    bind:checked={insertForm[field.name]}
                  />
                  <span class="text-sm text-base-content/65">
                    {insertForm[field.name] ? m['common.yes']() : m['common.no']()}
                  </span>
                </label>

              {:else if field.type === 'secret'}
                <!-- Write-only (ADR 0024): never read back, so always empty; left empty, it is
                     kept. "Clear" sends null, which removes it. -->
                <div class="flex items-center gap-2">
                  <input
                    id="ins-{field.name}"
                    type="password"
                    autocomplete="new-password"
                    class="input input-bordered flex-1 {formErrors[field.name] ? 'input-error' : ''}"
                    placeholder={m['record.enterField']({ field: fieldLabel(field, i18n.locale) })}
                    disabled={insertForm[field.name] === null}
                    bind:value={insertForm[field.name]}
                  />
                  {#if drawerMode === 'edit'}
                    <button
                      type="button"
                      class="btn btn-sm {insertForm[field.name] === null ? 'btn-active' : 'btn-ghost'}"
                      aria-pressed={insertForm[field.name] === null}
                      onclick={() =>
                        (insertForm[field.name] = insertForm[field.name] === null ? undefined : null)}
                    >
                      {m['common.clear']()}
                    </button>
                  {/if}
                </div>

              {:else if field.type === 'm2a'}
                <AnyLinksInput
                  id="ins-{field.name}"
                  {field}
                  value={insertForm[field.name] ?? []}
                  onchange={(links) => (insertForm[field.name] = links)}
                />

              {:else if inputKind(field.type) === 'textarea'}
                <textarea
                  id="ins-{field.name}"
                  class="textarea textarea-bordered w-full min-h-28 text-sm resize-y"
                  placeholder={m['record.enterField']({ field: field.label || field.name })}
                  bind:value={insertForm[field.name]}
                ></textarea>

              {:else if isFile(field)}
                <ViewFiles
                  id="ins-{field.name}"
                  value={insertForm[field.name]}
                  multiple={field.options?.multiple === true}
                  accept={field.type === 'image' ? 'image/*' : undefined}
                  owns={field.ownsFile === true}
                  onchange={(v) => (insertForm[field.name] = v)}
                />

              {:else if ['json', 'vector'].includes(inputKind(field.type))}
                <textarea
                  id="ins-{field.name}"
                  class="textarea textarea-bordered w-full min-h-20 font-mono text-xs resize-y"
                  placeholder={field.type === 'vector' ? '0.1, 0.2' : '{}'}
                  bind:value={insertForm[field.name]}
                ></textarea>

              {:else if inputKind(field.type) === 'number'}
                <input
                  id="ins-{field.name}"
                  type="number"
                  step="any"
                  class="input input-bordered w-full"
                  placeholder="0"
                  bind:value={insertForm[field.name]}
                />

              {:else if inputKind(field.type) === 'date'}
                <input
                  id="ins-{field.name}"
                  type="date"
                  class="input input-bordered w-full"
                  bind:value={insertForm[field.name]}
                />

              {:else if inputKind(field.type) === 'datetime-local'}
                <input
                  id="ins-{field.name}"
                  type="datetime-local"
                  step="1"
                  class="input input-bordered w-full"
                  bind:value={insertForm[field.name]}
                />

              {:else if inputKind(field.type) === 'time'}
                <input
                  id="ins-{field.name}"
                  type="time"
                  step="1"
                  class="input input-bordered w-full"
                  bind:value={insertForm[field.name]}
                />

              {:else if (field.type === 'select' || field.type === 'enum') && selectChoices(field).length}
                <select
                  id="ins-{field.name}"
                  class="select select-bordered w-full"
                  bind:value={insertForm[field.name]}
                >
                  <option value="">{m['common.selectPlaceholder']()}</option>
                  {#each selectChoices(field) as opt}
                    <option value={opt.value ?? opt}>{choiceLabel(field, opt.value ?? opt, i18n.locale, String(opt.label ?? opt))}</option>
                  {/each}
                </select>

              {:else if (field.type === 'm2o' || field.type === 'reference') && field.options?.related_collection}
                <select
                  id="ins-{field.name}"
                  class="select select-bordered w-full"
                  bind:value={insertForm[field.name]}
                >
                  <option value="">
                    {loadingRelOpts ? m['common.loading']() : m['common.selectPlaceholder']()}
                  </option>
                  {#if !loadingRelOpts}
                    {#each (relOptions[field.name] ?? []) as opt}
                      <option value={opt.id}>{opt.label}</option>
                    {/each}
                  {/if}
                </select>
                {#if !loadingRelOpts && relErrors[field.name]}
                  <p class="text-error text-xs mt-0.5">{relErrors[field.name]}</p>
                {:else if !loadingRelOpts && !(relOptions[field.name]?.length)}
                  <p class="text-xs text-base-content/65 mt-0.5">
                    {m['relations.noRecordsIn']({ name: field.options.related_collection })}
                  </p>
                {/if}

              {:else if field.type === 'm2m' && field.options?.related_collection}
                <select
                  id="ins-{field.name}"
                  class="w-full min-h-24 rounded-field border border-base-300 bg-base-100 p-1 text-sm"
                  multiple
                  bind:value={insertForm[field.name]}
                >
                  {#if !loadingRelOpts}
                    {#each (relOptions[field.name] ?? []) as opt}
                      <option value={opt.id}>{opt.label}</option>
                    {/each}
                  {/if}
                </select>
                {#if loadingRelOpts}
                  <p class="text-xs text-base-content/65 mt-0.5">{m['common.loading']()}</p>
                {:else if relErrors[field.name]}
                  <p class="text-error text-xs mt-0.5">{relErrors[field.name]}</p>
                {:else if !(relOptions[field.name]?.length)}
                  <p class="text-xs text-base-content/65 mt-0.5">
                    {m['relations.noRecordsIn']({ name: field.options.related_collection })}
                  </p>
                {/if}

              {:else if field.type === 'color'}
                <div class="flex items-center gap-2">
                  <!-- Not bound: a colour input has no empty value, so a binding writes black
                       into a field nobody touched. -->
                  <input
                    type="color"
                    class="h-10 w-12 rounded border border-base-300 cursor-pointer p-0.5 bg-transparent"
                    aria-label={fieldLabel(field, i18n.locale)}
                    value={insertForm[field.name] || '#000000'}
                    oninput={(e) => (insertForm[field.name] = e.currentTarget.value)}
                  />
                  <input
                    id="ins-{field.name}"
                    type="text"
                    class="input input-bordered flex-1"
                    placeholder="#000000"
                    bind:value={insertForm[field.name]}
                  />
                </div>

              {:else}
                <input
                  id="ins-{field.name}"
                  type="text"
                  class="input input-bordered w-full {formErrors[field.name] ? 'input-error' : ''}"
                  placeholder={m['record.enterField']({ field: fieldLabel(field, i18n.locale) })}
                  bind:value={insertForm[field.name]}
                />
              {/if}

              {#if formErrors[field.name]}
                <p class="text-error text-xs">{formErrors[field.name]}</p>
              {/if}

            </div>
          {/each}

        {/if}

        {#if drawerMode === 'edit' && drawerRecordId}
          <!-- Collapsed by default and loaded only when opened: the history is a
               question people ask sometimes, and the fields are what they came
               for. A drawer that is merely being edited should not pay for a
               query nobody asked for. -->
          <div class="border-t border-base-200 pt-4">
            <button
              type="button"
              class="flex w-full items-center justify-between text-sm font-medium text-base-content/70 hover:text-base-content"
              onclick={() => {
                historyOpen = !historyOpen;
                if (historyOpen && history.length === 0) void loadHistory();
              }}
            >
              <span class="flex items-center gap-2"><History size={14} /> {m['record.history']()}</span>
              <ChevronDown size={14} class="transition-transform {historyOpen ? 'rotate-180' : ''}" />
            </button>

            {#if historyOpen}
              <div class="mt-3">
                {#if historyLoading}
                  <p class="text-xs text-base-content/65">{m['common.loading']()}</p>
                {:else if historyError}
                  <p class="text-xs text-error">{historyError}</p>
                {:else if history.length === 0}
                  <p class="text-xs text-base-content/65">{m['record.noHistory']()}</p>
                {:else}
                  <ol class="flex flex-col gap-3">
                    {#each history as rev, i (rev.id)}
                      <li class="flex gap-3 text-xs">
                        <span
                          class="mt-1 h-1.5 w-1.5 shrink-0 rounded-full {rev.action === 'create'
                            ? 'bg-success'
                            : rev.action === 'delete'
                              ? 'bg-error'
                              : 'bg-primary'}"
                        ></span>
                        <div class="min-w-0">
                          <p class="text-base-content/80">
                            {rev.action === 'create'
                              ? m['record.created']()
                              : rev.action === 'delete'
                                ? m['record.deletedAction']()
                                : m['record.updated']()}
                            {#if changedFields(rev).length > 0}
                              <span class="text-base-content/65">· {changedFields(rev).join(', ')}</span>
                            {/if}
                          </p>
                          <p class="text-base-content/65">
                            {rev.user_email ?? m['dashboard.actorSystem']()} ·
                            {fmtDateTime(rev.created_at)}
                          </p>
                        </div>
                        <!-- The newest is what the record holds now; a deletion holds nothing. -->
                        {#if i > 0 && rev.action !== 'delete'}
                          <button
                            type="button"
                            class="btn btn-ghost btn-xs ml-auto shrink-0"
                            onclick={() => (restoring = rev)}>{m['record.restore']()}</button
                          >
                        {/if}
                      </li>
                    {/each}
                  </ol>
                {/if}
              </div>
            {/if}
          </div>

          <div class="border-t border-base-200 pt-4">
            {#key drawerRecordId}
              <RecordComments
                host={{
                  ...recordComments(api, collectionName, drawerRecordId),
                  mayRemove: () => true,
                  date: fmtDateTime,
                }}
                labels={{
                  title: m['record.comments'](),
                  none: m['record.commentsNone'](),
                  add: m['record.commentAdd'](),
                  placeholder: m['record.commentWrite'](),
                  remove: m['common.delete'](),
                  unknown: m['record.commentUnknown'](),
                }}
              />
            {/key}
          </div>
        {/if}

      </div>

      <!-- Panel footer -->
      <div class="px-6 py-4 border-t border-base-200 flex justify-end gap-2 shrink-0 bg-base-50">
        <button class="btn btn-ghost" onclick={() => (drawerOpen = false)}>{m['common.cancel']()}</button>
        <button
          class="btn btn-primary gap-1.5"
          onclick={saveRecord}
          disabled={inserting}
        >
          {#if inserting}
            <span class="loading loading-spinner loading-xs"></span>
          {:else if drawerMode === 'edit'}
            <Save size={14} />
          {:else}
            <Plus size={14} />
          {/if}
          {drawerMode === 'edit' ? m['record.update']() : m['record.save']()}
        </button>
      </div>

    </div>
  </div>
{/if}

<ConfirmModal
  open={restoring !== null}
  title={m['record.restoreTitle']()}
  message={m['record.restoreMsg']({ when: restoring ? fmtDateTime(restoring.created_at) : '' })}
  confirmLabel={m['record.restore']()}
  confirmClass="btn-primary"
  onconfirm={restore}
  oncancel={() => (restoring = null)}
/>
