<script lang="ts">
import { resolve } from '$app/paths';
/**
 * Edge functions: list, edit source, method, time limit, network access and
 * variables, save, test-run, delete. The engine's `/api/edge-functions` (tenant admins);
 * a saved function is served at `/api/fn/:name`.
 */
import { LoaderCircle, Play, Plus, Save, Trash2 } from '@lucide/svelte';
import { onMount } from 'svelte';
import { beforeNavigate } from '$app/navigation';
import { api } from '#lib/api.js';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import { m } from '#lib/i18n.svelte.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

const API = '/api/edge-functions';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ANY'];
/** What the runner calls (subprocess-runner.ts): a declared `handler`, no `export`. */
const STARTER = `async function handler(request, env) {
  return { status: 200, body: { message: "Hello", input: request.body } };
}
`;
/** What the route accepts for a name. */
const NAME = /^[a-z0-9-]+$/;

type FnMeta = { id: string; name: string; is_active?: boolean };
type FnFull = FnMeta & {
  code?: string | null;
  egress?: string[] | null;
  path?: string;
  http_method?: string;
  timeout_ms?: number;
  env_vars?: Record<string, string>;
};
type Log = {
  id: string;
  status: number;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
  request_id: string | null;
};
type RunResult = {
  ok: boolean;
  response?: { status?: number; body?: unknown };
  error?: string;
  logs?: string[];
  duration_ms?: number;
};

/**
 * What the function may reach: its `egress`. Saving it is the approval, so the
 * three answers are spelled out rather than folded into an empty field. Every
 * function runs on the extension runner in production (ADR 0058 d2), where the
 * engine performs its fetch, held to the list; undeclared and `none` reach
 * nothing there.
 */
type EgressMode = 'undeclared' | 'none' | 'hosts';

/** The variable by which the engine knows a function that asks nobody to sign in. */
const PUBLIC_VAR = 'ZVELTIO_PUBLIC';

let list = $state<FnMeta[]>([]);
let activeId = $state<string | null>(null);
let name = $state('');
let path = $state('');
let code = $state('');
let isActive = $state(true);
let method = $state('POST');
let timeoutMs = $state(30000);
let egressMode = $state<EgressMode>('undeclared');
let egressHosts = $state('');
let vars = $state<{ name: string; value: string }[]>([]);
let isPublic = $state(false);
let showValues = $state(false);
/** The form as last loaded or saved. */
let stored = $state('');

let invokeBody = $state('{}');
let result = $state<RunResult | null>(null);
let logs = $state<Log[]>([]);
let loading = $state(true);
let saving = $state(false);
let invoking = $state(false);

let creating = $state(false);
let newName = $state('');
let createError = $state('');
let confirmDelete = $state(false);

const egressList = $derived(egressHosts.split(/[\s,]+/).filter(Boolean));
/** A row left empty is no variable. */
const filled = $derived(
  vars.map((v) => ({ ...v, name: v.name.trim() })).filter((v) => v.name || v.value),
);
/** A variable without a name, or named as another one, would be lost in the object it is saved in. */
const badVars = $derived(
  filled.some((v) => !v.name || v.name === PUBLIC_VAR) ||
    new Set(filled.map((v) => v.name)).size < filled.length,
);
const payload = $derived({
  code,
  is_active: isActive,
  http_method: method,
  timeout_ms: timeoutMs,
  egress: egressMode === 'undeclared' ? null : egressMode === 'none' ? [] : egressList,
  env_vars: Object.fromEntries([
    ...filled.map((v) => [v.name, v.value]),
    ...(isPublic ? [[PUBLIC_VAR, 'true']] : []),
  ]) as Record<string, string>,
});
const dirty = $derived(!!activeId && (badVars || JSON.stringify(payload) !== stored));

const fail = (err: unknown, fallback: string) =>
  toast.error(err instanceof Error && err.message ? err.message : fallback);

onMount(loadList);

beforeNavigate((nav) => {
  if (!mayLeave()) nav.cancel();
});

/** The code lives only in this form until Save. */
const mayLeave = () => !dirty || confirm(m['edgeFn.unsavedConfirm']());

async function loadList(): Promise<void> {
  loading = true;
  try {
    list = (await api.get<{ functions: FnMeta[] }>(API)).functions;
  } catch (err) {
    fail(err, m['common.loadFailed']());
    list = [];
  } finally {
    loading = false;
  }
}

async function loadLogs(id: string): Promise<void> {
  const found = await api
    .get<{ logs?: Log[] }>(`${API}/${id}/logs`)
    .then((r) => r.logs ?? [])
    .catch(() => []);
  if (id === activeId) logs = found;
}

async function openFn(id: string): Promise<void> {
  if (id === activeId || !mayLeave()) return;
  try {
    const fn = (await api.get<{ function: FnFull }>(`${API}/${id}`)).function;
    // Only now: a failed fetch must not leave another function's code and
    // egress in the form under this id, where Save would write them.
    activeId = id;
    name = fn.name;
    path = fn.path ?? '';
    isActive = fn.is_active !== false;
    code = fn.code ?? '';
    method = fn.http_method ?? 'POST';
    timeoutMs = fn.timeout_ms ?? 30000;
    egressMode = fn.egress == null ? 'undeclared' : fn.egress.length ? 'hosts' : 'none';
    egressHosts = (fn.egress ?? []).join(', ');
    const { [PUBLIC_VAR]: open, ...env } = fn.env_vars ?? {};
    isPublic = open === 'true';
    vars = Object.entries(env).map(([k, value]) => ({ name: k, value }));
    showValues = false;
    stored = JSON.stringify(payload);
    result = null;
    logs = [];
    void loadLogs(id);
  } catch (err) {
    fail(err, m['common.loadFailed']());
  }
}

async function createFn(): Promise<void> {
  if (!NAME.test(newName)) return;
  createError = '';
  try {
    const r = await api.post<{ function: FnFull }>(API, {
      name: newName,
      code: STARTER,
    });
    creating = false;
    newName = '';
    await loadList();
    await openFn(r.function.id);
  } catch (err) {
    createError = err instanceof Error ? err.message : m['common.somethingWrong']();
  }
}

async function save(): Promise<void> {
  if (!activeId || saving || badVars) return;
  saving = true;
  const sent = JSON.stringify(payload);
  try {
    await api.patch(`${API}/${activeId}`, payload);
    stored = sent;
    toast.success(m['common.saved']());
    await loadList();
  } catch (err) {
    fail(err, m['common.saveFailed']());
  } finally {
    saving = false;
  }
}

async function remove(): Promise<void> {
  confirmDelete = false;
  if (!activeId) return;
  try {
    await api.delete(`${API}/${activeId}`);
    activeId = null;
    await loadList();
  } catch (err) {
    fail(err, m['common.deleteFailed']());
  }
}

async function run(): Promise<void> {
  if (!activeId || invoking) return;
  let body: unknown;
  try {
    body = invokeBody.trim() ? JSON.parse(invokeBody) : {};
  } catch {
    toast.error(m['edgeFn.bodyNotJson']());
    return;
  }
  invoking = true;
  const id = activeId;
  try {
    result = (await api.post<{ result: RunResult }>(`${API}/${id}/invoke`, body)).result;
    await loadLogs(id);
  } catch (err) {
    fail(err, m['common.somethingWrong']());
  } finally {
    invoking = false;
  }
}

const shown = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));
</script>

<svelte:head><title>{m['edgeFn.title']()}</title></svelte:head>

<PageHeader title={m['edgeFn.title']()} count={list.length || undefined}>
  <button type="button" class="btn btn-primary btn-sm gap-1" onclick={() => (creating = true)}>
    <Plus size={14} /> {m['edgeFn.newFunction']()}
  </button>
</PageHeader>

<div class="flex flex-col lg:flex-row border border-base-300 rounded-xl overflow-hidden bg-base-100">
  <aside class="w-full lg:w-56 shrink-0 border-b lg:border-b-0 lg:border-r border-base-300 bg-base-200/40 max-h-48 lg:max-h-none overflow-y-auto">
    {#if loading && list.length === 0}
      <div class="p-3"><LoaderCircle size={16} class="animate-spin" /></div>
    {:else if list.length === 0}
      <p class="p-3 text-sm text-base-content/65">{m['edgeFn.noFunctions']()}</p>
    {:else}
      <ul class="menu menu-sm p-1 w-full">
        {#each list as fn (fn.id)}
          <li>
            <button type="button" class={activeId === fn.id ? 'menu-active' : ''} onclick={() => openFn(fn.id)}>
              <span class="truncate font-mono text-xs">{fn.name}</span>
              {#if fn.is_active === false}
                <span class="badge badge-ghost badge-xs">{m['edgeFn.inactive']()}</span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </aside>

  <section class="flex-1 min-w-0">
    {#if !activeId}
      <p class="p-12 text-center text-sm text-base-content/65">{m['edgeFn.selectOrCreate']()}</p>
    {:else}
      <header class="px-3 py-2 border-b border-base-300 flex flex-wrap gap-2 items-center">
        <div class="flex-1 min-w-48">
          <p class="font-semibold text-sm">{name}</p>
          <p class="font-mono text-xs text-base-content/65 break-all">{path}</p>
        </div>
        <label class="flex items-center gap-2 text-sm">
          <input type="checkbox" class="toggle toggle-sm" bind:checked={isActive} /> {m['common.col.active']()}
        </label>
        <button type="button" class="btn btn-primary btn-sm gap-1" disabled={saving || !dirty || badVars} onclick={save}>
          <Save size={14} /> {m['common.save']()}
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm text-error"
          onclick={() => (confirmDelete = true)}
          aria-label={m['edgeFn.deleteTitle']()}
        >
          <Trash2 size={14} />
        </button>
      </header>

      <div class="px-3 py-3 border-b border-base-300 grid gap-3 sm:grid-cols-3">
        <div class="form-control">
          <label class="label" for="fn-method"><span class="label-text">{m['edgeFn.httpMethod']()}</span></label>
          <select id="fn-method" class="select select-sm w-full" bind:value={method}>
            {#each METHODS as x (x)}
              <option value={x}>{x === 'ANY' ? m['edgeFn.anyMethod']() : x}</option>
            {/each}
          </select>
        </div>
        <div class="form-control">
          <label class="label" for="fn-timeout"><span class="label-text">{m['edgeFn.timeout']()}</span></label>
          <input id="fn-timeout" type="number" min="100" max="300000" step="100" class="input input-sm w-full" bind:value={timeoutMs} />
        </div>
        <div class="form-control">
          <label class="label" for="fn-network"><span class="label-text">{m['edgeFn.network']()}</span></label>
          <select id="fn-network" class="select select-sm w-full" bind:value={egressMode}>
            <option value="undeclared">{m['edgeFn.netUndeclared']()}</option>
            <option value="none">{m['edgeFn.netNone']()}</option>
            <option value="hosts">{m['edgeFn.netHosts']()}</option>
          </select>
        </div>
        {#if egressMode === 'hosts'}
          <input
            class="input input-sm font-mono w-full sm:col-span-3"
            placeholder="api.stripe.com, hooks.slack.com:8443"
            aria-label={m['edgeFn.netHosts']()}
            bind:value={egressHosts}
          />
        {/if}
        <p class="text-xs text-base-content/65 sm:col-span-3" role="status">
          {egressMode === 'undeclared'
            ? m['edgeFn.netUndeclaredHint']()
            : egressMode === 'none' || egressList.length === 0
              ? m['edgeFn.netNoneHint']()
              : m['edgeFn.netHostsHint']({ hosts: egressList.join(', ') })}
        </p>
      </div>

      <div class="px-3 py-3 border-b border-base-300 space-y-2">
        <label class="flex items-center gap-2 text-sm">
          <input type="checkbox" class="toggle toggle-sm toggle-warning" bind:checked={isPublic} /> {m['edgeFn.public']()}
        </label>
        {#if isPublic}<p class="text-xs text-warning-content bg-warning/30 rounded px-2 py-1">{m['edgeFn.publicHint']()}</p>{/if}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <h2 class="text-sm font-semibold">{m['edgeFn.vars']()}</h2>
          {#if vars.length}
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="checkbox checkbox-xs" bind:checked={showValues} /> {m['edgeFn.varShow']()}
            </label>
          {/if}
        </div>
        <p class="text-xs text-base-content/65">{m['edgeFn.varsHint']()}</p>
        {#each vars as v, i (v)}
          <div class="flex gap-2">
            <input class="input input-sm font-mono flex-1 min-w-0" placeholder="API_KEY" spellcheck="false" aria-label={m['edgeFn.varName']()} bind:value={v.name} />
            <input
              type={showValues ? 'text' : 'password'}
              autocomplete="off"
              class="input input-sm font-mono flex-1 min-w-0"
              aria-label={m['edgeFn.varValue']({ name: v.name })}
              bind:value={v.value}
            />
            <button type="button" class="btn btn-ghost btn-sm" aria-label={`${m['common.remove']()} ${v.name}`} onclick={() => vars.splice(i, 1)}>
              <Trash2 size={14} />
            </button>
          </div>
        {/each}
        {#if badVars}<p class="text-xs text-error" role="alert">{m['edgeFn.varNames']()}</p>{/if}
        <button type="button" class="btn btn-ghost btn-xs gap-1" onclick={() => vars.push({ name: '', value: '' })}>
          <Plus size={12} /> {m['edgeFn.varAdd']()}
        </button>
      </div>

      <textarea
        class="textarea rounded-none border-0 border-b border-base-300 font-mono text-xs w-full min-h-80"
        spellcheck="false"
        aria-label={m['edgeFn.code']()}
        bind:value={code}
      ></textarea>

      <div class="grid lg:grid-cols-2">
        <div class="p-3 lg:border-r border-base-300 space-y-2">
          <label class="text-sm font-semibold" for="fn-body">{m['edgeFn.requestBody']()}</label>
          <textarea id="fn-body" class="textarea textarea-sm font-mono w-full min-h-24" spellcheck="false" bind:value={invokeBody}></textarea>
          <button
            type="button"
            class="btn btn-sm gap-1"
            disabled={invoking || dirty}
            onclick={run}
          >
            {#if invoking}<LoaderCircle size={14} class="animate-spin" />{:else}<Play size={14} />{/if}
            {m['edgeFn.testInvoke']()}
          </button>
          {#if dirty}
            <p class="text-xs text-base-content/65">{m['edgeFn.saveFirst']()}</p>
          {/if}
        </div>
        <div class="p-3 space-y-2 border-t lg:border-t-0 border-base-300 min-w-0">
          <h2 class="text-sm font-semibold">{m['edgeFn.response']()}</h2>
          {#if result}
            <p class="flex items-center gap-2 text-xs">
              <span class="badge badge-sm {result.ok ? 'badge-success' : 'badge-error'}">
                {result.ok ? (result.response?.status ?? 200) : m['common.failed']()}
              </span>
              {#if result.duration_ms != null}<span class="text-base-content/65">{result.duration_ms} ms</span>{/if}
            </p>
            {#if result.error}<p class="text-xs text-error break-words">{result.error}</p>{/if}
            {#if result.response?.body != null}
              <pre class="text-xs font-mono overflow-auto max-h-60 whitespace-pre-wrap">{shown(result.response.body)}</pre>
            {/if}
            {#if result.logs?.length}
              <h3 class="text-xs font-semibold">{m['edgeFn.consoleLogs']()}</h3>
              <pre class="text-xs font-mono overflow-auto max-h-40 whitespace-pre-wrap">{result.logs.join('\n')}</pre>
            {/if}
          {/if}
          {#if logs.length > 0}
            <h3 class="text-xs font-semibold pt-2">{m['edgeFn.recentRuns']()}</h3>
            <ul class="text-xs space-y-1">
              {#each logs.slice(0, 10) as log (log.id)}
                <li class="flex flex-wrap items-center gap-2">
                  <span class="badge badge-xs {log.error || log.status >= 400 ? 'badge-error' : 'badge-success'}">{log.status}</span>
                  <span class="text-base-content/65">{fmtDateTime(log.created_at)}</span>
                  {#if log.request_id}
                    <a class="link link-hover font-mono" href={`${resolve(`request-logs`)}?request=${log.request_id}`} title={m['rlog.requestId']()}>{log.request_id.slice(0, 8)}…</a>
                  {/if}
                  {#if log.error}<span class="text-error break-words min-w-0">{log.error}</span>{/if}
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      </div>
    {/if}
  </section>
</div>

{#if creating}
  <Modal bind:open={creating} title={m['edgeFn.newEdgeFunction']()} onSubmit={createFn}>
    <div class="form-control">
      <label class="label" for="fn-name"><span class="label-text">{m['edgeFn.nameUrlSafe']()}</span></label>
      <input id="fn-name" class="input font-mono w-full" bind:value={newName} placeholder="my-function" />
      <p class="text-xs text-base-content/65 mt-1">{m['edgeFn.nameHint']()}</p>
      {#if NAME.test(newName)}
        <p class="text-xs text-base-content/65 mt-1">{m['edgeFn.mountedAt']({ path: newName })}</p>
      {/if}
    </div>
    {#if createError}<p class="text-sm text-error mt-2" role="alert">{createError}</p>{/if}
    <div class="modal-action">
      <button type="button" class="btn btn-ghost" onclick={() => (creating = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary" disabled={!NAME.test(newName)}>{m['common.create']()}</button>
    </div>
  </Modal>
{/if}

<ConfirmModal
  open={confirmDelete}
  title={m['edgeFn.deleteTitle']()}
  message={m['edgeFn.deleteNamed']({ name, path })}
  confirmLabel={m['common.delete']()}
  onconfirm={remove}
  oncancel={() => (confirmDelete = false)}
/>
