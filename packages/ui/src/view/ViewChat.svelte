<script lang="ts">
/**
 * `chat`: the records of a collection as messages, and a box to write the next
 * one (ADR 0109). What is written is sent by the view's action, as the
 * signed-in user. While a message meets `busyWhen` it is still being written:
 * nothing is sent and the page reads again until it is there.
 */
import {
  type ChatView,
  chatInput,
  chatOrder,
  chatStarted,
  chatStarts,
  matches,
  toFilter,
  type ViewScope,
} from '@zveltio/sdk/view';
import { listRecords, runAction, type ViewHost } from './engine.js';
import { m, onRecords, toast } from './host.js';

interface Props {
  view: ChatView;
  host: ViewHost;
  scope: ViewScope;
}
const { view, host, scope }: Props = $props();

type Row = Record<string, unknown> & { id: string };
/** The newest messages are read first; "load more" reads the ones before them. */
const PAGE = 100;

let rows = $state.raw<Row[]>([]);
let more = $state(false);
let limit = $state(PAGE);
let error = $state<string | null>(null);
let loading = $state(false);
let changed = $state(0);
let sending = $state(false);
let text = $state('');
/** What the view was opened with (`$param` `text`): the box starts with it, and again with another. */
let given: unknown;
$effect.pre(() => {
  const now = scope.params?.text;
  if (now === given) return;
  given = now;
  if (typeof now === 'string' && now) text = now;
});
let end = $state<HTMLElement>();

const begins = $derived(chatStarts(view, scope));
const filter = $derived(begins ? null : toFilter(view.filter, scope));
/** The conversation on screen: another one starts from its newest messages. */
const which = $derived(filter && JSON.stringify(filter));
const messages = $derived(chatOrder(view, rows, scope));
const isMine = (r: Row) => !!view.mine && matches(view.mine, r, scope);
const isBusy = (r: Row) => !!view.busyWhen && matches(view.busyWhen, r, scope);
const busy = $derived(rows.some(isBusy));
const pane = $derived(view.send.starts?.pane);

$effect(() => onRecords(view.collection, () => changed++));
$effect(() => {
  if (busy) return host.hold();
});

let seq = 0;
let on: string | null = null;
$effect(() => {
  const at = which;
  const mine = ++seq;
  void host.version;
  void changed;
  if (at !== on) {
    on = at;
    rows = [];
    more = false;
    error = null;
    limit = PAGE;
  }
  if (!at) return;
  const take = limit;
  loading = true;
  listRecords(view.collection, {
    limit: take,
    sort: 'created_at',
    order: 'desc',
    ...(at === '{}' ? {} : { filter: at }),
  })
    .then((r) => {
      if (mine !== seq) return;
      const before = rows.at(0)?.id;
      rows = r.records as Row[];
      more = rows.length === take && take < 500;
      error = null;
      if (rows.at(0)?.id !== before)
        queueMicrotask(() => end?.scrollIntoView?.({ block: 'nearest' }));
    })
    .catch((e: Error) => {
      if (mine === seq) error = e.message || m['ext.loadFailed']();
    })
    .finally(() => {
      if (mine === seq) loading = false;
    });
});

const ready = $derived(!sending && !busy && text.trim() !== '');

async function send() {
  const words = text.trim();
  if (!ready) return;
  const input = chatInput(view, words, scope);
  if (!input) return void toast.error(m['view.selectFirst']());
  const starting = begins;
  sending = true;
  try {
    const result = await runAction(host.ext, view.send.action, input);
    text = '';
    const id = starting ? chatStarted(view, result) : null;
    if (id && pane) host.scope.selected[pane] = id;
    host.version++;
  } catch (e) {
    // What was written stays in the box.
    toast.error((e as Error).message || m['common.failed']());
  } finally {
    sending = false;
  }
}
</script>

<div class="flex min-h-80 flex-col gap-3" data-testid="view-chat">
  {#if pane && !begins}
    <button
      type="button"
      class="btn btn-sm btn-outline self-start"
      onclick={() => (host.scope.selected[pane] = undefined)}>{m['view.chat.new']()}</button
    >
  {/if}

  {#if error}
    <div class="alert alert-error text-sm">{error}</div>
  {/if}
  {#if !begins && !filter}
    <p class="py-6 text-center text-sm text-base-content/65">{m['view.selectFirst']()}</p>
  {:else}
    <div class="max-h-[60vh] flex-1 overflow-y-auto" role="log" aria-live="polite">
      {#if more}
        <div class="text-center">
          <button type="button" class="btn btn-xs" onclick={() => (limit = Math.min(limit + PAGE, 500))}>{m['view.loadMore']()}</button>
        </div>
      {/if}
      {#each messages as row (row.id)}
        {const why = $derived(view.error ? row[view.error] : null)}
        {const words = $derived(String(row[view.text] ?? ''))}
        <div class={['chat', isMine(row) ? 'chat-end' : 'chat-start']} data-mine={isMine(row)}>
          <div
            class={['chat-bubble whitespace-pre-wrap wrap-anywhere text-sm', { 'chat-bubble-primary': isMine(row), 'chat-bubble-error': !!why }]}
          >
            {#if why}
              {why}
            {:else}
              {words}
              {#if isBusy(row)}
                <span class="loading loading-dots loading-sm" role="status" aria-label={m['common.loading']()}></span>
              {/if}
            {/if}
          </div>
        </div>
      {:else}
        {#if loading}
          <span class="loading loading-spinner loading-sm"></span>
        {:else if !error}
          <p class="py-6 text-center text-sm text-base-content/65">{m['view.chat.empty']()}</p>
        {/if}
      {/each}
      <div bind:this={end}></div>
    </div>

    {#if host.canRun(view.send.action)}
      <form
        class="flex items-end gap-2"
        onsubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          class="textarea textarea-bordered max-h-40 min-h-11 flex-1 text-sm"
          rows="2"
          aria-label={m['view.chat.write']()}
          placeholder={m['view.chat.write']()}
          bind:value={text}
          onkeydown={(e) => {
            // Enter sends, Shift+Enter is a new line; not while an input method composes a word.
            if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
            e.preventDefault();
            void send();
          }}
        ></textarea>
        <button type="submit" class="btn btn-primary" disabled={!ready}>{m['view.chat.send']()}</button>
      </form>
    {/if}
  {/if}
</div>
