<script lang="ts">
/**
 * The form for one record of any collection (`@zveltio/ui`, ADR 0007 item 3),
 * drawn from the fields this user may read. A new record sends what was filled
 * in; an existing one, only what changed. The host does the request: the kit
 * hands it the body. The kit has no catalogue: the host passes the words.
 */
import type { CollectionMeta, CollectionRecord, RelationOption } from './collection.js';
import Button from './Button.svelte';
import Field from './Field.svelte';
import FileInput from './FileInput.svelte';
import LinksInput from './LinksInput.svelte';
import {
  choices,
  type FileHost,
  type FileLabels,
  FieldValueError,
  fromInput,
  inputKind,
  type InputKind,
  isWritable,
  type LinkHost,
  type LinkLabels,
  linkTargets,
  namedLinks,
  toInput,
  vectorSize,
} from './fields.js';

let {
  collection,
  record,
  onSave,
  onDelete = null,
  relations = {},
  locale,
  timezone,
  files,
  links,
  labels,
}: {
  collection: CollectionMeta;
  /** `null` for a new record. */
  record: CollectionRecord | null;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  /** Offered only for an existing record; the host confirms. */
  onDelete?: (() => Promise<void>) | null;
  /** By field: the records it may link. A field with no entry takes the id as typed. */
  relations?: Record<string, RelationOption[]>;
  /** The reader's language, for the labels of a choice field's values. */
  locale: string;
  /** The zone an instant is typed and shown in; the browser's without one. */
  timezone?: string;
  /** Stores and opens the files of a `file` or `image` field. */
  files: FileHost;
  /** Finds the records an `m2a` field may link. */
  links: LinkHost;
  labels: {
    save: string;
    saving: string;
    delete: string;
    notANumber: (field: string) => string;
    invalidJson: (field: string) => string;
    /** Said under a list of words, which is typed with commas between them. */
    tags: string;
    /** Said under a place, which is typed as latitude and longitude. */
    location: string;
    invalidLocation: (field: string) => string;
    /** Said under a list of numbers, with how many the field holds. */
    vector: (size: number) => string;
    invalidVector: (field: string) => string;
    file: FileLabels;
    links: LinkLabels;
    /**
     * For a field no one is shown (`write_only_fields`): said under it on a stored
     * record, and the button that empties it. Without these the form leaves it out.
     */
    secret?: { kept: string; clear: string };
  };
} = $props();

const fields = $derived(
  collection.fields.map((f) => ({
    ...f,
    kind: inputKind(f.type),
    writable: isWritable(f),
    multiple: (f.options as { multiple?: unknown } | null | undefined)?.multiple === true,
    targets: f.type === 'm2a' ? linkTargets(f, links.collections) : [],
    options: relations[f.name]?.map((r) => ({ value: r.id, label: r.label })) ?? choices(f, locale),
  })),
);

/** Asked for, never shown: nobody says whether a stored record holds a value. */
const secrets = $derived(labels.secret ? (collection.write_only_fields ?? []) : []);
/** What was typed in them; `null` empties the stored one. */
let typed = $state<Record<string, string | null>>({});

/** The inputs, seeded from the record each time the host passes one. */
let values = $state<Record<string, unknown>>({});
/** Picked, not typed: the value itself is held, not its text. */
const isPicked = (kind: InputKind) => kind === 'file' || kind === 'links';
const held = (f: { name: string; kind: InputKind }) =>
  isPicked(f.kind) ? (record?.[f.name] ?? null) : toInput(f.kind, record?.[f.name], timezone);
$effect(() => {
  values = Object.fromEntries(fields.map((f) => [f.name, held(f)]));
  typed = {};
});
let saving = $state(false);
let deleting = $state(false);
let problem = $state<string | null>(null);

function message(err: unknown): string {
  if (err instanceof FieldValueError)
    return {
      number: labels.notANumber,
      json: labels.invalidJson,
      location: labels.invalidLocation,
      vector: labels.invalidVector,
    }[err.reason](fields.find((f) => f.name === err.field)?.label ?? err.field);
  return err instanceof Error ? err.message : String(err);
}

async function save(e: SubmitEvent) {
  e.preventDefault();
  saving = true;
  problem = null;
  try {
    const body: Record<string, unknown> = {};
    for (const f of fields) {
      if (!f.writable) continue;
      const read = (v: unknown) =>
        isPicked(f.kind) ? v : fromInput(f.kind, v as string | boolean, f.name, timezone);
      const value = read(values[f.name] ?? (isPicked(f.kind) ? null : ''));
      const before = record ? read(held(f)) : null;
      if (JSON.stringify(value) !== JSON.stringify(before)) body[f.name] = value;
    }
    for (const f of secrets) {
      const v = typed[f.name];
      if (v || (v === null && record)) body[f.name] = v;
    }
    await onSave(body);
  } catch (err) {
    problem = message(err);
  } finally {
    saving = false;
  }
}

async function remove() {
  if (deleting) return;
  deleting = true;
  problem = null;
  try {
    await onDelete?.();
  } catch (err) {
    problem = message(err);
  } finally {
    deleting = false;
  }
}
</script>

{#if problem}<div role="alert" class="alert alert-error">{problem}</div>{/if}

<form onsubmit={save} class="card bg-base-100 shadow">
  <div class="card-body gap-3">
    {#each fields as f (f.name)}
      {const id = $derived(`f-${f.name}`)}
      {#if f.kind === 'checkbox'}
        <label class="label gap-2" for={id}>
          <input {id} type="checkbox" class="checkbox" disabled={!f.writable} bind:checked={values[f.name] as boolean} />
          {f.label ?? f.name}
        </label>
      {:else}
        <Field label={f.label ?? f.name} hint={[f.description, f.kind === 'tags' && labels.tags, f.kind === 'location' && labels.location, f.kind === 'vector' && labels.vector(vectorSize(f))].filter(Boolean).join(' ')} required={f.required}>
          {#snippet control({ id, describedby, required })}
            {#if f.kind === 'file'}
              <FileInput {id} {describedby} value={values[f.name]} multiple={f.multiple}
                accept={f.type === 'image' ? 'image/*' : undefined} owns={f.ownsFile === true} host={files} labels={labels.file}
                onchange={f.writable ? (v) => (values[f.name] = v) : undefined} />
            {:else if f.kind === 'links'}
              <LinksInput {id} {describedby} value={values[f.name]} named={namedLinks(f.name, record)}
                targets={f.targets} host={links} labels={labels.links}
                onchange={f.writable ? (v) => (values[f.name] = v) : undefined} />
            {:else if f.kind === 'textarea' || f.kind === 'json' || f.kind === 'vector'}
              <textarea {id} aria-describedby={describedby} aria-required={required || undefined} class={['textarea w-full', { 'font-mono': f.kind !== 'textarea' }]} rows="4"
                readonly={!f.writable} bind:value={values[f.name] as string}></textarea>
            {:else if f.options.length > 0 || relations[f.name]}
              {const value = $derived(values[f.name] as string)}
              <select {id} aria-describedby={describedby} aria-required={required || undefined} class="select w-full"
                disabled={!f.writable} required={f.required && f.writable && !record}
                bind:value={values[f.name] as string}>
                <option value="">—</option>
                <!-- A stored value the list no longer holds stays chosen, so saving does not drop it. -->
                {#if value && !f.options.some((o) => o.value === value)}<option {value}>{value}</option>{/if}
                {#each f.options as o (o.value)}<option value={o.value}>{o.label}</option>{/each}
              </select>
            {:else}
              <input {id} aria-describedby={describedby} aria-required={required || undefined} type={f.kind === 'tags' || f.kind === 'location' ? 'text' : f.kind} step={f.kind === 'number' ? 'any' : f.kind === 'datetime-local' || f.kind === 'time' ? '1' : undefined} class="input w-full"
                readonly={!f.writable} required={f.required && f.writable && !record}
                bind:value={values[f.name] as string} />
            {/if}
          {/snippet}
        </Field>
      {/if}
    {/each}
    {#each secrets as f (f.name)}
      {const cleared = $derived(typed[f.name] === null)}
      <Field label={f.label ?? f.name} hint={[f.description, record && labels.secret?.kept].filter(Boolean).join(' ')} required={f.required && !record}>
        {#snippet control({ id, describedby, required })}
          <div class="flex items-center gap-2">
            <input {id} type="password" autocomplete="new-password" class="input min-w-0 flex-1" aria-describedby={describedby}
              {required} disabled={cleared} bind:value={() => typed[f.name] ?? '', (v) => (typed[f.name] = v)} />
            {#if record && !f.required}
              <button type="button" class={['btn btn-sm', cleared ? 'btn-active' : 'btn-ghost']} aria-pressed={cleared}
                aria-label={`${labels.secret?.clear}: ${f.label ?? f.name}`}
                onclick={() => (typed[f.name] = cleared ? '' : null)}>{labels.secret?.clear}</button>
            {/if}
          </div>
        {/snippet}
      </Field>
    {/each}

    <div class="card-actions justify-between mt-2">
      {#if record && onDelete}
        <Button variant="ghost" class="text-error" loading={deleting} onclick={remove}>{labels.delete}</Button>
      {:else}<span></span>{/if}
      <Button type="submit" variant="primary" loading={saving}>{saving ? labels.saving : labels.save}</Button>
    </div>
  </div>
</form>
