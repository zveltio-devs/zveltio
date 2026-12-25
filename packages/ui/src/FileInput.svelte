<script lang="ts">
/**
 * The files of a `file` or `image` field (`@zveltio/ui`): stored files by id,
 * shown by name, each opening the file. With `onchange` they can be added and
 * removed: uploaded, or chosen from the files stored before (`host.stored`).
 * The host stores and opens them, as the signed-in user; no address
 * of a file is kept in the record. The kit has no catalogue: the host passes
 * the words.
 */
import { type FileHost, type FileLabels, type FileValue, filesOf } from './fields.js';

let {
  value,
  onchange,
  multiple = false,
  accept,
  id,
  describedby,
  owns = false,
  host,
  labels,
}: {
  value: unknown;
  /** Editable with this; shown only without it. */
  onchange?: (v: FileValue | FileValue[] | null) => void;
  multiple?: boolean;
  /** Which files the chooser offers, such as `image/*`. */
  accept?: string;
  id?: string;
  describedby?: string;
  /**
   * The field owns its files (ADR 0061): the engine deletes them with the
   * record. A file used elsewhere is then not offered.
   */
  owns?: boolean;
  host: FileHost;
  labels: FileLabels;
} = $props();

const files = $derived(filesOf(value));
let uploading = $state(false);

const set = (list: FileValue[]) => onchange?.(multiple ? list : (list[list.length - 1] ?? null));

async function add(e: Event & { currentTarget: HTMLInputElement }) {
  const input = e.currentTarget;
  const chosen = Array.from(input.files ?? []);
  input.value = '';
  if (!chosen.length) return;
  uploading = true;
  const added: FileValue[] = [];
  try {
    for (const f of chosen) added.push(await host.upload(f));
  } catch (err) {
    host.failed(err);
  } finally {
    uploading = false;
    // What was stored before a failure is kept.
    if (added.length) set(multiple ? [...files, ...added] : added);
  }
}

const uid = $props.id();
const stored = $derived(onchange && !owns ? host.stored : undefined);
let choosing = $state(false);
let folders = $state<{ id: string; name: string }[]>([]);
let folder = $state('');
let found = $state<FileValue[]>([]);
let more = $state(false);
let loading = $state(false);
let page = 0;
let seq = 0;

const offered = $derived(
  found.filter((f) => !accept?.endsWith('/*') || f.type?.startsWith(accept.slice(0, -1))),
);

async function load(next: number) {
  if (!stored) return;
  const mine = ++seq;
  if (next === 1) found = [];
  loading = true;
  try {
    const r = await stored.files(folder, next);
    if (mine !== seq) return;
    page = next;
    // A file stored meanwhile moves the pages: one already shown is not repeated.
    found = [...found, ...r.files.filter((f) => !found.some((x) => x.id === f.id))];
    more = r.more;
  } catch (err) {
    if (mine === seq) {
      more = false;
      host.failed(err);
    }
  } finally {
    if (mine === seq) loading = false;
  }
}

function toggle() {
  choosing = !choosing;
  if (!choosing) return;
  folder = '';
  stored?.folders().then((f) => (folders = f), host.failed);
  load(1);
}

function choose(f: FileValue) {
  set(multiple ? [...files, f] : [f]);
  if (!multiple) choosing = false;
}
</script>

{#if files.length === 0 && !onchange}
  <span class="text-base-content/40">—</span>
{:else}
  <div class="flex flex-wrap items-center gap-2" data-testid="view-files">
    {#each files as f (f.id)}
      <span class="badge badge-outline gap-1">
        <button
          type="button"
          class="link link-hover"
          onclick={(e) => {
            // A shown file sits inside a list's card button or clickable row;
            // unstopped, opening the file also opened the row.
            e.stopPropagation();
            host.open(f.id).catch(host.failed);
          }}>{f.name || f.id}</button
        >
        {#if onchange}
          <button
            type="button"
            class="opacity-60 hover:opacity-100"
            aria-label="{labels.remove}: {f.name || f.id}"
            onclick={() => set(files.filter((x) => x.id !== f.id))}>×</button
          >
        {/if}
      </span>
    {/each}
    {#if onchange}
      <label class="btn btn-xs btn-outline focus-within:outline-2 focus-within:outline-offset-2">
        {uploading ? labels.uploading : labels.upload}
        <!-- Out of sight, not out of the page: the keyboard still reaches it. -->
        <input {id} type="file" class="sr-only" aria-describedby={describedby} {accept} {multiple} disabled={uploading} onchange={add} />
      </label>
      {#if stored}
        <button type="button" class="btn btn-xs btn-ghost" aria-expanded={choosing} aria-controls="{uid}-stored" onclick={toggle}>
          {labels.choose}
        </button>
      {/if}
    {/if}
  </div>
  {#if stored && choosing}
    <div id="{uid}-stored" class="mt-2 space-y-2 rounded-box border border-base-300 p-2" data-testid="stored-files">
      {#if folders.length > 0}
        <select class="select select-sm w-full" aria-label={labels.folder} bind:value={folder} onchange={() => load(1)}>
          <option value="">{labels.noFolder}</option>
          {#each folders as f (f.id)}<option value={f.id}>{f.name}</option>{/each}
        </select>
      {/if}
      <ul class="max-h-60 overflow-auto" aria-busy={loading}>
        {#each offered as f (f.id)}
          <li>
            <button type="button" class="btn btn-ghost btn-sm w-full justify-start font-normal" disabled={files.some((x) => x.id === f.id)}
              onclick={() => choose(f)}><span class="truncate">{f.name || f.id}</span></button>
          </li>
        {:else}
          {#if !loading && !more}<li class="p-2 text-sm text-base-content/65">{labels.none}</li>{/if}
        {/each}
      </ul>
      {#if more}
        <button type="button" class="btn btn-xs btn-ghost" disabled={loading} onclick={() => load(page + 1)}>{labels.more}</button>
      {/if}
    </div>
  {/if}
{/if}
