<script lang="ts">
/**
 * ADR 0074: which units of the tenant tree read a collection's rows
 * (`readReach`) and update them in place (`writeReach`). The engine refuses
 * `writeReach: "tree"` without `readReach: "tree"`, so the second choice is
 * offered only once the first is `tree`, and going back to `member` takes both
 * back. Shown only for a collection the instance's schema owns: an extension's
 * collection and a system collection cannot carry a reach.
 */
import { m } from '#lib/i18n.svelte.js';

type Reach = 'member' | 'tree';

interface Props {
  readReach?: Reach;
  writeReach?: Reach;
  /** File fields without `ownsFile`: their files stay with the uploading unit. */
  unownedFileFields?: string[];
  onsave: (reach: { readReach: Reach; writeReach: Reach }) => Promise<void>;
}
let {
  readReach = 'member',
  writeReach = 'member',
  unownedFileFields = [],
  onsave,
}: Props = $props();

const uid = $props.id();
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

function setRead(v: Reach) {
  read = v;
  if (v === 'member') write = 'member';
}

async function save() {
  saving = true;
  error = '';
  try {
    await onsave({ readReach: read, writeReach: read === 'tree' ? write : 'member' });
  } catch (e) {
    error = (e as Error).message || m['col.reach.saveFailed']();
  } finally {
    saving = false;
  }
}
</script>

<div class="card bg-base-100 border border-base-200">
  <div class="card-body gap-3 p-5">
    <h2 class="font-semibold text-sm">{m['col.reach.title']()}</h2>
    <p class="text-xs text-base-content/65">{m['col.reach.hint']()}</p>

    <label class="flex flex-col gap-1 text-sm">
      <span>{m['col.reach.read']()}</span>
      <select
        class="select select-sm"
        value={read}
        onchange={(e) => setRead((e.currentTarget as HTMLSelectElement).value as Reach)}
      >
        <option value="member">{m['col.reach.read.member']()}</option>
        <option value="tree">{m['col.reach.read.tree']()}</option>
      </select>
    </label>

    <label class="flex flex-col gap-1 text-sm">
      <span>{m['col.reach.write']()}</span>
      <select
        class="select select-sm"
        bind:value={write}
        disabled={read !== 'tree'}
        aria-describedby={read !== 'tree' ? `${uid}-write-hint` : undefined}
      >
        <option value="member">{m['col.reach.write.member']()}</option>
        <option value="tree">{m['col.reach.write.tree']()}</option>
      </select>
    </label>
    {#if read !== 'tree'}
      <p id="{uid}-write-hint" class="-mt-2 text-xs text-base-content/65">
        {m['col.reach.write.needsRead']()}
      </p>
    {/if}

    {#if read === 'tree'}
      <div class="alert alert-warning py-2 px-3 text-xs items-start" role="note">
        <ul class="list-disc pl-4 space-y-1">
          <li>{m['col.reach.warn.read']()}</li>
          <li>{m['col.reach.warn.unique']()}</li>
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
