<script lang="ts">
import { ago } from '#lib/utils/ago.js';
import { m } from '#lib/i18n.svelte.js';
import { copyText } from '#lib/clipboard.js';
import { page } from '$app/state';
import { replaceState } from '$app/navigation';
import { fmtDate } from '#lib/stores/format.svelte.js';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { extensions } from '#lib/extensions.svelte.js';
import { Key, Trash2, Copy, Check, LoaderCircle, Plus } from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import Pagination from '#lib/components/common/Pagination.svelte';
import CrudListPage from '#lib/components/common/CrudListPage.svelte';
import { toast } from '#lib/stores/toast.svelte.js';
import { stepUpAborted } from '#lib/step-up.svelte.js';

interface ApiKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes: Array<{ collection: string; actions: string[] }>;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  is_active: boolean;
  rate_limit: number | null;
}

let apiKeys = $state<ApiKey[]>([]);
let loading = $state(true);
let currentPage = $state(1);
let total = $state(0);
const LIMIT = 20;
let showCreateModal = $state(false);

// `?new=1` opens the create dialog.
//
// This is what lets the command palette DO something rather than only navigate:
// an action is a URL, so it also survives a bookmark, a paste into chat, and a
// reload — none of which a function call does. The parameter is read once on
// mount; leaving it in the address bar would reopen the dialog on every back
// navigation, so it is cleared as soon as it has been honoured.
$effect(() => {
  if (page.url.searchParams.get('new') === '1') {
    showCreateModal = true;
    const url = new URL(page.url.href);
    url.searchParams.delete('new');
    replaceState(url, {});
  }
});

let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });
let creating = $state(false);
let newlyCreatedKey = $state<string | null>(null);
let copied = $state(false);

// The action names `checkAccess` asks for. `write` was offered here and the
// engine never checks it: a key made with it could not create or update.
const ALL_ACTIONS = ['read', 'create', 'update', 'delete'];
// `$rpc` and `$edge` take `execute` (every function) or function names; the
// four above would mint a key that calls nothing. `$ext:<name>` adds `execute`,
// what the extension's manifest actions ask.
const callScope = (collection: string) => collection === '$rpc' || collection === '$edge';
const actionsFor = (collection: string) =>
  callScope(collection)
    ? ['execute']
    : collection.startsWith('$ext:')
      ? [...ALL_ACTIONS, 'execute']
      : ALL_ACTIONS;

const emptyForm = () => ({
  name: '',
  // Empty = no own limit; the tier's limit applies.
  rate_limit: null as number | null,
  expires_at: '',
  scopes: [{ collection: '*', actions: ['read', 'create', 'update', 'delete'] as string[] }],
});
let form = $state(emptyForm());

/** The key writes and does not read everything, so it may not see what it links to (ADR 0102). */
const blindWriter = $derived(
  form.scopes.some((s) => s.actions.includes('create') || s.actions.includes('update')) &&
    !form.scopes.some((s) => s.collection === '*' && s.actions.includes('read')),
);

onMount(() => loadKeys());

async function loadKeys() {
  loading = true;
  try {
    const res = await api.get<{ api_keys: ApiKey[]; total?: number }>(
      // `page`, not `offset`: the route reads `page` and ignored `offset`, so
      // every page of the pager fetched the first one.
      `/api/api-keys?limit=${LIMIT}&page=${currentPage}`,
    );
    apiKeys = res.api_keys || [];
    total = res.total ?? apiKeys.length;
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.somethingWrong']());
  } finally {
    loading = false;
  }
}

async function createKey() {
  if (!form.name.trim()) return;
  creating = true;
  try {
    const res = await api.post<{ id: string; key: string; key_prefix: string }>('/api/api-keys', {
      name: form.name.trim(),
      rate_limit: form.rate_limit || null,
      expires_at: form.expires_at || undefined,
      scopes: form.scopes,
    });
    newlyCreatedKey = res.key || null;
    showCreateModal = false;
    form = emptyForm();
    await loadKeys();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    if (stepUpAborted(e)) return;
    toast.error(e.message || m['apiKeys.createFailed']());
  } finally {
    creating = false;
  }
}

async function revokeKey(id: string) {
  confirmState = {
    open: true,
    title: m['confirm.revokeApiKey.title'](),
    message: m['confirm.revokeApiKey.message'](),
    confirmLabel: m['common.revoke'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await api.delete(`/api/api-keys/${id}`);
        await loadKeys();
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      } catch (e: any) {
        if (stepUpAborted(e)) return;
        toast.error(e.message || m['apiKeys.revokeFailed']());
      }
    },
  };
}

async function copyKey() {
  if (!newlyCreatedKey) return;
  if (!(await copyText(newlyCreatedKey))) return;
  copied = true;
  setTimeout(() => (copied = false), 2000);
}

function formatExpiry(date: string | null): string {
  if (!date) return m['apiKeys.never']();
  const d = new Date(date);
  return d < new Date() ? m['apiKeys.expiredOn']({ date: fmtDate(d) }) : fmtDate(d);
}

function addScope() {
  form.scopes = [...form.scopes, { collection: '', actions: ['read'] }];
}

function removeScope(i: number) {
  form.scopes = form.scopes.filter((_, idx) => idx !== i);
}

/** A row just turned `$rpc`/`$edge` still holds data actions, which would read as function names. */
function switchedToRpc(scopeIdx: number) {
  const scope = form.scopes[scopeIdx];
  if (!callScope(scope.collection)) return;
  const names = scope.actions.filter((a) => !ALL_ACTIONS.includes(a));
  form.scopes = form.scopes.map((s, i) =>
    i === scopeIdx ? { ...s, actions: names.length ? names : ['execute'] } : s,
  );
}

/**
 * What a scope holds beyond its checkboxes, typed as a list: a `$rpc`/`$edge`
 * entry's function names, or a `$ext:<name>` entry's manifest action names
 * (`send`: that action only) and the permission actions a manifest gates on
 * (`approve`), which no checkbox names. The ticked boxes stay as ticked.
 */
const typedActions = (scope: { collection: string; actions: string[] }) =>
  scope.actions.filter((a) => !actionsFor(scope.collection).includes(a));

function setTypedActions(scopeIdx: number, text: string) {
  const names = text.split(/[\s,]+/).filter(Boolean);
  const scope = form.scopes[scopeIdx];
  const ticked = scope.actions.filter((a) => actionsFor(scope.collection).includes(a));
  const actions = [...ticked, ...names.filter((n) => !ticked.includes(n))];
  form.scopes = form.scopes.map((s, i) => (i === scopeIdx ? { ...s, actions } : s));
}

function toggleAction(scopeIdx: number, action: string) {
  const scope = form.scopes[scopeIdx];
  const actions = scope.actions.includes(action)
    ? scope.actions.filter((a) => a !== action)
    : [...scope.actions, action];
  form.scopes = form.scopes.map((s, i) => (i === scopeIdx ? { ...s, actions } : s));
}

function scopesSummary(scopes: Array<{ collection: string; actions: string[] }>): string {
  if (!scopes || scopes.length === 0) return m['apiKeys.noScopes']();
  if (scopes.length === 1 && scopes[0].collection === '*') return m['apiKeys.allCollections']();
  return scopes.map((s) => s.collection || '?').join(', ');
}
</script>

<CrudListPage
  title={m['nav.apiKeys']()}
  subtitle={m['apiKeys.subtitle']()}
  count={apiKeys.length}
  {loading}
  actionLabel={m['apiKeys.createKey']()}
  onAction={() => (showCreateModal = true)}
  empty={{
    illustration: 'target',
    illustrationColor: 'text-secondary',
    title: m['apiKeys.emptyTitle'](),
    description: m['apiKeys.emptyDesc'](),
    actionLabel: m['apiKeys.createKey'](),
    onAction: () => (showCreateModal = true),
  }}
>
  {#snippet list()}
    <div class="card bg-base-100">
      <div class="overflow-x-auto">
        <table class="table">
          <thead>
            <tr>
              <th>{m['common.col.name']()}</th>
              <th>{m['apiKeys.keyPrefix']()}</th>
              <th>{m['apiKeys.scopes']()}</th>
              <th>{m['apiKeys.rateLimit']()}</th>
              <th>{m['apiKeys.expires']()}</th>
              <th>{m['apiKeys.lastUsed']()}</th>
              <th>{m['common.col.status']()}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each apiKeys as key}
              <tr class="{key.is_active ? '' : 'bg-base-200'}">
                <td class="font-medium">{key.name}</td>
                <td><code class="text-xs bg-base-300 px-2 py-1 rounded">{key.key_prefix}…</code></td>
                <td class="text-sm text-base-content/70">{scopesSummary(key.scopes)}</td>
                <td class="text-sm">{key.rate_limit ? `${key.rate_limit}/hr` : '—'}</td>
                <td class="text-sm">{formatExpiry(key.expires_at)}</td>
                <td class="text-sm text-base-content/65">
                  {key.last_used_at ? ago(key.last_used_at) : m['apiKeys.never']()}
                </td>
                <td>
                  <span class="badge badge-sm {key.is_active ? 'badge-success' : 'badge-error'}">
                    {key.is_active ? m['common.col.active']() : m['apiKeys.revoked']()}
                  </span>
                </td>
                <td>
                  {#if key.is_active}
                    <button type="button" class="btn btn-ghost btn-xs text-error" onclick={() => revokeKey(key.id)} title={m['apiKeys.revoke']()}>
                      <Trash2 size={14} />
                    </button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  {/snippet}

  {#snippet pagination()}
    <Pagination {total} page={currentPage} limit={LIMIT} onchange={(p) => { currentPage = p; loadKeys(); }} />
  {/snippet}
</CrudListPage>

<!-- Create modal -->
{#if showCreateModal}
  <Modal bind:open={showCreateModal} title={m['apiKeys.create']()} size="md" onSubmit={createKey}>
      <div class="space-y-4">
        <div class="form-control">
          <label class="label" for="api-key-name"><span class="label-text">{m['apiKeys.nameLabel']()}</span></label>
          <input id="api-key-name" type="text" bind:value={form.name} placeholder={m['apiKeys.namePlaceholder']()} class="input w-full" />
        </div>

        <div class="grid grid-cols-2 gap-4">
          <div class="form-control">
            <div class="label">
              <label for="api-key-rate-limit" class="label-text">{m['apiKeys.rateLimitLabel']()}</label>
              <span class="label-text-alt">{m['common.optional']()}</span>
            </div>
            <input id="api-key-rate-limit" type="number" bind:value={form.rate_limit} min="1" class="input w-full" />
            <span class="text-xs text-base-content/65 mt-1">{m['apiKeys.rateLimitHint']()}</span>
          </div>
          <div class="form-control">
            <div class="label">
              <span class="label-text">{m['apiKeys.expiryDate']()}</span>
              <span class="label-text-alt">{m['common.optional']()}</span>
            </div>
            <input type="date" bind:value={form.expires_at} class="input w-full" />
          </div>
        </div>

        <!-- Scopes -->
        <div>
          <div class="flex items-center justify-between mb-2">
            <span class="label-text font-medium">{m['apiKeys.scopes']()}</span>
            <button type="button" class="btn btn-xs btn-ghost gap-1" onclick={addScope}><Plus size={12} /> {m['apiKeys.addScope']()}</button>
          </div>
          <!-- Engine surfaces a key reaches only by naming them: `*` does not include these. -->
          <datalist id="api-key-scope-surfaces">
            <option value="$storage"></option>
            <option value="$schema"></option>
            <option value="$rpc"></option>
            <option value="$edge"></option>
            <!-- `$ext:<name>` reaches the routes that extension declares in `apiKeyRoutes`, and its actions. -->
            {#each extensions.active as name}
              <option value={`$ext:${name}`}></option>
            {/each}
          </datalist>
          <div class="space-y-2">
            {#each form.scopes as scope, i}
              <div class="flex items-center gap-2 p-2 bg-base-300 rounded-lg">
                <input
                  class="input input-xs flex-1"
                  type="text"
                  placeholder={m['apiKeys.scopePlaceholder']()}
                  list="api-key-scope-surfaces"
                  bind:value={scope.collection}
                  onchange={() => switchedToRpc(i)}
                />
                <div class="flex gap-1">
                  {#each actionsFor(scope.collection) as action}
                    <label class="flex items-center gap-1 cursor-pointer">
                      <input
                        type="checkbox"
                        class="checkbox checkbox-xs"
                        checked={scope.actions.includes(action)}
                        onchange={() => toggleAction(i, action)}
                      />
                      <span class="text-xs">{action}</span>
                    </label>
                  {/each}
                  <input
                    class="input input-xs w-40"
                    type="text"
                    placeholder={callScope(scope.collection) ? 'fn_a, fn_b' : 'approve, …'}
                    value={typedActions(scope).join(', ')}
                    onchange={(e) => setTypedActions(i, e.currentTarget.value)}
                  />
                </div>
                {#if form.scopes.length > 1}
                  <button type="button" class="btn btn-ghost btn-xs text-error" onclick={() => removeScope(i)}>✕</button>
                {/if}
              </div>
            {/each}
          </div>
        </div>

        {#if blindWriter}
          <p class="text-xs text-base-content/65">{m['apiKeys.relationsHint']()}</p>
        {/if}

        <div class="alert alert-info text-sm py-2">
          <Key size={16} />
          <span>{m['apiKeys.shownOnce']()}</span>
        </div>
      </div>
      <div class="modal-action">
        <button type="button" class="btn btn-ghost" onclick={() => (showCreateModal = false)}>{m['common.cancel']()}</button>
        <button type="submit" class="btn btn-primary" disabled={creating || !form.name.trim()}>
          {#if creating}<LoaderCircle size={16} class="animate-spin" />{/if}
          {m['common.create']()}
        </button>
      </div>
  </Modal>
{/if}

<!-- Newly created key display -->
{#if newlyCreatedKey}
  <!-- Not dismissible: the key is shown once and never again, so a stray Escape
       or backdrop click would lose it silently. The Done button is the only way
       out, which is what the original markup meant by having no backdrop. -->
  <Modal open={true} dismissible={false} title={m['apiKeys.created']()} size="md">
      <p class="text-sm text-base-content/70 mb-4">{m['apiKeys.copyNow']()}</p>
      <div class="flex items-center gap-2">
        <code class="flex-1 bg-base-300 px-3 py-2 rounded text-sm font-mono break-all">{newlyCreatedKey}</code>
        <button type="button" class="btn btn-square btn-sm" onclick={copyKey} title={m['common.copy']()}>
          {#if copied}<Check size={16} class="text-success" />{:else}<Copy size={16} />{/if}
        </button>
      </div>
      <div class="modal-action">
        <button type="button" class="btn btn-primary" onclick={() => { newlyCreatedKey = null; }}>{m['common.done']()}</button>
      </div>
  </Modal>
{/if}

<ConfirmModal
  open={confirmState.open}
  title={confirmState.title}
  message={confirmState.message}
  confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
  onconfirm={confirmState.onconfirm}
  oncancel={() => (confirmState.open = false)}
/>
