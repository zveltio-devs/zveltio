<script lang="ts">
/**
 * ADR 0074: which units of the tenant tree read a collection's rows
 * (`readReach`) and update them in place (`writeReach`), and what a wider reach
 * brings with it. Shown only for a collection the instance's schema owns: an
 * extension's collection and a system collection cannot carry a reach.
 */
import { m } from '#lib/i18n.svelte.js';
import ReachFields from './ReachFields.svelte';
import type { Reach, ReachKey } from './types.js';

interface Props {
  readReach?: Reach;
  writeReach?: Reach;
  /** File fields without `ownsFile`: their files stay with the uploading unit. */
  unownedFileFields?: string[];
  /** The unique keys a tree read makes instance-wide, and the records that repeat a value. */
  loadKeys?: () => Promise<ReachKey[]>;
  onsave: (reach: { readReach: Reach; writeReach: Reach }) => Promise<void>;
}
let {
  readReach = 'member',
  writeReach = 'member',
  unownedFileFields = [],
  loadKeys,
  onsave,
}: Props = $props();

let read = $state<Reach>('member');
let write = $state<Reach>('member');
let saving = $state(false);
let error = $state('');

// Follow the saved values (first load, and after a save reloads the collection).
$effect(() => {
  read = readReach;
  write = writeReach;
  error = '';
});

const changed = $derived(read !== readReach || write !== writeReach);

// Asked when the wider read is chosen, and again after a refusal: until then
// nothing is about to change. A failure shows nothing, and saving still answers.
let keys = $state<ReachKey[]>([]);
const widens = $derived(read === 'tree' && readReach === 'member');
async function askKeys() {
  keys = (await loadKeys?.().catch(() => [])) ?? [];
}
$effect(() => {
  if (widens) void askKeys();
  else keys = [];
});
const nameOf = (k: ReachKey) => k.fields.join(', ');

async function save() {
  saving = true;
  error = '';
  try {
    await onsave({ readReach: read, writeReach: read === 'tree' ? write : 'member' });
  } catch (e) {
    error = (e as Error).message || m['col.reach.saveFailed']();
    if (widens) void askKeys();
  } finally {
    saving = false;
  }
}
</script>

<div class="card bg-base-100 border border-base-200">
  <div class="card-body gap-3 p-5">
    <h2 class="font-semibold text-sm">{m['col.reach.title']()}</h2>
    <p class="text-xs text-base-content/65">{m['col.reach.hint']()}</p>

    <ReachFields bind:read bind:write />

    {#if read === 'tree'}
      <div class="alert alert-warning py-2 px-3 text-xs items-start" role="note">
        <ul class="list-disc pl-4 space-y-1">
          <li>{m['col.reach.warn.read']()}</li>
          <li>{m['col.reach.warn.unique']()}</li>
          {#if keys.length}
            <li>{m['col.reach.keys']({ fields: keys.map(nameOf).join('; ') })}</li>
          {/if}
          {#each keys as key (nameOf(key))}
            {#if key.repeated === null}
              <li>{m['col.reach.keyUnchecked']({ fields: nameOf(key) })}</li>
            {:else if key.repeated > 0}
              <li>
                {m['col.reach.keyRepeats']({ fields: nameOf(key), count: key.repeated })}
                <ul class="mt-1 space-y-0.5">
                  {#each key.records as r (r.id)}
                    <li><code>{r.id}</code> · {r.tenant_name ?? r.tenant_id}</li>
                  {/each}
                </ul>
              </li>
            {/if}
          {/each}
          <li>{m['col.reach.warn.files']()}</li>
          {#if unownedFileFields.length}
            <li>{m['col.reach.warn.unownedFiles']({ fields: unownedFileFields.join(', ') })}</li>
          {/if}
          {#if write === 'tree'}
            <li>{m['col.reach.warn.write']()}</li>
          {/if}
        </ul>
      </div>
    {/if}

    {#if error}
      <p class="text-xs text-error" role="alert">{error}</p>
    {/if}

    <button
      class="btn btn-primary btn-sm self-start"
      onclick={save}
      disabled={!changed || saving}
    >
      {m['common.save']()}
    </button>
  </div>
</div>
