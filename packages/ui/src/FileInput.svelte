<script lang="ts">
/**
 * The files of a `file` or `image` field (`@zveltio/ui`): stored files by id,
 * shown by name, each opening the file. With `onchange` they can be added and
 * removed. The host stores and opens them, as the signed-in user; no address
 * of a file is kept in the record. The kit has no catalogue: the host passes
 * the words.
 */
import { type FileHost, type FileValue, filesOf } from './fields.js';

let {
  value,
  onchange,
  multiple = false,
  accept,
  id,
  describedby,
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
  host: FileHost;
  labels: { upload: string; uploading: string; remove: string };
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
    {/if}
  </div>
{/if}
