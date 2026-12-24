<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { api, defaultRunAsRole, heldRoles } from '#lib/api.js';
import {
  Play,
  Pause,
  Trash2,
  LoaderCircle,
  Workflow,
  Zap,
  Clock,
  Webhook,
  RefreshCw,
} from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import CrudListPage from '#lib/components/common/CrudListPage.svelte';
import Pagination from '#lib/components/common/Pagination.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

interface Flow {
  id: string;
  name: string;
  description: string | null;
  trigger_type: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  trigger_config: Record<string, any>;
  is_active: boolean;
  total_runs?: number;
  last_run_at?: string;
  last_run_status?: 'success' | 'error' | string;
  created_at: string;
  updated_at: string;
}

let flows = $state<Flow[]>([]);
let loading = $state(true);
let currentPage = $state(1);
let total = $state(0);
const LIMIT = 20;
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });
let showModal = $state(false);
let saving = $state(false);
let formError = $state('');

// Form state
let name = $state('');
let description = $state('');
let triggerType = $state('manual');
let triggerCollection = $state('');
let triggerCron = $state('0 * * * *');
let isActive = $state(true);
/** ADR 0004: the roles this user holds, and the one the new flow runs as. */
let roles = $state<string[]>([]);
let runAsRole = $state('');

onMount(loadFlows);

async function loadFlows() {
  loading = true;
  try {
    const data = await api.get<{ flows: Flow[]; total?: number }>(
      `/api/flows?limit=${LIMIT}&page=${currentPage}`,
    );
    flows = data.flows || [];
    total = data.total ?? flows.length;
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.unexpectedError']());
  } finally {
    loading = false;
  }
}

function openModal() {
  name = '';
  description = '';
  triggerType = 'manual';
  triggerCollection = '';
  triggerCron = '0 * * * *';
  isActive = true;
  formError = '';
  showModal = true;
  heldRoles()
    .then((r) => {
      roles = r;
      runAsRole = defaultRunAsRole(r);
    })
    .catch(() => (roles = []));
}

async function createFlow() {
  if (!name.trim()) {
    formError = m['common.nameRequired']();
    return;
  }
  saving = true;
  formError = '';
  try {
    // The engine takes `trigger: { type, collection?, cron? }` and stores the
    // rest of it as trigger_config.
    const trigger: { type: string; collection?: string; cron?: string } = { type: triggerType };
    if (triggerType === 'cron') trigger.cron = triggerCron;
    if (['on_create', 'on_update', 'on_delete'].includes(triggerType) && triggerCollection)
      trigger.collection = triggerCollection;

    const data = await api.post<{ flow: Flow }>('/api/flows', {
      name: name.trim(),
      description: description.trim() || undefined,
      trigger,
      is_active: isActive,
      ...(runAsRole ? { run_as_role: runAsRole } : {}),
    });
    flows = [data.flow, ...flows];
    showModal = false;
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    formError = e.message;
  } finally {
    saving = false;
  }
}

async function toggleFlow(flow: Flow) {
  try {
    const data = await api.patch<{ flow: Flow }>(`/api/flows/${flow.id}`, {
      is_active: !flow.is_active,
    });
    flows = flows.map((f) => (f.id === flow.id ? data.flow : f));
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.unexpectedError']());
  }
}

async function deleteFlow(id: string, flowName: string) {
  confirmState = {
    open: true,
    title: m['confirm.deleteFlow.title'](),
    message: m['confirm.deleteFlow.message']({ name: flowName }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/flows/${id}`);
        flows = flows.filter((f) => f.id !== id);
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } catch (e: any) {
        toast.error(e.message ?? m['common.unexpectedError']());
      }
    },
  };
}

async function runFlow(id: string) {
  try {
    await api.post(`/api/flows/${id}/run`, {});
    await loadFlows();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.unexpectedError']());
  }
}

function triggerIcon(triggerType: string) {
  if (triggerType === 'cron') return Clock;
  if (triggerType === 'webhook') return Webhook;
  if (['on_create', 'on_update', 'on_delete'].includes(triggerType)) return Zap;
  return Play;
}

function triggerLabel(flow: Flow): string {
  switch (flow.trigger_type) {
    case 'on_create':
      return `${flow.trigger_config?.collection || '*'} → ${m['common.op.insert']()}`;
    case 'on_update':
      return `${flow.trigger_config?.collection || '*'} → ${m['common.op.update']()}`;
    case 'on_delete':
      return `${flow.trigger_config?.collection || '*'} → ${m['common.op.delete']()}`;
    case 'cron':
      return `Cron: ${flow.trigger_config?.cron || '?'}`;
    case 'webhook':
      return 'Webhook';
    default:
      return m['flows.manual']();
  }
}

function formatRelative(dateStr?: string): string {
  if (!dateStr) return 'never';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
</script>

<CrudListPage
  title={m['nav.flows']()}
  subtitle={m['flows.subtitle']()}
  count={total || undefined}
  {loading}
  actionLabel={m['flows.create']()}
  onAction={openModal}
  empty={{
    illustration: 'spark',
    illustrationColor: 'text-accent',
    title: m['flows.emptyTitle'](),
    description: m['flows.emptyDesc'](),
    actionLabel: m['flows.create'](),
    onAction: openModal,
  }}
>
  {#snippet headerExtras()}
    <div class="flex justify-end">
      <button class="btn btn-ghost btn-sm" onclick={loadFlows} disabled={loading} aria-label={m['flows.refresh']()}>
        <RefreshCw size={14} class={loading ? 'animate-spin' : ''} />
        {m['common.refresh']()}
      </button>
    </div>
  {/snippet}

  {#snippet list()}
    <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
 {#each flows as flow}
 {const TriggerIcon = $derived(triggerIcon(flow.trigger_type))}
 <div class="card bg-base-100 group {!flow.is_active ? 'opacity-60' : ''}">
 <div class="card-body p-4 space-y-3">
 <div class="flex items-start justify-between gap-2">
 <div class="flex items-center gap-2 flex-1 min-w-0">
 <span class="w-2 h-2 rounded-full shrink-0 {
 !flow.last_run_at ? 'bg-base-300' :
 flow.last_run_status === 'success' ? 'bg-success' :
 flow.last_run_status === 'error' ? 'bg-error' : 'bg-base-300'
 }"></span>
 <div class="flex-1 min-w-0">
 <p class="font-semibold text-sm truncate">{flow.name}</p>
 {#if flow.description}
 <p class="text-xs text-base-content/65 truncate">{flow.description}</p>
 {/if}
 </div>
 </div>
 <div class="flex items-center gap-1 shrink-0">
 <button
 class="btn btn-ghost btn-xs opacity-0 group-hover:opacity-100 focus-within:opacity-100"
 onclick={() => runFlow(flow.id)}
 title={m['flows.runNow']()}
 >
 <Play size={13} />
 </button>
 <span class="badge badge-sm {flow.is_active ? 'badge-success' : 'badge-ghost'}">
 {flow.is_active ? m['common.col.active']() : m['flowEdit.paused']()}
 </span>
 </div>
 </div>

 <div class="flex items-center gap-1.5 text-xs text-base-content/65">
 <TriggerIcon size={13} />
 <span>{triggerLabel(flow)}</span>
 {#if flow.total_runs}
 <span class="ml-auto opacity-50">{m['flows.runs']({ count: flow.total_runs })}</span>
 {/if}
 </div>

 <div class="text-xs text-base-content/65">
 {m['flows.lastRun']({ when: formatRelative(flow.last_run_at) })}
 </div>

 <div class="flex gap-1 pt-1 border-t border-base-300">
 <button
 class="btn btn-ghost btn-xs flex-1"
 onclick={() => toggleFlow(flow)}
 title={flow.is_active ? m['flows.pause']() : m['flows.resume']()}
 >
 {#if flow.is_active}<Pause size={13} />{:else}<Play size={13} />{/if}
 {flow.is_active ? m['flows.pause']() : m['flows.resume']()}
 </button>
 <button
 class="btn btn-ghost btn-xs text-error"
 onclick={() => deleteFlow(flow.id, flow.name)}
 >
 <Trash2 size={13} />
 </button>
 </div>
 </div>
 </div>
 {/each}
    </div>
    <Pagination {total} page={currentPage} limit={LIMIT} onchange={(p) => { currentPage = p; loadFlows(); }} />
  {/snippet}
</CrudListPage>

<!-- Create flow modal -->
{#if showModal}
 <div class="modal modal-open">
 <div class="modal-box max-w-md">
 <h3 class="font-bold text-lg mb-4">{m['dashboard.newFlow']()}</h3>
 <div class="space-y-4">
 <div class="form-control">
 <label class="label" for="flow-name"><span class="label-text font-medium">{m['common.nameRequired']()}</span></label>
 <input id="flow-name" class="input" bind:value={name} placeholder={m['flows.namePlaceholder']()} />
 </div>

 <div class="form-control">
 <label class="label" for="flow-description"><span class="label-text font-medium">{m['common.col.description']()}</span></label>
 <input id="flow-description" class="input" bind:value={description} placeholder={m['common.optional']()} />
 </div>

 <div class="form-control">
 <label class="label" for="flow-trigger"><span class="label-text font-medium">{m['flows.trigger']()}</span></label>
 <select id="flow-trigger" class="select" bind:value={triggerType}>
 <option value="manual">{m['flows.manual']()}</option>
 <option value="on_create">{m['flows.onCreate']()}</option>
 <option value="on_update">{m['flows.onUpdate']()}</option>
 <option value="on_delete">{m['flows.onDelete']()}</option>
 <option value="cron">{m['flows.schedule']()}</option>
 <option value="webhook">{m['flows.webhook']()}</option>
 </select>
 </div>

 {#if ['on_create', 'on_update', 'on_delete'].includes(triggerType)}
 <div class="form-control">
 <label class="label" for="flow-trigger-collection"><span class="label-text text-xs">{m['flows.collectionOptional']()}</span></label>
 <input
 id="flow-trigger-collection"
 class="input input-sm"
 bind:value={triggerCollection}
 placeholder="collection_name"
 />
 </div>
 {:else if triggerType === 'cron'}
 <div class="form-control">
 <div class="label">
 <span class="label-text text-xs">{m['flows.cronExpression']()}</span>
 <span class="label-text-alt text-xs text-base-content/65">{m['flows.cronHint']()}</span>
 </div>
 <input
 class="input input-sm font-mono"
 bind:value={triggerCron}
 placeholder="0 * * * *"
 />
 </div>
 {/if}

 <div class="form-control">
 <label class="label" for="flow-run-as"><span class="label-text font-medium">{m['flows.runAsRole']()}</span></label>
 <select id="flow-run-as" class="select" bind:value={runAsRole}>
 {#each roles as role (role)}<option value={role}>{role}</option>{/each}
 </select>
 <span class="label-text-alt text-xs text-base-content/65 mt-1">{m['flows.runAsRoleHint']()}</span>
 </div>

 <label class="flex items-center gap-2 cursor-pointer">
 <input type="checkbox" class="checkbox checkbox-sm checkbox-primary" bind:checked={isActive} />
 <span class="text-sm">{m['flows.activeImmediately']()}</span>
 </label>

 {#if formError}
 <p class="text-error text-sm">{formError}</p>
 {/if}
 </div>

 <div class="modal-action">
 <button class="btn btn-ghost" onclick={() => (showModal = false)}>{m['common.cancel']()}</button>
 <button class="btn btn-primary" onclick={createFlow} disabled={saving || !name}>
 {#if saving}<LoaderCircle size={16} class="animate-spin" />{/if}
 {m['flows.create']()}
 </button>
 </div>
 </div>
 <div
 class="modal-backdrop"
 role="button"
 tabindex="0"
 aria-label={m['common.close']()}
 onclick={() => (showModal = false)}
 onkeydown={(e) => { if (e.key === 'Escape') showModal = false; }}
 ></div>
 </div>
{/if}

<ConfirmModal
 open={confirmState.open}
 title={confirmState.title}
 message={confirmState.message}
 confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
 onconfirm={confirmState.onconfirm}
 oncancel={() => (confirmState.open = false)}
/>
