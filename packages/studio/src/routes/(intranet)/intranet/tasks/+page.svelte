<script lang="ts">
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { SquareCheck, Clock, ArrowRight, Inbox } from '@lucide/svelte';
import { toast } from '#lib/stores/toast.svelte.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let tasks = $state<any[]>([]);
let loading = $state(true);
let busy = $state<string | null>(null);

async function load() {
  loading = true;
  try {
    // Pending requests of the approvals extension (its `approval_requests`
    // collection); not installed, or not readable by this user, the list is empty.
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const res = await api.get<{ records?: any[] }>(
      '/api/data/approval_requests?status[eq]=pending&expand=workflow_id,current_step_id&sort=created_at&order=desc&limit=100',
    );
    tasks = (res.records ?? []).map((r) => ({
      ...r,
      title: [r.workflow_id_expanded?.name, r.current_step_id_expanded?.name]
        .filter(Boolean)
        .join(' · '),
      description: `${r.collection} ${r.record_id}`,
    }));
  } catch {
    tasks = [];
  } finally {
    loading = false;
  }
}

async function approve(id: string) {
  busy = id;
  try {
    await api.post('/ext/workflow/approvals/actions/decide', { id, decision: 'approved' });
    toast.success(m['common.status.approved']());
    await load();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.failed']());
  } finally {
    busy = null;
  }
}

async function reject(id: string) {
  busy = id;
  try {
    await api.post('/ext/workflow/approvals/actions/decide', { id, decision: 'rejected' });
    toast.success(m['common.status.rejected']());
    await load();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.failed']());
  } finally {
    busy = null;
  }
}

onMount(load);
</script>

<div class="space-y-5 max-w-3xl">

  <div>
    <h1 class="text-xl font-semibold flex items-center gap-2">
      <SquareCheck size={18} class="text-primary" /> {m['portal.myTasks']()}
    </h1>
    <p class="text-sm text-base-content/65 mt-0.5">{m['portal.tasksHint']()}</p>
  </div>

  {#if loading}
    <div class="flex justify-center py-12">
      <span class="loading loading-spinner loading-md text-primary"></span>
    </div>
  {:else if tasks.length === 0}
    <div class="text-center py-16 text-base-content/65">
      <Inbox size={40} class="mx-auto mb-3 opacity-40" strokeWidth={1.3} />
      <p class="text-base font-medium">{m['portal.tasksEmpty']()}</p>
    </div>
  {:else}
    <div class="space-y-2">
      {#each tasks as t (t.id)}
        <div class="card bg-base-200 border border-base-300">
          <div class="card-body p-4 gap-3">
            <div class="flex items-start gap-3">
              <div class="flex-1 min-w-0">
                <p class="font-medium text-sm">{t.title || t.id}</p>
                {#if t.description}
                  <p class="text-sm text-base-content/65 mt-0.5">{t.description}</p>
                {/if}
                <p class="text-xs text-base-content/65 mt-1.5 flex items-center gap-1">
                  <Clock size={10} />
                  {fmtDateTime(t.created_at)}
                </p>
              </div>
              <span class="badge badge-warning badge-sm shrink-0">{m['common.status.pending']()}</span>
            </div>
            <div class="flex gap-2 justify-end">
              <button class="btn btn-ghost btn-xs gap-1 text-error"
                onclick={() => reject(t.id)} disabled={busy === t.id}>
                {m['common.reject']()}
              </button>
              <button class="btn btn-primary btn-xs gap-1"
                onclick={() => approve(t.id)} disabled={busy === t.id}>
                {m['common.approve']()} <ArrowRight size={11} />
              </button>
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>
