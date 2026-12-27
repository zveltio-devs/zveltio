<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
import { collectionLabel } from '#lib/components/collections/field-helpers.js';
import { onMount } from 'svelte';
import { beforeNavigate } from '$app/navigation';
import { page } from '$app/state';
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { api, collectionsApi, heldRoles } from '#lib/api.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import {
  ArrowLeft,
  Save,
  Plus,
  Trash2,
  GripVertical,
  ChevronDown,
  LoaderCircle,
  Mail,
  Webhook,
  GitBranch,
  Play,
  Bell,
  Code,
  FileDown,
  RefreshCw,
  X,
  FilePlus,
  FilePen,
  FileX,
  Zap,
} from '@lucide/svelte';
import TriggerFields, {
  TRIGGER_LABELS,
  type Trigger,
  triggerBody,
  triggerReady,
} from '../TriggerFields.svelte';
import type { CollectionSummary } from '#lib/components/collections/types.js';
import WriteStepFields, { WRITE_STEPS } from './WriteStepFields.svelte';
import { type Branch, branchOf, gatesOf, withBranch, withLaterBranches } from './flow-branches.js';

// Only types the engine runs (EXECUTABLE_STEP_TYPES, flow-executor.ts); it
// refuses any other at save. `run_script` is not offered: only an instance
// admin may save one. A flow that has one keeps it.
const STEP_TYPES = [
  { value: 'send_email', label: m['flowEdit.typeEmail'], icon: Mail },
  { value: 'send_notification', label: m['flowEdit.typeNotification'], icon: Bell },
  { value: 'export_collection', label: m['flowEdit.typeExport'], icon: FileDown },
  { value: 'create_record', label: m['flowEdit.typeCreateRecord'], icon: FilePlus },
  { value: 'update_record', label: m['flowEdit.typeUpdateRecord'], icon: FilePen },
  { value: 'delete_record', label: m['flowEdit.typeDeleteRecord'], icon: FileX },
  { value: 'run_action', label: m['flowEdit.typeAction'], icon: Zap },
  { value: 'webhook', label: m['flowEdit.typeWebhook'], icon: Webhook },
  { value: 'condition', label: m['flowEdit.typeCondition'], icon: GitBranch },
] as const;

type StepType = (typeof STEP_TYPES)[number]['value'] | 'run_script';

const stepTypeLabel = (type: string) =>
  type === 'run_script'
    ? m['flowEdit.typeScript']()
    : (STEP_TYPES.find((s) => s.value === type)?.label() ?? type);

interface Step {
  id: string;
  name: string;
  type: StepType;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  config: Record<string, any>;
  on_error?: 'stop' | 'continue';
  order: number;
}

interface Run {
  id: string;
  status: string;
  error: string | null;
  started_at: string;
  finished_at?: string | null;
}

/** One run in full: what started it, and what its last step answered. */
interface RunDetail {
  trigger_data: unknown;
  output: unknown;
}

interface Flow {
  id: string;
  name: string;
  description: string | null;
  trigger_type: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  trigger_config: Record<string, any>;
  is_active: boolean;
  /** ADR 0004: the role it runs as; null once that role was deleted. */
  run_as_role: string | null;
  steps: Step[];
}

let flowId = $derived(page.params.id ?? '');
let flow = $state<Flow | null>(null);
let trigger = $state<Trigger>({ type: 'manual' });
let collections = $state<CollectionSummary[]>([]);
let runs = $state<Run[]>([]);
let starting = $state(false);
let loading = $state(true);
let saving = $state(false);
let saveError = $state('');
/** The roles this editor holds, plus the flow's own: what it may be saved to run as. */
let roles = $state<string[]>([]);
let roleOptions = $derived(
  flow?.run_as_role && !roles.includes(flow.run_as_role) ? [flow.run_as_role, ...roles] : roles,
);

/**
 * Everything on this screen is edited in memory and only reaches the engine on
 * Save: renaming the flow, adding, configuring, reordering or deleting steps.
 * Leaving without saving threw all of it away without a word — and the Back
 * button sits in the toolbar, two centimetres from the one that would have
 * kept it.
 */
let dirty = $state(false);
// Counts edits, so a Save only marks clean the work its snapshot carried.
let edits = 0;
function touch() {
  dirty = true;
  edits++;
}

beforeNavigate((nav) => {
  if (!dirty) return;
  if (!confirm(m['flowEdit.unsavedConfirm']())) nav.cancel();
});

let selectedStep = $state<Step | null>(null);
let showAddStep = $state(false);
let dragIdx = $state<number | null>(null);
let dragOverIdx = $state<number | null>(null);

onMount(() => {
  loadFlow();
  loadRuns();
  collectionsApi
    .list()
    .then((r) => (collections = r.collections ?? []))
    .catch(() => (collections = []));
  heldRoles()
    .then((r) => (roles = r))
    .catch(() => (roles = []));
});

async function loadFlow() {
  loading = true;
  try {
    const data = await api.get<{ flow: Flow }>(`/api/flows/${flowId}`);
    flow = data.flow;
    if (flow && !flow.steps) flow.steps = [];
    trigger = { type: data.flow.trigger_type, ...data.flow.trigger_config };
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['flowEdit.loadFailed']());
  } finally {
    loading = false;
  }
}

async function loadRuns() {
  try {
    runs = (await api.get<{ runs?: Run[] }>(`/api/flows/${flowId}/runs`)).runs ?? [];
    // A run read while it was still going has more to say now.
    details = {};
  } catch {
    runs = [];
  }
}

async function runNow() {
  starting = true;
  try {
    await api.post(`/api/flows/${flowId}/run`, {});
    toast.success(m['flows.started']());
    // The engine answers before the run ends; most end well within this.
    await new Promise((r) => setTimeout(r, 1000));
    await loadRuns();
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['common.unexpectedError']());
  } finally {
    starting = false;
  }
}

let details = $state<Record<string, RunDetail>>({});

async function openRun(id: string) {
  if (details[id]) return;
  try {
    const { run } = await api.get<{ run: RunDetail }>(`/api/flows/runs/${id}`);
    details[id] = run;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['common.loadFailed']());
  }
}

/** The output without the scripts' logs, which the engine stores inside it. */
function resultOf(output: unknown): unknown {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  const { _step_logs: _, ...rest } = output as Record<string, unknown>;
  return rest;
}

/** Each script's lines under the step's name; a step deleted since keeps its id. */
function logsOf(output: unknown): Array<[string, unknown]> {
  const logs = (output as { _step_logs?: Record<string, unknown> } | null)?._step_logs;
  return Object.entries(logs ?? {}).map(([id, lines]) => [
    flow?.steps.find((s) => s.id === id)?.name ?? id,
    lines,
  ]);
}

function isEmpty(value: unknown): boolean {
  return value == null || (typeof value === 'object' && Object.keys(value).length === 0);
}

function took(run: Run): string {
  if (!run.finished_at) return '';
  const ms = new Date(run.finished_at).getTime() - new Date(run.started_at).getTime();
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

function runLabel(status: string): string {
  if (status === 'success') return m['flowEdit.runSuccess']();
  if (status === 'failed') return m['common.failed']();
  if (status === 'running') return m['flowEdit.runRunning']();
  return status;
}

async function saveFlow() {
  if (!flow) return;
  saving = true;
  saveError = '';
  const sent = edits;
  try {
    await api.patch(`/api/flows/${flow.id}`, {
      name: flow.name,
      description: flow.description ?? '',
      trigger: triggerBody(trigger),
      steps: withLaterBranches(flow.steps),
      ...(flow.run_as_role ? { run_as_role: flow.run_as_role } : {}),
    });
    if (edits === sent) dirty = false;
    flow.trigger_type = trigger.type;
    toast.success(m['common.saved']());
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    saveError = e.message;
  } finally {
    saving = false;
  }
}

function addStep(type: StepType) {
  if (!flow) return;
  const newStep: Step = {
    id: crypto.randomUUID(),
    name: stepTypeLabel(type),
    type,
    config: {},
    order: flow.steps.length,
  };
  flow.steps = [...flow.steps, newStep];
  selectedStep = newStep;
  touch();
  showAddStep = false;
}

function deleteStep(id: string) {
  if (!flow) return;
  if (selectedStep?.id === id) selectedStep = null;
  flow.steps = flow.steps.filter((s) => s.id !== id).map((s, i) => ({ ...s, order: i }));
  touch();
}

function selectStep(step: Step) {
  selectedStep = selectedStep?.id === step.id ? null : step;
}

function stepIcon(type: string) {
  return STEP_TYPES.find((s) => s.value === type)?.icon ?? Code;
}

// Drag reorder helpers
function onDragStart(i: number) {
  dragIdx = i;
}
function onDragOver(i: number) {
  dragOverIdx = i;
}
function onDrop() {
  if (!flow || dragIdx === null || dragOverIdx === null || dragIdx === dragOverIdx) {
    dragIdx = null;
    dragOverIdx = null;
    return;
  }
  const steps = [...flow.steps];
  const [moved] = steps.splice(dragIdx, 1);
  steps.splice(dragOverIdx, 0, moved);
  flow.steps = steps.map((s, i) => ({ ...s, order: i }));
  if (selectedStep) {
    selectedStep = flow.steps.find((s) => s.id === selectedStep?.id) ?? null;
  }
  dragIdx = null;
  dragOverIdx = null;
  touch();
}

/**
 * Reordering was drag-and-drop only, which is no order at all for anyone on a
 * keyboard. Alt+Arrow moves the focused step; the card is already focusable.
 */
function moveStep(i: number, delta: number) {
  if (!flow) return;
  const to = i + delta;
  if (to < 0 || to >= flow.steps.length) return;
  const steps = [...flow.steps];
  const [moved] = steps.splice(i, 1);
  steps.splice(to, 0, moved);
  flow.steps = steps.map((s, idx) => ({ ...s, order: idx }));
  touch();
}

function updateStepConfig(key: string, value: unknown) {
  if (selectedStep) updateStep({ config: { ...selectedStep.config, [key]: value } });
}

/** The steps after the selected one: those a condition can put in a branch. */
const laterSteps = $derived.by(() => {
  const steps = flow?.steps ?? [];
  const at = steps.findIndex((s) => s.id === selectedStep?.id);
  return at < 0 ? [] : steps.slice(at + 1);
});
const branching = $derived(laterSteps.some((s) => branchOf(selectedStep!, s.id) !== 'always'));

function updateStep(patch: Partial<Pick<Step, 'name' | 'on_error' | 'config'>>) {
  if (!selectedStep || !flow) return;
  selectedStep = { ...selectedStep, ...patch };
  flow.steps = flow.steps.map((s) => (s.id === selectedStep!.id ? selectedStep! : s));
  touch();
}
</script>

<div class="flex flex-col h-full min-h-screen">
  <!-- Toolbar -->
  <div class="flex flex-wrap items-center gap-3 px-4 py-3 bg-base-200 border-b border-base-300 shrink-0">
    <button class="btn btn-ghost btn-sm gap-1" onclick={() => goto(resolve(`flows`))}>
      <ArrowLeft size={16} /> {m['flowEdit.backToFlows']()}
    </button>
    <div class="divider divider-horizontal m-0 h-6"></div>
    {#if flow}
      <input
        class="input input-sm font-semibold flex-1 max-w-xs bg-transparent border-transparent hover:border-base-300 focus:border-primary"
        aria-label={m['common.col.name']()}
        bind:value={flow.name}
        oninput={touch}
      />
      <span class="badge badge-sm {flow.is_active ? 'badge-success' : 'badge-ghost'}">
        {flow.is_active ? m['common.col.active']() : m['flowEdit.paused']()}
      </span>
    {/if}
    <div class="flex-1"></div>
    {#if saveError}
      <span class="text-error text-xs" role="alert">{saveError}</span>
    {/if}
    <button
      class="btn btn-ghost btn-sm gap-1"
      onclick={runNow}
      disabled={starting || dirty || !flow}
      title={dirty ? m['flowEdit.saveFirst']() : undefined}
    >
      {#if starting}<LoaderCircle size={15} class="animate-spin" />{:else}<Play size={15} />{/if}
      {m['flows.runNow']()}
    </button>
    <button
      class="btn btn-primary btn-sm gap-1"
      onclick={saveFlow}
      disabled={saving || !flow?.name.trim() || !triggerReady(trigger)}
    >
      {#if saving}<LoaderCircle size={15} class="animate-spin" />{:else}<Save size={15} />{/if}
      {m['common.save']()}
    </button>
  </div>

  {#if loading}
    <div class="flex justify-center items-center flex-1 py-24">
      <LoaderCircle size={36} class="animate-spin text-primary" />
    </div>
  {:else if flow}
    <div class="flex flex-col lg:flex-row flex-1 lg:overflow-hidden">

      <!-- Left sidebar: flow meta -->
      <aside class="w-full lg:w-64 shrink-0 border-b lg:border-b-0 lg:border-r border-base-300 bg-base-100 p-4 space-y-4 overflow-y-auto">
        <div>
          <p class="text-xs font-semibold text-base-content/65 uppercase tracking-wide mb-2">{m['flowEdit.flow']()}</p>
          <div class="form-control">
            <label class="label py-0" for="sidebar-flow-name"><span class="label-text text-xs">{m['common.col.name']()}</span></label>
            <input id="sidebar-flow-name" class="input input-xs w-full" bind:value={flow.name} oninput={touch} />
          </div>
          <div class="form-control mt-2">
            <label class="label py-0" for="sidebar-flow-desc"><span class="label-text text-xs">{m['common.col.description']()}</span></label>
            <textarea id="sidebar-flow-desc" class="textarea textarea-xs w-full resize-none" rows="2" bind:value={flow.description} oninput={touch}></textarea>
          </div>
        </div>
        <div>
          <TriggerFields bind:trigger {collections} onedit={touch} />
        </div>
        <div class="form-control">
          <label class="label py-0" for="sidebar-flow-role"><span class="label-text text-xs">{m['flows.runAsRole']()}</span></label>
          <select id="sidebar-flow-role" class="select select-xs w-full" bind:value={flow.run_as_role} onchange={touch}>
            {#if !flow.run_as_role}<option value={null} disabled>—</option>{/if}
            {#each roleOptions as role (role)}<option value={role}>{role}</option>{/each}
          </select>
          <p class="text-xs text-base-content/65 mt-1">{m['flows.runAsRoleHint']()}</p>
        </div>
        <div>
          <p class="text-xs font-semibold text-base-content/65 uppercase tracking-wide mb-1">{m['flowEdit.steps']()}</p>
          <p class="text-sm">{m['flowEdit.stepCount']({ count: flow.steps.length })}</p>
        </div>
      </aside>

      <!-- Center: step list canvas -->
      <main class="flex-1 overflow-y-auto p-6 bg-base-50">
        <div class="max-w-md mx-auto space-y-2">

          <!-- Trigger node -->
          <div class="card bg-primary/10 border border-primary/30">
            <div class="card-body p-3 flex-row items-center gap-3">
              <Play size={18} class="text-primary shrink-0" />
              <div class="flex-1 min-w-0">
                <p class="text-xs font-semibold text-primary uppercase tracking-wide">{m['flowEdit.trigger']()}</p>
                <p class="text-sm font-medium truncate">{TRIGGER_LABELS[trigger.type]?.() ?? trigger.type}</p>
              </div>
            </div>
          </div>

          {#if flow.steps.length > 0}
            <!-- Connector -->
            <div class="flex justify-center"><div class="w-0.5 h-4 bg-base-300"></div></div>
          {/if}

          <!-- Steps -->
          {#each flow.steps as step, i}
            {const StepIcon = $derived(stepIcon(step.type))}
            <!-- Connector between steps -->
            {#if i > 0}
              <div class="flex justify-center"><div class="w-0.5 h-3 bg-base-300"></div></div>
            {/if}

            <div
              class="card border transition-[border-color,background-color] cursor-pointer
                {selectedStep?.id === step.id ? 'border-primary bg-primary/5' : 'bg-base-200 border-base-300 hover:border-base-400'}
                {dragOverIdx === i ? 'scale-105' : ''}"
              role="button"
              tabindex="0"
              draggable="true"
              ondragstart={() => onDragStart(i)}
              ondragover={(e) => { e.preventDefault(); onDragOver(i); }}
              ondrop={onDrop}
              onclick={() => selectStep(step)}
              onkeydown={(e) => {
                if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                  e.preventDefault();
                  moveStep(i, e.key === 'ArrowUp' ? -1 : 1);
                } else if (e.key === 'Enter') {
                  selectStep(step);
                }
              }}
              aria-label={m['flowEdit.stepAria']({ name: step.name, position: i + 1 })}
            >
              <div class="card-body p-3 flex-row items-center gap-3">
                <GripVertical size={14} class="text-base-content/55 shrink-0 cursor-grab" />
                <StepIcon size={16} class="shrink-0 {selectedStep?.id === step.id ? 'text-primary' : 'text-base-content/65'}" />
                <div class="flex-1 min-w-0">
                  <p class="text-sm font-medium truncate">{step.name}</p>
                  <p class="text-xs text-base-content/65">{stepTypeLabel(step.type)}</p>
                  {#each gatesOf(flow.steps, i) as gate, g (g)}
                    <p class="text-xs text-primary flex items-center gap-1">
                      <GitBranch size={11} class="shrink-0" />
                      <span class="truncate">{gate.branch === 'true'
                        ? m['flowEdit.branchWhenTrue']({ name: gate.name })
                        : m['flowEdit.branchWhenFalse']({ name: gate.name })}</span>
                    </p>
                  {/each}
                </div>
                <span class="text-xs text-base-content/55 shrink-0">#{i + 1}</span>
                <button
                  class="btn btn-ghost btn-xs text-error shrink-0"
                  title={m['flowEdit.deleteStep']()}
                  aria-label="{m['flowEdit.deleteStep']()}: {step.name}"
                  onclick={(e) => { e.stopPropagation(); deleteStep(step.id); }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          {/each}

          <!-- Add step -->
          <div class="flex justify-center pt-2">
            <div class="relative">
              <button class="btn btn-dashed btn-sm gap-1 border-2 border-dashed" onclick={() => (showAddStep = !showAddStep)}>
                <Plus size={14} /> {m['flowEdit.addStep']()} <ChevronDown size={12} />
              </button>
              {#if showAddStep}
                <div class="absolute top-full mt-1 left-0 z-10 bg-base-100 border border-base-300 rounded-lg shadow-lg p-1 min-w-45">
                  {#each STEP_TYPES as st}
                    {const StIcon = $derived(st.icon)}
                    <button
                      class="w-full flex items-center gap-2 px-3 py-2 text-sm hover:bg-base-200 rounded text-left"
                      onclick={() => addStep(st.value)}
                    >
                      <StIcon size={14} class="text-base-content/65" />
                      {st.label()}
                    </button>
                  {/each}
                </div>
              {/if}
            </div>
          </div>

          {#snippet runPart(title: string, value: unknown)}
            <div>
              <p class="font-medium">{title}</p>
              {#if isEmpty(value)}
                <p class="text-base-content/65">{m['flowEdit.runNothing']()}</p>
              {:else}
                <pre class="max-h-64 overflow-auto rounded bg-base-200 p-2 whitespace-pre-wrap break-words">{Array.isArray(value) && value.every((v) => typeof v === 'string') ? value.join('\n') : JSON.stringify(value, null, 2)}</pre>
              {/if}
            </div>
          {/snippet}

          {#snippet runDetail(run: Run, d: RunDetail | undefined)}
            {#if d}
              <div class="mt-2 space-y-2 text-xs">
                {@render runPart(m['flowEdit.runInput'](), d.trigger_data)}
                {#if run.status !== 'failed' || !isEmpty(d.output)}
                  {@render runPart(m['flowEdit.runOutput'](), resultOf(d.output))}
                {/if}
                {#each logsOf(d.output) as [step, lines], i (i)}
                  {@render runPart(m['flowEdit.runLogs']({ step }), lines)}
                {/each}
              </div>
            {/if}
          {/snippet}

          <!-- Runs -->
          <section class="pt-6">
            <div class="flex items-center justify-between mb-2">
              <h2 class="text-sm font-semibold">{m['flowEdit.runs']()}</h2>
              <button class="btn btn-ghost btn-xs gap-1" onclick={loadRuns}>
                <RefreshCw size={12} /> {m['common.refresh']()}
              </button>
            </div>
            {#if runs.length === 0}
              <p class="text-sm text-base-content/65">{m['flowEdit.noRuns']()}</p>
            {:else}
              <ul class="space-y-2">
                {#each runs as run (run.id)}
                  <li class="text-sm">
                    <details ontoggle={(e) => { if (e.currentTarget.open) void openRun(run.id); }}>
                    <summary class="cursor-pointer">
                      <span
                        class="badge badge-sm {run.status === 'success'
                          ? 'badge-success'
                          : run.status === 'failed'
                            ? 'badge-error'
                            : 'badge-ghost'}">{runLabel(run.status)}</span>
                      <span class="text-base-content/65">{fmtDateTime(run.started_at)}</span>
                      <span class="text-xs text-base-content/65">{took(run)}</span>
                    </summary>
                    {@render runDetail(run, details[run.id])}
                    </details>
                    {#if run.error}
                      <p class="mt-1 text-xs text-error break-words">{run.error}</p>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
          </section>
        </div>
      </main>

      <!-- Right panel: step config -->
      {#if selectedStep}
        <aside class="w-full lg:w-80 shrink-0 border-t lg:border-t-0 lg:border-l border-base-300 bg-base-100 p-4 overflow-y-auto">
          <div class="flex items-center justify-between mb-4">
            <p class="font-semibold text-sm">{m['flowEdit.stepConfig']()}</p>
            <button class="btn btn-ghost btn-xs" onclick={() => (selectedStep = null)} aria-label={m['common.close']()}><X size={14} /></button>
          </div>

          <div class="space-y-3">
            <div class="form-control">
              <label class="label py-0" for="step-name"><span class="label-text text-xs">{m['flowEdit.stepName']()}</span></label>
              <input
                id="step-name"
                class="input input-sm w-full"
                value={selectedStep.name}
                oninput={(e) => updateStep({ name: (e.target as HTMLInputElement).value })}
              />
            </div>

            <div class="form-control">
              <p class="label py-0"><span class="label-text text-xs">{m['common.col.type']()}</span></p>
              <span class="badge badge-outline">{stepTypeLabel(selectedStep.type)}</span>
            </div>

            <!-- Type-specific config fields -->
            {#if selectedStep.type === 'send_email'}
              <div class="form-control">
                <label class="label py-0" for="step-to"><span class="label-text text-xs">{m['common.col.to']()}</span></label>
                <input
                  id="step-to"
                  class="input input-sm w-full"
                  placeholder="&#123;&#123;trigger.record.email&#125;&#125;"
                  value={selectedStep.config.to ?? ''}
                  oninput={(e) => updateStepConfig('to', (e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-control">
                <label class="label py-0" for="step-from"><span class="label-text text-xs">{m['flowEdit.emailFrom']()}</span></label>
                <input
                  id="step-from"
                  class="input input-sm w-full"
                  placeholder="shop@example.com"
                  aria-describedby="step-from-hint"
                  value={selectedStep.config.from ?? ''}
                  oninput={(e) => updateStepConfig('from', (e.target as HTMLInputElement).value || undefined)}
                />
                <p id="step-from-hint" class="text-xs text-base-content/65 mt-1">{m['flowEdit.emailFromHint']()}</p>
              </div>
              <div class="form-control">
                <label class="label py-0" for="step-subject"><span class="label-text text-xs">{m['common.col.subject']()}</span></label>
                <input
                  id="step-subject"
                  class="input input-sm w-full"
                  placeholder={m['flowEdit.welcomePh']()}
                  value={selectedStep.config.subject ?? ''}
                  oninput={(e) => updateStepConfig('subject', (e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-control">
                <label class="label py-0" for="step-email-body"><span class="label-text text-xs">{m['flowEdit.body']()}</span></label>
                <textarea
                  id="step-email-body"
                  class="textarea textarea-sm w-full resize-none"
                  rows="4"
                  placeholder={m['flowEdit.emailBodyPh']({ token: '{{trigger.record.name}}' })}
                  value={selectedStep.config.body ?? ''}
                  oninput={(e) => updateStepConfig('body', (e.target as HTMLTextAreaElement).value)}
                ></textarea>
              </div>

            {:else if selectedStep.type === 'condition'}
              <div class="form-control">
                <label class="label py-0" for="step-expression"><span class="label-text text-xs">{m['flowEdit.conditionExpr']()}</span></label>
                <input
                  id="step-expression"
                  class="input input-sm w-full font-mono"
                  placeholder="trigger.record.status == 'active'"
                  value={selectedStep.config.expression ?? ''}
                  oninput={(e) => updateStepConfig('expression', (e.target as HTMLInputElement).value)}
                />
              </div>
              {const condition = $derived(selectedStep)}
              <fieldset class="space-y-2">
                <legend class="text-xs font-semibold">{m['flowEdit.branches']()}</legend>
                {#each laterSteps as later (later.id)}
                  <div class="form-control">
                    <label class="label py-0" for="step-branch-{later.id}"><span class="label-text text-xs truncate">{later.name}</span></label>
                    <select
                      id="step-branch-{later.id}"
                      class="select select-sm w-full"
                      value={branchOf(condition, later.id)}
                      onchange={(e) => updateStep({ config: withBranch(condition, later.id, e.currentTarget.value as Branch) })}
                    >
                      <option value="always">{m['flowEdit.branchAlways']()}</option>
                      <option value="true">{m['flowEdit.branchTrue']()}</option>
                      <option value="false">{m['flowEdit.branchFalse']()}</option>
                    </select>
                  </div>
                {/each}
                <p class="text-xs text-base-content/65" role="status">
                  {branching ? m['flowEdit.branchGoesOn']() : m['flowEdit.branchEnds']()}
                  {#if laterSteps.length === 0}{m['flowEdit.branchNone']()}{/if}
                </p>
              </fieldset>

            {:else if selectedStep.type === 'webhook'}
              <div class="form-control">
                <label class="label py-0" for="step-webhook-url"><span class="label-text text-xs">{m['flowEdit.webhookUrl']()}</span></label>
                <input
                  id="step-webhook-url"
                  class="input input-sm w-full font-mono"
                  placeholder="https://hooks.example.com/..."
                  value={selectedStep.config.url ?? ''}
                  oninput={(e) => updateStepConfig('url', (e.target as HTMLInputElement).value)}
                />
              </div>

            {:else if WRITE_STEPS.includes(selectedStep.type)}
              {#key selectedStep.id}
                <WriteStepFields
                  type={selectedStep.type}
                  config={selectedStep.config}
                  {collections}
                  onedit={(config) => updateStep({ config })}
                />
              {/key}

            {:else if selectedStep.type === 'send_notification'}
              <div class="form-control">
                <label class="label py-0" for="step-notif-role"><span class="label-text text-xs">{m['common.col.role']()} *</span></label>
                <input
                  id="step-notif-role"
                  class="input input-sm w-full"
                  list="step-notif-roles"
                  value={selectedStep.config.role ?? ''}
                  oninput={(e) => updateStepConfig('role', e.currentTarget.value || undefined)}
                />
              </div>
              <datalist id="step-notif-roles">
                {#each roles as role (role)}<option value={role}></option>{/each}
              </datalist>
              <div class="form-control">
                <label class="label py-0" for="step-notif-title"><span class="label-text text-xs">{m['common.col.title']()} *</span></label>
                <input
                  id="step-notif-title"
                  class="input input-sm w-full"
                  value={selectedStep.config.title ?? ''}
                  oninput={(e) => updateStepConfig('title', e.currentTarget.value || undefined)}
                />
              </div>
              <div class="form-control">
                <label class="label py-0" for="step-notif-message"><span class="label-text text-xs">{m['common.col.message']()}</span></label>
                <textarea
                  id="step-notif-message"
                  class="textarea textarea-sm w-full resize-none"
                  rows="3"
                  value={selectedStep.config.message ?? ''}
                  oninput={(e) => updateStepConfig('message', e.currentTarget.value)}
                ></textarea>
              </div>

            {:else if selectedStep.type === 'export_collection'}
              <div class="form-control">
                <label class="label py-0" for="step-export-collection"><span class="label-text text-xs">{m['common.col.collection']()} *</span></label>
                <select
                  id="step-export-collection"
                  class="select select-sm w-full"
                  value={selectedStep.config.collection ?? ''}
                  onchange={(e) => updateStepConfig('collection', e.currentTarget.value)}
                >
                  <option value="" disabled>{m['common.selectCollection']()}</option>
                  {#each collections as c (c.name)}
                    <option value={c.name}>{collectionLabel(c, i18n.locale)}</option>
                  {/each}
                </select>
              </div>
              <div class="form-control">
                <label class="label py-0" for="step-export-to"><span class="label-text text-xs">{m['flowEdit.exportTo']()}</span></label>
                <input
                  id="step-export-to"
                  class="input input-sm w-full"
                  type="email"
                  value={selectedStep.config.email_to ?? ''}
                  oninput={(e) => updateStepConfig('email_to', e.currentTarget.value || undefined)}
                />
              </div>
            {/if}

            {#if selectedStep.type !== 'condition'}
              <div class="form-control">
                <label class="label py-0" for="step-on-error"><span class="label-text text-xs">{m['flowEdit.onError']()}</span></label>
                <select
                  id="step-on-error"
                  class="select select-sm w-full"
                  value={selectedStep.on_error ?? 'stop'}
                  onchange={(e) => updateStep({ on_error: e.currentTarget.value as Step['on_error'] })}
                >
                  <option value="stop">{m['flowEdit.onErrorStop']()}</option>
                  <option value="continue">{m['flowEdit.onErrorContinue']()}</option>
                </select>
              </div>
            {/if}

            <!-- Raw config JSON (advanced) -->
            <details class="mt-2">
              <summary class="text-xs text-base-content/65 cursor-pointer">{m['flowEdit.advancedRaw']()}</summary>
              <pre class="mt-2 text-xs bg-base-300 p-2 rounded overflow-auto max-h-40">{JSON.stringify(selectedStep.config, null, 2)}</pre>
            </details>
          </div>
        </aside>
      {/if}
    </div>
  {/if}
</div>
