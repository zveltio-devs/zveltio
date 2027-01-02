<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { fmtDateTime } from '#lib/stores/format.svelte.js';
import {
  BellOff,
  Check,
  CheckCheck,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  Trash2,
} from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import Pagination from '#lib/components/common/Pagination.svelte';

interface Notification {
  id: string;
  type: string;
  title: string;
  message: string;
  /** Where the notification points: a path of this site, or an http(s) address (the engine drops the rest). */
  action_url: string | null;
  is_read: boolean;
  created_at: string;
}

const LIMIT = 20;

let notifications = $state<Notification[]>([]);
// Both numbers cover the whole inbox, not the page on screen.
let stats = $state({ total: 0, unread: 0 });
let page = $state(1);
let loading = $state(true);
let loadError = $state('');
let busy = $state(false);
let unreadOnly = $state(false);
let confirmClear = $state(false);

const shownTotal = $derived(unreadOnly ? stats.unread : stats.total);

onMount(load);

let loadSeq = 0;
async function load() {
  const seq = ++loadSeq;
  loading = true;
  try {
    const data = await api.get<{ notifications: Notification[]; stats: typeof stats }>(
      `/api/notifications?limit=${LIMIT}&page=${page}${unreadOnly ? '&unread_only=true' : ''}`,
    );
    if (seq !== loadSeq) return;
    // The last row of the last page was deleted or read: show the page before.
    if (data.notifications.length === 0 && page > 1) {
      page -= 1;
      return load();
    }
    notifications = data.notifications;
    stats = data.stats;
    loadError = '';
  } catch (err) {
    if (seq !== loadSeq) return;
    notifications = [];
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
  } finally {
    if (seq === loadSeq) loading = false;
  }
}

/** Runs a change, says why when it is refused, and reads the inbox again. */
async function change(run: () => Promise<unknown>) {
  busy = true;
  try {
    await run();
    await load();
  } catch (err) {
    // Not silent: the row must not look read or gone when the server refused.
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
  } finally {
    busy = false;
  }
}

const markRead = (id: string) => change(() => api.patch(`/api/notifications/${id}/read`, {}));
const markAllRead = () => change(() => api.post('/api/notifications/mark-all-read', {}));
const remove = (id: string) => change(() => api.delete(`/api/notifications/${id}`));
const clearRead = () => change(() => api.delete('/api/notifications/clear-all'));

function typeClass(type: string): string {
  switch (type) {
    case 'error':
      return 'text-error';
    case 'warning':
      return 'text-warning';
    case 'success':
      return 'text-success';
    default:
      return 'text-info';
  }
}

function typeIcon(type: string): string {
  switch (type) {
    case 'error':
      return '✗';
    case 'warning':
      return '⚠';
    case 'success':
      return '✓';
    default:
      return 'ℹ';
  }
}
</script>

<div class="space-y-6">
  <PageHeader title={m['nav.notifications']()} subtitle={m['notif.unreadCount']({ count: stats.unread })}>
    <div class="flex flex-wrap items-center gap-2">
      <label class="flex items-center gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          class="checkbox checkbox-sm"
          bind:checked={unreadOnly}
          onchange={() => { page = 1; load(); }}
        />
        {m['notif.unreadOnly']()}
      </label>
      <button type="button" class="btn btn-ghost btn-sm" onclick={load} disabled={loading} aria-label={m['common.refresh']()} title={m['common.refresh']()}>
        <RefreshCw size={15} />
      </button>
      {#if stats.unread > 0}
        <button type="button" class="btn btn-outline btn-sm" onclick={markAllRead} disabled={busy}>
          <CheckCheck size={14} />
          {m['notif.markAllRead']()}
        </button>
      {/if}
      {#if stats.total > stats.unread}
        <button type="button" class="btn btn-ghost btn-sm" onclick={() => (confirmClear = true)} disabled={busy}>
          <Trash2 size={14} />
          {m['notif.clearRead']()}
        </button>
      {/if}
    </div>
  </PageHeader>

  {#if loading && notifications.length === 0}
    <div class="flex justify-center py-16"><LoaderCircle size={32} class="animate-spin text-primary" /></div>
  {:else if loadError}
    <div role="alert" class="alert alert-error">
      <span>{loadError}</span>
      <button type="button" class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
    </div>
  {:else if notifications.length === 0}
    <div class="text-center py-16 text-base-content/65">
      {#if unreadOnly}
        <CheckCheck size={48} class="mx-auto mb-3" />
        <p class="text-sm">{m['notif.allCaughtUp']()}</p>
      {:else}
        <BellOff size={48} class="mx-auto mb-3" />
        <p class="text-sm">{m['notif.empty']()}</p>
      {/if}
    </div>
  {:else}
    <ul class="space-y-2">
      {#each notifications as notif (notif.id)}
        <li class="card bg-base-100 {notif.is_read ? '' : 'border-l-4 border-primary'}">
          <div class="card-body py-3 px-4">
            <div class="flex items-start gap-3">
              <span class="w-6 text-center text-lg {typeClass(notif.type)} mt-0.5 font-bold shrink-0" aria-hidden="true">
                {typeIcon(notif.type)}
              </span>
              <div class="flex-1 min-w-0">
                <p class="font-medium text-sm break-words {notif.is_read ? 'text-base-content/70' : ''}">{notif.title}</p>
                <p class="text-sm text-base-content/65 mt-0.5 break-words">{notif.message}</p>
                <div class="flex flex-wrap items-center gap-3 mt-1 text-xs text-base-content/65">
                  <span>{fmtDateTime(notif.created_at)}</span>
                  {#if notif.action_url}
                    {const external = $derived(!notif.action_url?.startsWith('/'))}
                    <a
                      class="link link-primary inline-flex items-center gap-1"
                      href={notif.action_url}
                      target={external ? '_blank' : undefined}
                      rel={external ? 'noopener noreferrer' : undefined}
                      onclick={() => { if (!notif.is_read) void markRead(notif.id); }}
                    >
                      {m['common.open']()}
                      {#if external}<ExternalLink size={12} />{/if}
                    </a>
                  {/if}
                </div>
              </div>
              <div class="flex gap-1 shrink-0">
                {#if !notif.is_read}
                  <button type="button" class="btn btn-ghost btn-xs btn-square" onclick={() => markRead(notif.id)} disabled={busy} aria-label={m['portal.markRead']()} title={m['portal.markRead']()}>
                    <Check size={14} />
                  </button>
                {/if}
                <button type="button" class="btn btn-ghost btn-xs btn-square text-error" onclick={() => remove(notif.id)} disabled={busy} aria-label={m['common.delete']()} title={m['common.delete']()}>
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          </div>
        </li>
      {/each}
    </ul>
    <Pagination total={shownTotal} {page} limit={LIMIT} onchange={(p) => { page = p; load(); }} />
  {/if}
</div>

<ConfirmModal
  open={confirmClear}
  title={m['notif.clearRead']()}
  message={m['notif.clearReadMsg']({ count: stats.total - stats.unread })}
  confirmLabel={m['common.delete']()}
  onconfirm={() => { confirmClear = false; void clearRead(); }}
  oncancel={() => (confirmClear = false)}
/>
