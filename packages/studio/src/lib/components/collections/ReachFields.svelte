<script lang="ts">
/**
 * The two choices of ADR 0074: which units of the tenant tree read a
 * collection's rows, and which update them. The engine refuses an update reach
 * of `tree` without a read reach of `tree`, so the second is offered only then,
 * and going back to `member` takes both back.
 */
import { m } from '#lib/i18n.svelte.js';
import type { Reach } from './types.js';

let { read = $bindable('member'), write = $bindable('member') }: { read?: Reach; write?: Reach } =
  $props();
const uid = $props.id();

function setRead(v: Reach) {
  read = v;
  if (v === 'member') write = 'member';
}
</script>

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
