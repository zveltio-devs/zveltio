<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { ClipboardList, X } from '@lucide/svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import Pagination from '#lib/components/common/Pagination.svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';
import { api } from '#lib/api.js';
import { EVENT_TYPES, eventLabel } from '#lib/utils/audit-events.js';
// The shared formatter, which honours the instance's locale, timezone and
// date_format. `toLocaleString()` used the browser's, so the audit log was the
// one screen that disagreed with every other timestamp in the Studio.
import { fmtDateTime, instantOf } from '#lib/stores/format.svelte.js';

/** What the audit log records: sign-ins, settings, permissions, owner overrides. */
interface AuditEvent {
  id: string;
  event_type: string;
  user_id: string | null;
  user_email: string | null;
  resource_type: string | null;
  resource_id: string | null;
  metadata: unknown;
  ip: string | null;
  created_at: string;
}
/** One write to one record. */
interface Revision {
  id: string;
  collection: string;
  record_id: string;
  action: 'create' | 'update' | 'delete';
  user_id: string | null;
  user_email: string | null;
  created_at: string;
  /** The record after the write; before it, for a delete. */
  data: unknown;
  /** The fields an update sent, with their new values. */
  delta: Record<string, unknown> | null;
}

let tab = $state<'events' | 'records'>('events');
let events = $state<AuditEvent[]>([]);
let revisions = $state<Revision[]>([]);
let loadError = $state('');
let loading = $state(true);
let page = $state(1);
let total = $state(0);
const limit = 25;

let filterUser = $state<{ id: string; label: string } | null>(null);
let filterType = $state('');
let filterReads = $state(false);
let filterFrom = $state('');
let filterTo = $state('');
let filterCollection = $state('');
let filterAction = $state('');
let expandedId = $state<string | null>(null);

const filtered = $derived(
  !!filterUser ||
    (tab === 'events'
      ? !!(filterType || filterFrom || filterTo)
      : !!(filterCollection || filterAction)),
);
const shown = $derived(tab === 'events' ? events.length : revisions.length);

onMount(() => load());

// The newest load wins: switching tabs leaves the other one's request out.
let seq = 0;
async function load() {
  const mine = ++seq;
  loading = true;
  expandedId = null;
  const params = new URLSearchParams({ limit: String(limit), page: String(page) });
  const set = (key: string, value: string) => value && params.set(key, value);
  if (filterUser) params.set('user_id', filterUser.id);

  try {
    // Typed helper, not `api.fetch(...).then(r => r.json())`: that shape never
    // looked at the status, so a refusal parsed into an empty list and this
    // screen — the audit log — reported that nothing had happened. A rejected
    // fetch was worse: no catch and no finally left the spinner up for good.
    if (tab === 'events') {
      set('event_type', filterType);
      if (!filterReads) params.set('reads', '0');
      // The tenant's day, as instants: a bare date is a UTC day to the engine.
      if (filterFrom) params.set('from', instantOf(`${filterFrom}T00:00:00`) ?? '');
      if (filterTo) params.set('to', instantOf(`${filterTo}T23:59:59.999`) ?? '');
      const res = await api.get<{ audit: AuditEvent[] }>(`/api/admin/audit?${params}`);
      if (mine !== seq) return;
      events = res.audit ?? [];
      // The endpoint sends no total: a full page means there may be another.
      total = (page - 1) * limit + events.length + (events.length === limit ? 1 : 0);
    } else {
      set('collection', filterCollection.trim());
      set('action', filterAction);
      const res = await api.get<{ revisions: Revision[]; pagination: { total: number } }>(
        `/api/revisions?${params}`,
      );
      if (mine !== seq) return;
      revisions = res.revisions ?? [];
      total = res.pagination.total;
    }
    loadError = '';
  } catch (err) {
    if (mine !== seq) return;
    events = [];
    revisions = [];
    total = 0;
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    if (mine === seq) loading = false;
  }
}

function applyFilters() {
  page = 1;
  load();
}

function show(next: typeof tab) {
  if (tab === next) return;
  tab = next;
  applyFilters();
}

function clearFilters() {
  filterUser = null;
  filterType = filterFrom = filterTo = filterCollection = filterAction = '';
  applyFilters();
}

const ACTIONS = {
  create: { label: m['audit.event.recordCreated'], badge: 'badge-success' },
  update: { label: m['audit.event.recordUpdated'], badge: 'badge-info' },
  delete: { label: m['audit.event.recordDeleted'], badge: 'badge-error' },
};

const toggle = (id: string) => (expandedId = expandedId === id ? null : id);
const json = (v: unknown) => JSON.stringify(v, null, 2);
</script>

{#snippet who(row: { user_id: string | null; user_email: string | null })}
  {#if row.user_id}
    {const label = $derived(row.user_email ?? `${row.user_id.slice(0, 8)}…`)}
    <button
      type="button"
      class="link link-hover text-left"
      title={m['audit.onlyThisUser']()}
      onclick={(e) => {
        e.stopPropagation();
        filterUser = { id: row.user_id!, label };
        applyFilters();
      }}
    >{label}</button>
  {:else}
    {m['audit.systemActor']()}
  {/if}
{/snippet}

{#snippet details(title: string, value: unknown)}
  <div class="min-w-0">
    <p class="text-xs font-semibold mb-1 text-base-content/65">{title}</p>
    <pre class="text-xs bg-base-200 p-2 rounded overflow-auto max-h-48">{json(value)}</pre>
  </div>
{/snippet}

{#snippet expander(id: string)}
  <button
    type="button"
    class="btn btn-ghost btn-xs"
    aria-expanded={expandedId === id}
    aria-label={m['audit.details']()}
    onclick={(e) => {
      e.stopPropagation();
      toggle(id);
    }}
  >{expandedId === id ? '▲' : '▼'}</button>
{/snippet}

<div class="space-y-4">
  <PageHeader title={m['nav.auditLog']()} subtitle={m['audit.subtitle']()} />

  <div role="tablist" class="tabs tabs-border">
    <button role="tab" class="tab {tab === 'events' ? 'tab-active' : ''}" aria-selected={tab === 'events'} onclick={() => show('events')}>
      {m['audit.tab.events']()}
    </button>
    <button role="tab" class="tab {tab === 'records' ? 'tab-active' : ''}" aria-selected={tab === 'records'} onclick={() => show('records')}>
      {m['audit.tab.records']()}
    </button>
  </div>

  <div class="flex gap-2 flex-wrap items-center">
    {#if tab === 'events'}
      <select class="select select-sm w-auto" aria-label={m['common.col.event']()} bind:value={filterType} onchange={applyFilters}>
        <option value="">{m['audit.allEvents']()}</option>
        {#each EVENT_TYPES as type (type)}<option value={type}>{eventLabel(type)}</option>{/each}
      </select>
      <label class="flex items-center gap-2 text-xs">
        <input type="checkbox" class="checkbox checkbox-xs" bind:checked={filterReads} onchange={applyFilters} />
        {m['audit.showReads']()}
      </label>
      <label class="flex items-center gap-1 text-xs">
        {m['audit.from']()}
        <input type="date" class="input input-sm w-auto" bind:value={filterFrom} onchange={applyFilters} />
      </label>
      <label class="flex items-center gap-1 text-xs">
        {m['audit.to']()}
        <input type="date" class="input input-sm w-auto" bind:value={filterTo} onchange={applyFilters} />
      </label>
    {:else}
      <input
        type="text"
        class="input input-sm w-44"
        aria-label={m['common.col.collection']()}
        placeholder={m['audit.collectionPlaceholder']()}
        bind:value={filterCollection}
        onchange={applyFilters}
      />
      <select class="select select-sm w-auto" aria-label={m['audit.operation']()} bind:value={filterAction} onchange={applyFilters}>
        <option value="">{m['common.filter.all']()}</option>
        {#each Object.entries(ACTIONS) as [action, a] (action)}<option value={action}>{a.label()}</option>{/each}
      </select>
    {/if}
    {#if filterUser}
      <button
        type="button"
        class="btn btn-sm btn-outline gap-1"
        aria-label={`${m['common.remove']()}: ${filterUser.label}`}
        onclick={() => {
          filterUser = null;
          applyFilters();
        }}
      >{filterUser.label} <X size={12} /></button>
    {/if}
    {#if filtered}
      <button class="btn btn-ghost btn-sm" onclick={clearFilters}>{m['common.clear']()}</button>
    {/if}
  </div>

  {#if loading}
    <PageSpinner />
  {:else if loadError}
    <div role="alert" class="alert alert-error">
      <span>{loadError}</span>
      <button class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
    </div>
  {:else if shown === 0}
    <div class="card bg-base-100 text-center py-16">
      <ClipboardList size={40} class="mx-auto text-base-content/55 mb-3" />
      <p class="text-base-content/65">{m['audit.noEntries']()}</p>
    </div>
  {:else}
    <div class="card bg-base-100">
      <div class="overflow-x-auto">
        <table class="table table-sm">
          {#if tab === 'events'}
            <thead>
              <tr>
                <th>{m['common.col.time']()}</th>
                <th>{m['common.col.event']()}</th>
                <th>{m['common.col.user']()}</th>
                <th>{m['common.col.resource']()}</th>
                <th>IP</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each events as ev (ev.id)}
                <tr class="cursor-pointer hover" onclick={() => toggle(ev.id)}>
                  <td class="text-xs font-mono whitespace-nowrap">{fmtDateTime(ev.created_at)}</td>
                  <td class="text-sm" title={ev.event_type}>{eventLabel(ev.event_type)}</td>
                  <td class="text-xs">{@render who(ev)}</td>
                  <td class="text-xs text-base-content/70 max-w-72 truncate" title={ev.resource_id ?? ''}>
                    {ev.resource_type ?? '—'} <span class="font-mono">{ev.resource_id ?? ''}</span>
                  </td>
                  <td class="text-xs font-mono text-base-content/65">{ev.ip ?? '—'}</td>
                  <td>{@render expander(ev.id)}</td>
                </tr>
                {#if expandedId === ev.id}
                  <tr class="bg-base-300">
                    <td colspan="6" class="p-4">{@render details(ev.event_type, ev.metadata)}</td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          {:else}
            <thead>
              <tr>
                <th>{m['common.col.time']()}</th>
                <th>{m['common.col.collection']()}</th>
                <th>{m['audit.recordId']()}</th>
                <th>{m['audit.operation']()}</th>
                <th>{m['audit.changedFields']()}</th>
                <th>{m['common.col.user']()}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each revisions as rev (rev.id)}
                <tr class="cursor-pointer hover" onclick={() => toggle(rev.id)}>
                  <td class="text-xs font-mono whitespace-nowrap">{fmtDateTime(rev.created_at)}</td>
                  <td><code class="text-xs">{rev.collection}</code></td>
                  <td><code class="text-xs text-base-content/65" title={rev.record_id}>{rev.record_id.slice(0, 8)}…</code></td>
                  <td>
                    <span class="badge badge-sm whitespace-nowrap {ACTIONS[rev.action]?.badge ?? 'badge-ghost'}">
                      {ACTIONS[rev.action]?.label() ?? rev.action}
                    </span>
                  </td>
                  <td class="text-xs text-base-content/70">{Object.keys(rev.delta ?? {}).join(', ') || '—'}</td>
                  <td class="text-xs">{@render who(rev)}</td>
                  <td>{@render expander(rev.id)}</td>
                </tr>
                {#if expandedId === rev.id}
                  <tr class="bg-base-300">
                    <td colspan="7" class="p-4">
                      <div class="grid md:grid-cols-2 gap-4">
                        {#if rev.delta}{@render details(m['audit.changedFields'](), rev.delta)}{/if}
                        {@render details(rev.action === 'delete' ? m['audit.before']() : m['audit.after'](), rev.data)}
                      </div>
                    </td>
                  </tr>
                {/if}
              {/each}
            </tbody>
          {/if}
        </table>
      </div>
    </div>

    <Pagination {total} {page} {limit} onchange={(p) => { page = p; load(); }} />
  {/if}
</div>
