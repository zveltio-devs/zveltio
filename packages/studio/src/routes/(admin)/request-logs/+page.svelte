<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { fmtTime } from '#lib/stores/format.svelte.js';
import { onMount } from 'svelte';
import { page as current } from '$app/state';
import { api } from '#lib/api.js';
import { Activity } from '@lucide/svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';

interface LogEntry {
  id: number;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  user_id: string | null;
  user_email?: string | null;
  ip: string | null;
  user_agent: string | null;
  created_at: string;
  request_id: string | null;
}
interface FunctionRun {
  id: string;
  function: string;
  status: number;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
}

let logs = $state<LogEntry[]>([]);
let total = $state(0);
let loading = $state(true);
let loadError = $state('');
let page = $state(1);
const limit = 100;

// Filters
let filterPath = $state('');
let filterStatus = $state('');
let filterMethod = $state('');
// The `traceId` of an error, or the X-Request-Id of an answer.
let filterId = $state(current.url.searchParams.get('request') ?? '');
let runs = $state<FunctionRun[]>([]);

async function load() {
  loading = true;
  try {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (filterPath) params.set('path', filterPath);
    if (filterStatus) params.set('status', filterStatus);
    if (filterMethod) params.set('method', filterMethod);
    const id = filterId.trim();
    if (id) params.set('request_id', id);
    const [res, ran] = await Promise.all([
      api.get<{ logs: LogEntry[]; total: number }>(`/api/admin/logs?${params}`),
      id
        ? api.get<{ function_runs: FunctionRun[] }>(
            `/api/admin/logs/function-runs?request_id=${encodeURIComponent(id)}`,
          )
        : { function_runs: [] },
    ]);
    logs = res.logs;
    runs = ran.function_runs;
    total = res.total;
    loadError = '';
  } catch (err) {
    // "No requests logged yet" used to be what a 403 or a 500 looked like.
    logs = [];
    runs = [];
    total = 0;
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    loading = false;
  }
}

onMount(load);

function statusColor(status: number) {
  if (status < 300) return 'badge-success';
  if (status < 400) return 'badge-info';
  if (status < 500) return 'badge-warning';
  return 'badge-error';
}

function methodColor(method: string) {
  const map: Record<string, string> = {
    GET: 'badge-info',
    POST: 'badge-success',
    PATCH: 'badge-warning',
    PUT: 'badge-warning',
    DELETE: 'badge-error',
  };
  return map[method] ?? 'badge-ghost';
}

function show(id: string) {
  filterId = id;
  applyFilters();
}

function applyFilters() {
  page = 1;
  load();
}
</script>

<div class="p-6">
  <div class="flex items-center gap-3 mb-6">
    <Activity class="w-6 h-6 text-primary" />
    <div>
      <h1 class="text-2xl font-bold">{m['rlog.title']()}</h1>
      <p class="text-base-content/65 text-sm">{m['rlog.subtitle']()}</p>
    </div>
  </div>

  <!-- Filters -->
  <div class="flex flex-wrap gap-3 mb-4">
    <input
      class="input input-bordered input-sm w-56"
      placeholder={m['rlog.filterPath']()}
      bind:value={filterPath}
      onkeydown={(e) => e.key === 'Enter' && applyFilters()}
    />
    <input
      class="input input-bordered input-sm w-80 font-mono text-xs"
      placeholder={m['rlog.requestId']()}
      aria-label={m['rlog.requestId']()}
      bind:value={filterId}
      onkeydown={(e) => e.key === 'Enter' && applyFilters()}
    />
    <select class="select select-bordered select-sm" aria-label={m['rlog.allMethods']()} bind:value={filterMethod} onchange={applyFilters}>
      <option value="">{m['rlog.allMethods']()}</option>
      <!-- `as method`, not `as m`: `m` is the message catalogue imported at the
           top of this file, and an each-block binding shadows it for the whole
           block. Nothing in this one calls a message, which is the only reason
           it did not throw — the same shape crashed the tenants page. -->
      {#each ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as method}
        <option value={method}>{method}</option>
      {/each}
    </select>
    <select class="select select-bordered select-sm" aria-label={m['common.filter.allStatuses']()} bind:value={filterStatus} onchange={applyFilters}>
      <option value="">{m['common.filter.allStatuses']()}</option>
      {#each ['200', '201', '400', '401', '403', '404', '500'] as s}
        <option value={s}>{s}</option>
      {/each}
    </select>
    <button class="btn btn-sm btn-primary" onclick={applyFilters}>{m['rlog.apply']()}</button>
    <span class="ml-auto text-sm text-base-content/65 self-center">{m['rlog.totalCount']({ count: total.toLocaleString() })}</span>
  </div>

  {#if loading}
    <PageSpinner size={24} />
  {:else if loadError}
    <div role="alert" class="alert alert-error">
      <span>{loadError}</span>
      <button class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
    </div>
  {:else if logs.length === 0}
    <div class="text-center py-16 text-base-content/65">
      <Activity class="w-10 h-10 mx-auto mb-3 opacity-30" />
      <p>{m['rlog.empty']()}</p>
    </div>
  {:else}
    <div class="overflow-x-auto rounded-xl border border-base-300">
      <table class="table table-sm table-zebra w-full">
        <thead>
          <tr>
            <th>{m['rlog.colTime']()}</th>
            <th>{m['flowEdit.method']()}</th>
            <th>{m['rlog.colPath']()}</th>
            <th>{m['common.col.status']()}</th>
            <th>{m['rlog.colDuration']()}</th>
            <th>{m['common.col.user']()}</th>
            <th>IP</th>
            <th>{m['rlog.requestId']()}</th>
          </tr>
        </thead>
        <tbody>
          {#each logs as log}
            <tr>
              <td class="font-mono text-xs whitespace-nowrap">{fmtTime(log.created_at)}</td>
              <td><span class="badge badge-xs {methodColor(log.method)}">{log.method}</span></td>
              <td class="font-mono text-xs max-w-xs truncate" title={log.path}>{log.path}</td>
              <td><span class="badge badge-xs {statusColor(log.status)}">{log.status}</span></td>
              <td class="text-xs {log.duration_ms > 500 ? 'text-warning font-bold' : ''}">{log.duration_ms}ms</td>
              <td class="text-xs truncate max-w-48" title={log.user_id ?? ''}>{log.user_email ?? (log.user_id ? `${log.user_id.slice(0, 8)}…` : '—')}</td>
              <td class="font-mono text-xs">{log.ip ?? '—'}</td>
              <td class="font-mono text-xs">
                {#if log.request_id}
                  <button class="link link-hover" title={log.request_id} onclick={() => show(log.request_id!)}>{log.request_id.slice(0, 8)}…</button>
                {:else}—{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    {#if runs.length > 0}
      <h2 class="font-semibold mt-6 mb-2">{m['rlog.functionRuns']()}</h2>
      <ul class="space-y-1">
        {#each runs as run (run.id)}
          <li class="flex flex-wrap items-center gap-2 text-xs">
            <span class="badge badge-xs {statusColor(run.status)}">{run.status}</span>
            <span class="font-mono">{run.function}</span>
            <span class="text-base-content/65">{run.duration_ms ?? '—'}ms</span>
            {#if run.error}<span class="text-error break-words min-w-0">{run.error}</span>{/if}
          </li>
        {/each}
      </ul>
    {/if}

    <!-- Pagination -->
    {#if total > limit}
      <div class="flex justify-center gap-2 mt-4">
        <button class="btn btn-sm" onclick={() => { page--; load(); }} disabled={page === 1}>←</button>
        <span class="btn btn-sm btn-ghost no-animation">{m['common.pageOf']({ page, total: Math.ceil(total / limit) })}</span>
        <button class="btn btn-sm" onclick={() => { page++; load(); }} disabled={page >= Math.ceil(total / limit)}>→</button>
      </div>
    {/if}
  {/if}
</div>
