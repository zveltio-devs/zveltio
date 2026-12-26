<script lang="ts">
/** The values a rule must accept or refuse (`/api/validation/rules/:id/test-cases`), judged as a write is. */
import { onMount } from 'svelte';
import { Check, Play, Plus, Trash2, X } from '@lucide/svelte';
import { api } from '#lib/api.js';
import { m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { reason } from '#lib/utils/reason.js';

interface TestCase {
  id: string;
  input_value: string;
  previous_value: string | null;
  expected_result: boolean;
  last_run_result: boolean | null;
}

const { ruleId, transition }: { ruleId: string; transition: boolean } = $props();
const base = $derived(`/api/validation/rules/${encodeURIComponent(ruleId)}/test-cases`);

let cases = $state<TestCase[]>([]);
let loaded = $state(false);
let busy = $state(false);
let summary = $state('');
let draft = $state({ value: '', previous: '', expected: true });

const load = async () => {
  cases = (await api.get<{ test_cases: TestCase[] }>(base)).test_cases;
};

async function act(work: () => Promise<unknown>) {
  busy = true;
  try {
    await work();
  } catch (err) {
    toast.error(reason(err, m['common.failed']()));
  } finally {
    busy = false;
  }
}

onMount(() =>
  act(async () => {
    await load();
    loaded = true;
  }),
);

const add = () =>
  act(async () => {
    await api.post(base, {
      // The engine wants a name; the value is one.
      label: draft.value.slice(0, 200) || '""',
      input_value: draft.value,
      previous_value: transition && draft.previous !== '' ? draft.previous : null,
      expected_result: draft.expected,
    });
    draft = { value: '', previous: '', expected: true };
    summary = '';
    await load();
  });

const remove = (id: string) =>
  act(async () => {
    await api.delete(`${base}/${encodeURIComponent(id)}`);
    summary = '';
    await load();
  });

const run = () =>
  act(async () => {
    const r = await api.post<{ passed: number; total: number }>(`${base}/run`);
    summary = m['developer.validation.summary']({ passed: r.passed, total: r.total });
    await load();
  });

const verdict = (ok: boolean) =>
  ok ? m['developer.validation.accepted']() : m['developer.validation.refused']();
</script>

<p class="text-xs text-base-content/65">{m['developer.validation.testsHint']()}</p>

{#if cases.length}
  <table class="table table-sm mt-2">
    <thead>
      <tr class="text-xs text-base-content/65">
        {#if transition}<th>{m['developer.validation.previous']()}</th>{/if}
        <th>{m['developer.validation.value']()}</th>
        <th>{m['developer.validation.expected']()}</th>
        <th>{m['developer.validation.result']()}</th>
        <th></th>
      </tr>
    </thead>
    <tbody>
      {#each cases as c (c.id)}
        <tr>
          {#if transition}<td class="font-mono">{c.previous_value ?? ''}</td>{/if}
          <td class="font-mono">{c.input_value}</td>
          <td>{verdict(c.expected_result)}</td>
          <td>
            {#if c.last_run_result !== null}
              <span class={['inline-flex items-center gap-1', c.last_run_result === c.expected_result ? 'text-success' : 'text-error']}>
                {#if c.last_run_result === c.expected_result}<Check size={14} />{:else}<X size={14} />{/if}
                {verdict(c.last_run_result)}
              </span>
            {/if}
          </td>
          <td class="text-right">
            <button type="button" class="btn btn-ghost btn-xs text-error" disabled={busy} onclick={() => remove(c.id)} aria-label="{m['common.delete']()}: {c.input_value}">
              <Trash2 size={14} />
            </button>
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
{:else if loaded}
  <p class="mt-2 text-sm">{m['developer.validation.noTests']()}</p>
{/if}

<form
  class="mt-3 flex flex-wrap items-end gap-2"
  onsubmit={(e) => {
    e.preventDefault();
    void add();
  }}
>
  {#if transition}
    <label class="text-xs">
      <span class="block mb-1">{m['developer.validation.previous']()}</span>
      <input class="input input-sm input-bordered" bind:value={draft.previous} />
    </label>
  {/if}
  <label class="text-xs">
    <span class="block mb-1">{m['developer.validation.value']()}</span>
    <input class="input input-sm input-bordered" bind:value={draft.value} />
  </label>
  <label class="text-xs">
    <span class="block mb-1">{m['developer.validation.expected']()}</span>
    <select class="select select-sm select-bordered" bind:value={draft.expected}>
      <option value={true}>{verdict(true)}</option>
      <option value={false}>{verdict(false)}</option>
    </select>
  </label>
  <button type="submit" class="btn btn-sm gap-1" disabled={busy}><Plus size={14} />{m['developer.validation.addTest']()}</button>
  <button type="button" class="btn btn-sm btn-primary gap-1" disabled={busy || cases.length === 0} onclick={run}>
    <Play size={14} />{m['developer.validation.runTests']()}
  </button>
  <span class="text-sm" role="status">{summary}</span>
</form>
