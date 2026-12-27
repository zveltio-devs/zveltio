<script lang="ts">
import {
  Check,
  CheckCheck,
  CircleCheck,
  CircleX,
  ExternalLink,
  Info,
  Trash2,
  TriangleAlert,
} from '@lucide/svelte';
import type { AppNotification } from '@zveltio/sdk';
import { dateTimeText } from '@zveltio/ui/dates';
import EmptyState from '@zveltio/ui/EmptyState.svelte';
import PageHeader from '@zveltio/ui/PageHeader.svelte';
import Pagination from '@zveltio/ui/Pagination.svelte';
import { toast } from '@zveltio/ui/toast';
import { goto, invalidate } from '$app/navigation';
import { i18n, m } from '#lib/i18n.svelte.js';
import { inbox } from '#lib/stores/inbox.svelte.js';
import { client } from '#lib/zveltio.js';
import type { PageData } from './$types';

/** What the person was told: by a flow, an extension or an administrator. */
let { data }: { data: PageData } = $props();
const dates = $derived({ ...data.dates, locale: i18n.locale });
const shown = $derived(data.unreadOnly ? data.stats.unread : data.stats.total);
const pages = $derived(Math.max(1, Math.ceil(shown / data.limit)));
let busy = $state(false);

const address = (page: number, unreadOnly = data.unreadOnly) => {
  const qs = new URLSearchParams();
  if (unreadOnly) qs.set('unread', '1');
  if (page > 1) qs.set('page', String(page));
  return `/app/notifications${qs.size > 0 ? `?${qs}` : ''}`;
};

$effect(() => {
  inbox.unread = data.stats.unread;
});
// The last row of the last page was read or deleted: the page before it.
$effect(() => {
  if (data.page > pages) void goto(address(pages), { replace: true });
});

/** Runs a change, says why when it is refused, and reads the inbox again. */
async function change(run: () => Promise<unknown>) {
  busy = true;
  try {
    await run();
    await invalidate('app:notifications');
  } catch (err) {
    toast.show(err instanceof Error ? err.message : m['common.saveFailed'](), 'error');
  } finally {
    busy = false;
  }
}

const LOOKS = {
  error: { Icon: CircleX, tone: 'text-error' },
  warning: { Icon: TriangleAlert, tone: 'text-warning' },
  success: { Icon: CircleCheck, tone: 'text-success' },
  info: { Icon: Info, tone: 'text-info' },
};
const look = (n: AppNotification) => LOOKS[n.type as keyof typeof LOOKS] ?? LOOKS.info;
</script>

<svelte:head><title>{m['app.notifications']()}</title></svelte:head>

<div class="space-y-6">
  <PageHeader title={m['app.notifications']()}>
    {#snippet actions()}
      <label class="flex items-center gap-2 text-sm cursor-pointer">
        <input
          type="checkbox"
          class="checkbox checkbox-sm"
          checked={data.unreadOnly}
          onchange={(e) => goto(address(1, e.currentTarget.checked), { reset: false })}
        />
        {m['notifications.unread_only']()}
      </label>
      {#if data.stats.unread > 0}
        <button
          type="button"
          class="btn btn-outline btn-sm"
          disabled={busy}
          onclick={() => change(client.notifications.markAllRead)}
        >
          <CheckCheck size={14} />
          {m['notifications.mark_all_read']()}
        </button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if data.notifications.length === 0}
    <EmptyState title={data.unreadOnly ? m['notifications.all_read']() : m['notifications.empty']()} />
  {:else}
    <ul class="space-y-2">
      {#each data.notifications as n (n.id)}
        {const { Icon, tone } = $derived(look(n))}
        {const external = $derived(!n.action_url?.startsWith('/'))}
        <li class={['card bg-base-100 shadow-sm', { 'border-l-4 border-primary': !n.is_read }]}>
          <div class="card-body flex-row items-start gap-3 px-4 py-3">
            <Icon size={18} class="mt-0.5 shrink-0 {tone}" aria-hidden="true" />
            <div class="min-w-0 flex-1">
              <p class={['text-sm break-words', n.is_read ? 'text-base-content/70' : 'font-semibold']}>
                {n.title}
                {#if !n.is_read}<span class="sr-only">({m['notifications.unread']()})</span>{/if}
              </p>
              {#if n.message}
                <p class="mt-0.5 text-sm text-base-content/70 break-words whitespace-pre-line">{n.message}</p>
              {/if}
              <div class="mt-1 flex flex-wrap items-center gap-3 text-xs text-base-content/70">
                <time datetime={n.created_at}>{dateTimeText(n.created_at, dates)}</time>
                {#if n.action_url}
                  <a
                    class="link link-primary inline-flex items-center gap-1"
                    href={n.action_url}
                    target={external ? '_blank' : undefined}
                    rel={external ? 'noopener noreferrer' : undefined}
                    onclick={() => {
                      if (!n.is_read) void change(() => client.notifications.markRead(n.id));
                    }}
                  >
                    {m['common.open']()}
                    {#if external}<ExternalLink size={12} />{/if}
                  </a>
                {/if}
              </div>
            </div>
            {#if !n.is_read}
              <button
                type="button"
                class="btn btn-ghost btn-sm btn-square"
                disabled={busy}
                aria-label={m['notifications.mark_read']()}
                title={m['notifications.mark_read']()}
                onclick={() => change(() => client.notifications.markRead(n.id))}
              >
                <Check size={16} />
              </button>
            {/if}
            <button
              type="button"
              class="btn btn-ghost btn-sm btn-square"
              disabled={busy}
              aria-label={m['common.delete']()}
              title={m['common.delete']()}
              onclick={() => change(() => client.notifications.delete(n.id))}
            >
              <Trash2 size={16} />
            </button>
          </div>
        </li>
      {/each}
    </ul>
    <Pagination
      page={data.page}
      {pages}
      hasNext={data.page < pages}
      href={address}
      previousLabel={m['data.previous_page']()}
      nextLabel={m['data.next_page']()}
    />
  {/if}
</div>
