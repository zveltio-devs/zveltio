<script lang="ts">
/**
 * `form`: create or edit a record through the data API, or fill an action's
 * input and run it. The fields, their types and labels come from the
 * collection (or the action's input schema); the view only selects and orders.
 * A `richtext` field is edited by `ViewRichTextEditor`, a `file` field by
 * `ViewFiles`, a relation (or a `pick` input) by `ViewPicker`, each where the view puts it. On a collection form an action
 * in `submit` saves the record first and runs on the saved record. An action
 * input property that is a list of objects is drawn by `ViewLines`, and so are
 * a collection form's `lines`: records of another collection pointing at the
 * record, written after it. `recalc` runs its action as the values change and
 * merges the object it returns; `autosave` saves a stored record as it changes.
 */
import {
  type FormView,
  isEditable,
  readActionResult,
  resolveInput,
  resolveValue,
  type SchemaField,
  viewFields,
  type ViewScope,
} from '@zveltio/sdk/view';
import type { FormField } from '@zveltio/sdk/studio';
import { dataApi, i18n, m, toast } from './host.js';
import SchemaForm from './SchemaForm.svelte';
import {
  actionInputFields,
  actionInputLabel,
  actionInputLines,
  actionInputUndrawn,
  collectionLines,
  fieldHints,
  findAction,
  formPayload,
  formSchemaOf,
  type LineRow,
  isWriteOnly,
  lineWrites,
  newRecordPayload,
  readableCollections,
  readLines,
  relatedOf,
  runAction,
  runnableActions,
  startingValues,
  toFormField,
  type InputLines,
  type ViewHost,
  withChoiceLabels,
} from './engine.js';
import ViewButtons from './ViewButtons.svelte';
import ViewFiles from './ViewFiles.svelte';
import ViewPicker from './ViewPicker.svelte';
import ViewLines from './ViewLines.svelte';
import ViewSuggest from './ViewSuggest.svelte';
import ViewRichTextEditor from './ViewRichTextEditor.svelte';
import ViewValue from './ViewValue.svelte';
import { collectionLabel, fieldLabel } from './labels.js';
import type { CollectionField } from './labels.js';

interface Props {
  view: FormView;
  host: ViewHost;
  scope: ViewScope;
  /** After a save (the create dialog of a list closes on it). */
  onDone?: () => void;
  /** Labels by field, for a form whose view names none: those of the list that opened it. */
  labels?: Record<string, string>;
  /** What a new record starts with, over its defaults: the filter of the list that opened the form. */
  initial?: Record<string, unknown>;
}
const { view, host, scope, onDone, labels = {}, initial = {} }: Props = $props();

let schema = $state<SchemaField[]>([]);
let inputLines = $state<InputLines[]>([]);
let undrawn = $state<string[]>([]);
let values = $state<Record<string, unknown>>({});
let recordId = $state<string | null>(null);
let loading = $state(true);
let error = $state<string | null>(null);
/** The record shown was read again and is gone: an action removed it (a sent draft). */
let gone = $state(false);
let saving = $state(false);
/** A collection form's `lines`: their table, the lines drawn, and the lines as last read or saved. */
let lineTable = $state<InputLines | null>(null);
let lineRows = $state<LineRow[]>([]);
let loadedLines: LineRow[] = [];
/** Shown after an `autosave` went through. */
let autosaved = $state(false);

const collection = $derived('collection' in view ? view.collection : null);
/** `lines` binds records of another collection to a collection form's record; an action form has none. */
const lineSpec = $derived('collection' in view ? (view.lines ?? null) : null);
const autosave = $derived('collection' in view && view.autosave === true);
/** `undefined`: a reference with no value yet (no row selected). */
const target = $derived.by<string | null | undefined | 'singleton'>(() => {
  if (!('collection' in view) || view.record === undefined) return null;
  if (view.record === 'singleton') return 'singleton';
  const id = resolveValue(view.record, scope);
  return id === undefined || id === null ? undefined : String(id);
});

let seq = 0;
/** The record (or form) last loaded, and its values as loaded: a re-read keeps the user's edits. */
let loadedKey = '';
let pristine = '';
let linesPristine = '[]';
$effect(() => {
  const t = target;
  const c = collection;
  void host.version;
  const mine = ++seq;
  // The same record read again (an action ran, a busy button polls): the form
  // stays drawn, and what the user typed since it loaded is kept.
  const key = JSON.stringify([c, t]);
  const reread = key === loadedKey;
  if (!reread) {
    loading = true;
    error = null;
    gone = false;
  }
  const fields = c
    ? formSchemaOf(c).then((f) => ({ f, lines: [] as InputLines[], undrawn: [] as string[] }))
    : runnableActions().then(async (list) => {
        const input = findAction(list, host.ext, (view as { action: string }).action)?.input;
        const declared = actionInputFields(input);
        return {
          f: await withChoiceLabels(declared).catch(() => declared),
          lines: await Promise.all(
            actionInputLines(input).map(async (l) => ({
              ...l,
              columns: await withChoiceLabels(l.columns).catch(() => l.columns),
            })),
          ),
          undrawn: actionInputUndrawn(input),
        };
      });
  const ls = lineSpec;
  const lineSchema = ls
    ? readableCollections().then((all) => all.get(ls.collection) ?? null)
    : Promise.resolve(null);
  const record =
    !c || t === null || t === undefined
      ? Promise.resolve(null)
      : t === 'singleton'
        ? dataApi.list(c, { limit: 1 }).then((r) => r.records[0] ?? null)
        : dataApi.get(c, t);
  const lines = record.then((r) => (ls && r?.id ? readLines(ls, String(r.id)) : []));
  Promise.all([fields, record, lineSchema, lines])
    .then(([f, r, lf, lr]) => {
      // A newer target is already loading: this answer is for a record no longer shown.
      if (mine !== seq) return;
      schema = f.f;
      inputLines = f.lines;
      undrawn = f.undrawn;
      lineTable = ls
        ? {
            ...collectionLines(ls, lf?.fields ?? [], lineLabelOf),
            label: lf ? collectionLabel(lf, i18n.locale) : ls.collection,
          }
        : null;
      recordId = r?.id ?? null;
      loadedKey = key;
      // Lines changed since they were read stay as the user left them, as the fields do.
      if (!reread || JSON.stringify(lineRows) === linesPristine) {
        loadedLines = lr;
        lineRows = ls && !lr.length && !r ? [{}] : lr.map((l) => ({ ...l }));
        linesPristine = JSON.stringify(lineRows);
      }
      if (reread && JSON.stringify(values) !== pristine) return;
      values = r
        ? { ...r }
        : {
            ...startingValues(f.f),
            ...initial,
            ...Object.fromEntries(
              f.lines.map((l) => [l.name, Array.from({ length: Math.max(l.min, 1) }, () => ({}))]),
            ),
          };
      pristine = JSON.stringify(values);
      recalcKey = recalcInput()?.key ?? '';
    })
    .catch((e: Error & { status?: number }) => {
      if (mine !== seq) return;
      if (e.status === 404 && t !== undefined && t === recordId) gone = true;
      // A failed re-read leaves the form and its edits drawn; the next read or the save says more.
      else if (!reread) error = e.message || m['ext.loadFailed']();
    })
    .finally(() => {
      if (mine === seq) loading = false;
    });
});

const hints = $derived(new Map(fieldHints(view.fields ?? []).map((h) => [h.name, h.hint])));
const byName = $derived(new Map(schema.map((f) => [f.name, f])));
const groups = $derived(
  view.sections?.length
    ? view.sections.map((s) => ({ title: s.title, fields: fieldHints(s.fields) }))
    : [{ title: undefined, fields: fieldHints(viewFields(view.fields, schema, 'form')) }],
);
/** Whether a field of the view is shown as text: the view says so, or the engine does. */
const shownOnly = (name: string, hint: { readOnly?: boolean } | null) =>
  !!hint?.readOnly || (byName.has(name) && !isEditable(byName.get(name)!));
/** A write-only field of a stored record: nobody says whether it has a value, so an empty one is kept and never asked for. */
const kept = (f: FormField): FormField =>
  recordId && isWriteOnly(f.fieldType)
    ? { ...f, required: false, help: m['common.keptIfEmpty'](), clearable: !f.required }
    : f;
/** Editable fields, as `SchemaForm` draws them, per section. A view naming a
 * system, computed or read-only field shows it; it never makes it writable. */
const editable = $derived(
  groups.map((g) =>
    g.fields
      .filter(({ name, hint }) => byName.has(name) && !shownOnly(name, hint))
      .map(({ name, hint }) =>
        toFormField(
          byName.get(name)!,
          // An action's input has no translations: its `title` is a message key or text.
          (hint?.label ?? labels[name])
            ? host.t(hint?.label ?? labels[name])
            : 'action' in view
              ? actionLabel(byName.get(name)!)
              : undefined,
          // A relation field is a picker of the related records; an action form names its own.
          relatedOf(byName.get(name)) ??
            ('pick' in view && view.pick && Object.hasOwn(view.pick, name)
              ? view.pick[name]
              : undefined),
        ),
      )
      .map(kept),
  ),
);
const allEditable = $derived(editable.flat() as FormField[]);
/** Field types drawn here rather than by `SchemaForm`. */
const OWN_EDITOR = new Set(['richtext', 'file', 'image']);
const ownEditor = (f: FormField) =>
  OWN_EDITOR.has(String(f.fieldType)) || !!f.pick || !!named.get(f.name)?.suggest;
/** `$record` in a picker's `among` is the record as edited. */
const editedScope = $derived({
  ...scope,
  record: { ...values, ...(recordId ? { id: recordId } : {}) },
});
/** What a relation field's picker, or an action's `pick` input, is narrowed by. */
const amongOf = (name: string) =>
  named.get(name)?.among ??
  ('among' in view && view.among && Object.hasOwn(view.among, name) ? view.among[name] : undefined);
const multiple = (name: string) =>
  (byName.get(name)?.options as { multiple?: unknown } | null | undefined)?.multiple === true;
/** The view names fields: only the lines it names; it names none: every line. */
const named = $derived(
  new Map(
    fieldHints([...(view.fields ?? []), ...(view.sections ?? []).flatMap((s) => s.fields)]).map(
      (h) => [h.name, h.hint],
    ),
  ),
);
const actionLabel = (f: { name: string; label?: unknown }) => actionInputLabel(f, host.t);
const shownLines = $derived(
  inputLines
    .filter((l) => !named.size || named.has(l.name))
    .map((l) => ({
      ...l,
      columns: l.columns.map((c): SchemaField => ({ ...c, label: actionLabel(c) })),
    })),
);
const lineLabel = (l: InputLines) => {
  const label = named.get(l.name)?.label;
  return label ? host.t(label) : actionLabel(l);
};
/** The drawn lines as the action takes them: a line with nothing filled in is dropped. */
const linesPayload = () =>
  Object.fromEntries(
    shownLines.map((l) => [
      l.name,
      ((values[l.name] as Record<string, unknown>[] | undefined) ?? []).filter(
        (r) => Object.keys(r).length > 0,
      ),
    ]),
  );
/** The first table of lines with too few filled lines or a required cell left empty. */
const unfilledLines = (body: Record<string, unknown>) =>
  shownLines.find((l) => {
    const rows = body[l.name] as Record<string, unknown>[];
    const required = l.columns.filter((c) => c.required).map((c) => c.name);
    return rows.length < l.min || rows.some((r) => required.some((n) => !Object.hasOwn(r, n)));
  });
/** A column's label: the view's, else the field's own. */
function lineLabelOf(f: SchemaField, hint: { label?: string } | null): string {
  return hint?.label ? host.t(hint.label) : fieldLabel(f as CollectionField, i18n.locale);
}
/** Only a collection form draws `lines` (records of another collection) and saves as it goes. */
const notDrawn = $derived([
  ...(collection
    ? []
    : ([view.lines && 'lines', view.autosave && 'autosave'].filter(Boolean) as string[])),
  ...undrawn,
]);

/** The first line with a required cell left empty: a new line with nothing filled in is not one. */
function unfilledLine(): string | null {
  if (!lineTable) return null;
  const required = lineTable.columns
    .filter((c) => c.required)
    .map((c) => String(c.label ?? c.name));
  const names = lineTable.columns.filter((c) => c.required).map((c) => c.name);
  for (const r of lineRows) {
    if (!r.id && !lineTable.columns.some((c) => r[c.name] !== undefined)) continue;
    const i = names.findIndex((n) => r[n] === undefined || r[n] === null || r[n] === '');
    if (i >= 0) return required[i];
  }
  return null;
}

/**
 * Writes the lines after their record saved as `parent`: removed lines deleted,
 * changed ones patched, new ones created, each one all-or-nothing bulk request
 * of the data API. The created lines take their ids, so a second save patches them.
 */
async function saveLines(parent: string, rows: LineRow[]): Promise<void> {
  if (!lineSpec || !lineTable) return;
  const columns = lineTable.columns.map((c) => c.name);
  const w = lineWrites(lineSpec, parent, loadedLines, rows, columns);
  if (w.remove.length) await dataApi.bulkDelete(lineSpec.collection, w.remove);
  if (w.update.length) await dataApi.bulkUpdate(lineSpec.collection, w.update);
  const created = w.create.length
    ? (await dataApi.bulkCreate(lineSpec.collection, w.create)).records
    : [];
  // The created lines, in order, are the drawn new lines with something filled in.
  let n = 0;
  const stored = rows
    .filter((r) => r.id || columns.some((c) => r[c] !== undefined))
    .map((r) => {
      if (r.id) return { ...r, ...w.update.find((u) => u.id === r.id) };
      const made = w.create[n];
      const id = created[n++]?.id;
      return { ...r, ...made, ...(id ? { id } : {}) };
    });
  loadedLines = stored;
  // What the user typed while the lines were saving stays; otherwise the stored lines show.
  if (JSON.stringify(lineRows) === JSON.stringify(rows)) {
    lineRows = stored.map((r) => ({ ...r }));
    linesPristine = JSON.stringify(lineRows);
  } else {
    const ids = new Map(stored.map((r, i) => [i, r.id]));
    lineRows = lineRows.map((r, i) => (r.id || !ids.get(i) ? r : { ...r, id: ids.get(i) }));
  }
}

/** Saves the form; the record as saved, or `null` when it was refused. `quiet`: an autosave. */
async function save(quiet = false): Promise<Record<string, unknown> | null> {
  saving = true;
  autosaved = false;
  try {
    let saved: Record<string, unknown> = { ...values };
    if (!collection) {
      const lines = linesPayload();
      const unfilled = unfilledLines(lines);
      if (unfilled) {
        toast.error(`${lineLabel(unfilled)}: ${m['common.required']()}`);
        return null;
      }
      await host.run((view as { action: string }).action, {
        ...formPayload(values, allEditable),
        ...lines,
      });
    } else {
      const missing = unfilledLine();
      if (missing) {
        if (!quiet) toast.error(`${missing}: ${m['common.required']()}`);
        return null;
      }
      const sent = JSON.stringify(values);
      const rows = lineRows.map((r) => ({ ...r }));
      const body = recordId
        ? formPayload(values, allEditable, true)
        : newRecordPayload(values, allEditable, schema);
      saved = recordId
        ? await dataApi.update(collection, recordId, body)
        : await dataApi.create(collection, body);
      if (saved?.id) recordId = String(saved.id);
      // Saved: the read that follows shows the record as the engine stored it.
      pristine = sent;
      if (recordId) await saveLines(recordId, rows);
      if (quiet) autosaved = true;
      else toast.success(m['common.saved']());
      host.version++;
    }
    if (!quiet) onDone?.();
    return { ...values, ...saved };
  } catch (e) {
    toast.error((e as Error).message || m['common.saveFailed']());
    return null;
  } finally {
    saving = false;
  }
}

/**
 * `autosave`: a stored record saves itself a moment after the user stops
 * changing it. A record not stored yet waits for its first save; a line with a
 * required cell left empty waits to be filled.
 */
const AUTOSAVE_MS = 800;
/** The values an autosave could not save: tried again only once they change. */
let refused = '';
$effect(() => {
  if (!autosave || loading || !recordId) return;
  const now = JSON.stringify([values, lineRows]);
  const dirty = JSON.stringify(values) !== pristine || JSON.stringify(lineRows) !== linesPristine;
  if (!dirty || saving || now === refused) return;
  const timer = setTimeout(async () => {
    if (!(await save(true))) refused = now;
  }, AUTOSAVE_MS);
  return () => clearTimeout(timer);
});

/**
 * `recalc`: its action runs on the values as they are (`$record`), a moment
 * after they change, and the object it returns is merged into them. The same
 * input is not sent twice, so a merge that changes nothing the input names
 * ends there. Not on the values as read: they are the stored ones.
 */
const RECALC_MS = 400;
let recalcKey = '';
let recalcSeq = 0;
function recalcInput(): { input: Record<string, unknown>; key: string } | null {
  if (!view.recalc) return null;
  const input = resolveInput(view.recalc.input, {
    ...scope,
    record: { ...values, ...(recordId ? { id: recordId } : {}) },
  });
  return input && { input, key: JSON.stringify(input) };
}
$effect(() => {
  if (!view.recalc || loading) return;
  const call = recalcInput();
  if (!call || call.key === recalcKey) return;
  const action = view.recalc.action;
  const timer = setTimeout(() => {
    recalcKey = call.key;
    const mine = ++recalcSeq;
    runAction(host.ext, action, call.input).then(
      (result) => {
        // A later change already asked again: this answer is for values no longer shown.
        if (mine !== recalcSeq) return;
        const outcome = readActionResult(result);
        const merged = outcome.kind === 'values' ? outcome.values : null;
        if (merged && typeof merged === 'object' && !Array.isArray(merged)) {
          values = { ...values, ...(merged as Record<string, unknown>) };
        }
      },
      (e: Error) => toast.error(e.message || m['common.failed']()),
    );
  }, RECALC_MS);
  return () => clearTimeout(timer);
});

/** An action in a collection form's `submit` runs on the record as saved. */
async function beforeAction(scope: ViewScope): Promise<ViewScope | null> {
  if (!collection) return scope;
  const saved = await save();
  return saved && { ...scope, record: saved };
}
</script>

<div class="space-y-4" data-testid="view-form">
  {#each notDrawn as kind (kind)}
    <div class="alert alert-info text-sm">{m['view.notDrawn']({ kind })}</div>
  {/each}
  {#if target === undefined}
    <p class="text-sm text-base-content/65 py-6 text-center">{m['view.selectFirst']()}</p>
  {:else if loading}
    <span class="loading loading-spinner loading-sm"></span>
  {:else if gone}
    <div class="alert alert-info text-sm">{m['ext.recordGone']()}</div>
  {:else if error}
    <div role="alert" class="alert alert-error text-sm">{error}</div>
  {:else}
    {#each groups as group, gi (gi)}
      <section class="space-y-2">
        {#if group.title}<h3 class="font-semibold text-sm">{host.t(group.title)}</h3>{/if}
        {#each group.fields.filter((f) => shownOnly(f.name, f.hint)) as { name, hint } (name)}
          <div class="text-sm">
            <span class="text-base-content/65">{byName.has(name) ? lineLabelOf(byName.get(name)!, hint) : name}:</span>
            <ViewValue value={values[name]} {hint} type={byName.get(name)?.type} field={byName.get(name)} />
          </div>
        {/each}
        <SchemaForm
          formId={`view:${host.ext}:${view.id ?? collection ?? (view as { action: string }).action}:${gi}`}
          schema={{ id: `view:${host.ext}`, fields: editable[gi] }}
          bind:values
          owns={ownEditor}
        >
          {#snippet editor(f: FormField)}
            {const fid = $derived(`view-${host.ext}-${gi}-${f.name}`)}
            <div class="form-control">
              <label class="label" for={fid}>
                <span class="label-text">
                  {f.label}
                  {#if f.required}<span class="text-error">*</span>{/if}
                </span>
              </label>
              {#if f.pick}
                <ViewPicker
                  id={fid}
                  collection={String(f.pick)}
                  value={values[f.name]}
                  among={amongOf(f.name)}
                  scope={editedScope}
                  onchange={(v) => (values[f.name] = v)}
                />
              {:else if named.get(f.name)?.suggest}
                <ViewSuggest
                  id={fid}
                  suggest={named.get(f.name)!.suggest!}
                  value={values[f.name]}
                  tags={f.fieldType === 'tags'}
                  onchange={(text) => (values[f.name] = text)}
                />
              {:else if f.fieldType === 'richtext'}
                <ViewRichTextEditor
                  id={fid}
                  label={f.label ?? f.name}
                  value={values[f.name]}
                  onchange={(html) => (values[f.name] = html)}
                />
              {:else}
                <ViewFiles
                  id={fid}
                  value={values[f.name]}
                  multiple={multiple(f.name)}
                  accept={f.fieldType === 'image' ? 'image/*' : undefined}
                  owns={byName.get(f.name)?.ownsFile === true}
                  onchange={(v) => (values[f.name] = v)}
                />
              {/if}
              {#if f.help}<p class="text-xs text-base-content/65 mt-1">{f.help}</p>{/if}
            </div>
          {/snippet}
        </SchemaForm>
      </section>
    {/each}
    {#if lineTable}
      <ViewLines
        lines={lineTable}
        label={lineTable.label ?? lineTable.name}
        rows={lineRows}
        onchange={(rows) => (lineRows = rows)}
      />
    {/if}
    {#each shownLines as l (l.name)}
      <ViewLines
        lines={l}
        label={lineLabel(l)}
        rows={(values[l.name] as Record<string, unknown>[] | undefined) ?? []}
        onchange={(rows) => (values[l.name] = rows)}
      />
    {/each}
    <div class="flex justify-end items-center gap-2">
      {#if autosaved}
        <span class="text-xs text-base-content/65" role="status">{m['common.saved']()}</span>
      {/if}
      {#if view.submit?.length}
        <ViewButtons
          buttons={view.submit}
          {host}
          scope={{ ...scope, record: { ...values, ...(recordId ? { id: recordId } : {}) } }}
          onSave={async () => void (await save())}
          {beforeAction}
        />
      {:else if !autosave || !recordId}
        <button class="btn btn-primary btn-sm" disabled={saving} onclick={() => save()}>
          {m['common.save']()}
        </button>
      {/if}
    </div>
  {/if}
</div>
