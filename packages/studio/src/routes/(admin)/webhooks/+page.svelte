<script lang="ts">
import { i18n, m } from '#lib/i18n.svelte.js';
import { collectionLabel, servedCollections } from '#lib/components/collections/field-helpers.js';
import { page } from '$app/state';
import { replaceState } from '$app/navigation';
import { onMount } from 'svelte';
import { webhooksApi, collectionsApi, defaultRunAsRole, heldRoles } from '#lib/api.js';
import { copyText } from '#lib/clipboard.js';
import { Check, Copy, Webhook, LoaderCircle, Trash2 } from '@lucide/svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import WebhookDeliveries from '#lib/components/webhooks/WebhookDeliveries.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import Pagination from '#lib/components/common/Pagination.svelte';
import CrudListPage from '#lib/components/common/CrudListPage.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let webhooks = $state<any[]>([]);
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let collections = $state<any[]>([]);
let loading = $state(true);
let loadError = $state('');
let currentPage = $state(1);
let total = $state(0);
const LIMIT = 20;
let showModal = $state(false);

// `?new=1` opens the create dialog.
//
// This is what lets the command palette DO something rather than only navigate:
// an action is a URL, so it also survives a bookmark, a paste into chat, and a
// reload — none of which a function call does. The parameter is read once on
// mount; leaving it in the address bar would reopen the dialog on every back
// navigation, so it is cleared as soon as it has been honoured.
$effect(() => {
  if (page.url.searchParams.get('new') === '1') {
    showModal = true;
    const url = new URL(page.url.href);
    url.searchParams.delete('new');
    replaceState(url, {});
  }
});

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let editTarget = $state<any>(null);
let saving = $state(false);
let testing = $state<string | null>(null);
let testResults = $state<Record<string, { ok: boolean; error?: string }>>({});
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });

const emptyForm = () => ({
  name: '',
  url: '',
  method: 'POST',
  events: [] as string[],
  collections: [] as string[],
  active: true,
  secret: '',
  retry_attempts: 3,
  timeout: 5000,
  // ADR 0004: the role its payloads are read as; one this user holds.
  run_as_role: '',
});
let form = $state(emptyForm());
let roles = $state<string[]>([]);
let roleOptions = $derived(
  form.run_as_role && !roles.includes(form.run_as_role) ? [form.run_as_role, ...roles] : roles,
);

// The names a write announces (write-pipeline.ts). The engine matches them as
// they stand, so a webhook saved with any other name never fires.
const EVENTS: Record<string, () => string> = {
  insert: m['common.op.insert'],
  update: m['common.op.update'],
  delete: m['common.op.delete'],
};
const eventLabel = (ev: string) => (ev === '*' ? m['wh.allEvents']() : (EVENTS[ev]?.() ?? ev));

// Deliveries whose last retry failed: nothing else on this screen says so.
let abandoned = $state<{ webhookId: string }[]>([]);
let replaying = $state(false);
let deliveriesOf = $state<{ id: string; name: string; run_as_role?: string | null } | null>(null);
let deliveriesOpen = $state(false);

async function loadAbandoned() {
  try {
    abandoned = await webhooksApi.abandoned();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.loadFailed']());
  }
}

async function replayAbandoned() {
  replaying = true;
  try {
    const { replayed } = await webhooksApi.replayAbandoned();
    toast.success(m['wh.replayed']({ count: replayed }));
    await loadAbandoned();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['common.failed']());
  } finally {
    replaying = false;
  }
}

onMount(() => {
  load();
  loadAbandoned();
  heldRoles()
    .then((r) => (roles = r))
    .catch(() => (roles = []));
});

async function load() {
  loading = true;
  try {
    loadError = '';
    const [wh, col] = await Promise.all([webhooksApi.list(), collectionsApi.list()]);
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const allWebhooks: any[] = Array.isArray(wh) ? wh : ((wh as any).webhooks ?? wh);
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    total = (wh as any).total ?? allWebhooks.length;
    webhooks = allWebhooks.slice((currentPage - 1) * LIMIT, currentPage * LIMIT);
    collections = servedCollections(col.collections);
  } catch (err) {
    // A refusal used to render the empty state — "no webhooks yet" over a 403,
    // on the screen that says what is and is not wired to the outside world.
    webhooks = [];
    loadError = err instanceof Error ? err.message : m['common.loadFailed']();
    toast.error(loadError);
  } finally {
    loading = false;
  }
}

function openCreate() {
  editTarget = null;
  form = { ...emptyForm(), run_as_role: defaultRunAsRole(roles) };
  showModal = true;
}
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function openEdit(wh: any) {
  editTarget = wh;
  form = {
    name: wh.name,
    url: wh.url,
    method: wh.method || 'POST',
    // `*` is every event; a name no write announces is left for the user to replace.
    events: Object.keys(EVENTS).filter((ev) => wh.events?.includes(ev) || wh.events?.includes('*')),
    collections: [...(wh.collections || [])],
    active: wh.active ?? true,
    // NOT wh.secret. The list endpoint masks it, so this field used to open
    // pre-filled with the mask — and saving wrote that mask back as the signing
    // secret, so every later delivery was signed with eight bullet characters
    // and every receiver's HMAC check failed. Empty means "leave it alone"; the
    // placeholder says a secret is set.
    secret: '',
    retry_attempts: wh.retry_attempts ?? 3,
    timeout: wh.timeout ?? 5000,
    run_as_role: wh.run_as_role ?? '',
  };
  showModal = true;
}

function toggleEvent(ev: string) {
  form.events = form.events.includes(ev)
    ? form.events.filter((e) => e !== ev)
    : [...form.events, ev];
}
const isGone = (name: string) => name !== '*' && !collections.some((c) => c.name === name);
/** What the webhook being edited names and no longer exists. */
const goneCollections = $derived<string[]>((editTarget?.collections ?? []).filter(isGone));
function toggleCollection(name: string) {
  form.collections = form.collections.includes(name)
    ? form.collections.filter((c) => c !== name)
    : [...form.collections, name];
}

async function save() {
  if (!form.name || !form.url || form.events.length === 0) return;
  saving = true;
  try {
    // `undefined` when untouched, so the engine keeps the stored secret.
    const payload = {
      ...form,
      secret: form.secret.trim() || undefined,
      run_as_role: form.run_as_role || undefined,
    };
    if (editTarget) await webhooksApi.update(editTarget.id, payload);
    else {
      const { secret } = await webhooksApi.create(payload);
      // Made by the engine, and answered only now: a typed one is known already.
      if (!payload.secret) newSecret = { name: payload.name, secret };
    }
    showModal = false;
    await load();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['wh.saveFailed']());
  } finally {
    saving = false;
  }
}

/** The signing secret the engine made, shown once: it is never answered again. */
let newSecret = $state<{ name: string; secret: string } | null>(null);
let copied = $state(false);

async function copySecret() {
  if (!newSecret || !(await copyText(newSecret.secret))) return;
  copied = true;
  setTimeout(() => (copied = false), 2000);
}

function rotateSecret(wh: { id: string; name: string }) {
  // The edit dialog holds the focus: the question replaces it.
  showModal = false;
  confirmState = {
    open: true,
    title: m['wh.rotateTitle'](),
    message: m['wh.rotateMsg']({ name: wh.name }),
    confirmLabel: m['wh.rotate'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        const { secret } = await webhooksApi.rotateSecret(wh.id);
        newSecret = { name: wh.name, secret };
      } catch (err) {
        toast.error(err instanceof Error ? err.message : m['wh.saveFailed']());
      }
    },
  };
}

async function remove(id: string, name: string) {
  confirmState = {
    open: true,
    title: m['wh.deleteTitle'](),
    message: m['wh.deleteMsg']({ name }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      // Snapshot for the optional Undo — fetched before delete so we
      // can re-create the webhook with the same config + events.
      const snapshot = webhooks.find((w) => w.id === id);
      try {
        await webhooksApi.delete(id);
        await load();
        toast.undoable(m['wh.deleted']({ name }), {
          onUndo: async () => {
            if (!snapshot) return;
            // Without the names that no longer exist, which a new webhook may not
            // carry. With none left it is refused: an empty list is every collection.
            const named: string[] = snapshot.collections ?? [];
            const left = named.filter((n) => !isGone(n));
            const { secret } = await webhooksApi.create({
              name: snapshot.name,
              url: snapshot.url,
              method: snapshot.method,
              events: snapshot.events,
              collections: left.length > 0 ? left : named,
              active: snapshot.active,
              // The snapshot came from the list, where the secret is masked —
              // sending it back would store the mask as the signing secret,
              // which is the same defect this page had in its edit dialog. The
              // restored webhook gets a new secret, shown as any new one is.
              secret: undefined,
              retry_attempts: snapshot.retry_attempts,
              timeout: snapshot.timeout,
              run_as_role: snapshot.run_as_role ?? undefined,
            });
            await load();
            toast.success(m['wh.restored']({ name }));
            newSecret = { name, secret };
          },
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : m['wh.deleteFailed']());
      }
    },
  };
}

async function testWebhook(id: string) {
  testing = id;
  try {
    // The route answers 200 whatever the receiver did; `success` says.
    const r = await webhooksApi.test(id);
    testResults = {
      ...testResults,
      [id]: r.success ? { ok: true } : { ok: false, error: r.error ?? `HTTP ${r.status}` },
    };
  } catch (err) {
    testResults = {
      ...testResults,
      [id]: { ok: false, error: err instanceof Error ? err.message : m['common.failed']() },
    };
  } finally {
    testing = null;
  }
}
</script>

<CrudListPage
  title={m['nav.webhooks']()}
  subtitle={m['wh.subtitle']()}
  count={total || undefined}
  {loading}
  actionLabel={m['wh.newWebhook']()}
  onAction={openCreate}
  empty={{
    illustration: 'cloud',
    illustrationColor: 'text-accent',
    title: m['wh.emptyTitle'](),
    description: m['wh.emptyDesc'](),
    actionLabel: m['wh.addWebhook'](),
    onAction: openCreate,
  }}
>
  {#snippet list()}
    {#if loadError}
      <div role="alert" class="alert alert-error mb-4">
        <span>{loadError}</span>
        <button class="btn btn-sm btn-ghost" onclick={load}>{m['common.retry']()}</button>
      </div>
    {/if}
    {#if abandoned.length > 0}
      <div class="alert alert-warning mb-4 text-sm">
        <span>{m['wh.abandonedCount']({ count: abandoned.length })}</span>
        <button type="button" class="btn btn-sm" onclick={replayAbandoned} disabled={replaying}>
          {#if replaying}<LoaderCircle size={12} class="animate-spin" />{/if}
          {m['wh.replay']()}
        </button>
      </div>
    {/if}
    <div class="card bg-base-100 shadow-sm overflow-x-auto">
      <table class="table table-sm w-full">
        <thead>
          <tr>
            <th>{m['common.col.name']()}</th><th>URL</th><th>{m['wh.colEvents']()}</th><th>{m['common.col.status']()}</th><th class="text-right">{m['common.actions']()}</th>
          </tr>
        </thead>
        <tbody>
          {#each webhooks as wh}
            <tr class="hover">
              <td class="font-medium">{wh.name}</td>
              <td class="font-mono text-xs text-base-content/65 max-w-48 truncate">{wh.url}</td>
              <td>
                <div class="flex flex-wrap gap-1">
                  {#each (wh.events || []).slice(0, 3) as ev}
                    <span class="badge badge-ghost badge-xs">{eventLabel(ev)}</span>
                  {/each}
                  {#if wh.events?.length > 3}
                    <span class="badge badge-ghost badge-xs">+{wh.events.length - 3}</span>
                  {/if}
                </div>
                {#if testResults[wh.id]}
                  <p class="text-xs mt-1 {testResults[wh.id].ok ? 'text-success' : 'text-error'}">
                    {testResults[wh.id].ok ? `✓ ${m['wh.delivered']()}` : `✗ ${testResults[wh.id].error}`}
                  </p>
                {/if}
              </td>
              <td>
                <span class="badge badge-sm {wh.active ? 'badge-success' : 'badge-ghost'}">
                  {wh.active ? m['wh.active']() : m['wh.paused']()}
                </span>
              </td>
              <td class="text-right">
                <div class="flex gap-0.5 justify-end">
                  <button type="button"
                    class="btn btn-ghost btn-xs"
                    onclick={() => testWebhook(wh.id)}
                    disabled={testing === wh.id}
                    aria-label={m['wh.testNamed']({ name: wh.name })}
                  >
                    {#if testing === wh.id}<LoaderCircle size={12} class="animate-spin" />{:else}{m['wh.test']()}{/if}
                  </button>
                  <button type="button" class="btn btn-ghost btn-xs" onclick={() => { deliveriesOf = wh; deliveriesOpen = true; }} aria-label={m['wh.deliveriesOf']({ name: wh.name })}>
                    {m['wh.deliveries']()}
                    {#if abandoned.some((d) => d.webhookId === wh.id)}<span class="badge badge-error badge-xs">{abandoned.filter((d) => d.webhookId === wh.id).length}</span>{/if}
                  </button>
                  <button type="button" class="btn btn-ghost btn-xs" onclick={() => openEdit(wh)} aria-label={m['wh.editNamed']({ name: wh.name })}>{m['common.edit']()}</button>
                  <button type="button"
                    class="btn btn-ghost btn-xs text-error"
                    onclick={() => remove(wh.id, wh.name)}
                    aria-label={m['wh.deleteNamed']({ name: wh.name })}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/snippet}

  {#snippet pagination()}
    <Pagination {total} page={currentPage} limit={LIMIT} onchange={(p) => { currentPage = p; load(); }} />
  {/snippet}
</CrudListPage>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') showModal = false; }} />

{#if showModal}
 <Modal bind:open={showModal} title={editTarget ? m['wh.editWebhook']() : m['wh.newWebhook']()} size="lg" onSubmit={save}>
 <div class="space-y-4">
 <div class="form-control">
 <label class="label" for="webhook-name"><span class="label-text">{m['common.col.name']()} *</span></label>
 <input id="webhook-name" class="input w-full" bind:value={form.name} placeholder={m['wh.myWebhookPh']()} />
 </div>
 <div class="form-control">
 <label class="label" for="webhook-url"><span class="label-text">URL *</span></label>
 <input id="webhook-url" class="input font-mono w-full" bind:value={form.url} placeholder="https://example.com/webhook" />
 </div>
 <div class="grid grid-cols-2 gap-4">
 <div class="form-control">
 <label class="label" for="webhook-method"><span class="label-text">{m['flowEdit.method']()}</span></label>
 <select id="webhook-method" class="select w-full" bind:value={form.method}>
 <option>POST</option><option>PUT</option><option>PATCH</option>
 </select>
 </div>
 <div class="form-control">
 <label class="label" for="webhook-secret">
   <span class="label-text">{m['wh.secretOptional']()}</span>
   <span class="label-text-alt text-base-content/65">{m['wh.hmacHint']()}</span>
 </label>
 <input id="webhook-secret" type="password" class="input font-mono w-full" bind:value={form.secret}
   placeholder={editTarget?.secret ? m['wh.secretSetPh']() : m['wh.signingSecretPh']()} />
 {#if editTarget}
 <button type="button" class="btn btn-ghost btn-xs mt-1 self-start" onclick={() => rotateSecret(editTarget)}>{m['wh.rotate']()}</button>
 {/if}
 </div>
 </div>
 <div class="grid grid-cols-2 gap-4">
 <div class="form-control">
 <label class="label" for="webhook-retry">
   <span class="label-text">{m['wh.retryAttempts']()}</span>
   <span class="label-text-alt text-base-content/65">0–10</span>
 </label>
 <input id="webhook-retry" type="number" class="input w-full" bind:value={form.retry_attempts} min="0" max="10" />
 </div>
 <div class="form-control">
 <label class="label" for="webhook-timeout">
   <span class="label-text">{m['wh.timeout']()}</span>
   <span class="label-text-alt text-base-content/65">{m['wh.timeoutHint']()}</span>
 </label>
 <input id="webhook-timeout" type="number" class="input w-full" bind:value={form.timeout} min="1000" max="30000" step="500" />
 </div>
 </div>
 <div class="form-control">
 <label class="label" for="webhook-run-as"><span class="label-text">{m['wh.runAsRole']()}</span></label>
 <select id="webhook-run-as" class="select w-full" bind:value={form.run_as_role}>
 {#if !form.run_as_role}<option value="" disabled>—</option>{/if}
 {#each roleOptions as role (role)}<option value={role}>{role}</option>{/each}
 </select>
 <span class="label-text-alt text-xs text-base-content/65 mt-1">{m['wh.runAsRoleHint']()}</span>
 </div>
 <div class="form-control">
 <p class="label"><span class="label-text">{m['wh.eventsRequired']()}</span></p>
 <div class="flex flex-wrap gap-2 p-3 border border-base-300 rounded-lg">
 {#each Object.keys(EVENTS) as ev (ev)}
 <label class="flex items-center gap-1.5 cursor-pointer">
 <input type="checkbox" class="checkbox checkbox-xs" checked={form.events.includes(ev)} onchange={() => toggleEvent(ev)} />
 <span class="text-sm">{eventLabel(ev)}</span>
 </label>
 {/each}
 </div>
 </div>
 {#if collections.length > 0 || goneCollections.length > 0}
 <div class="form-control">
 <p class="label"><span class="label-text">{m['wh.restrictCollections']()}</span></p>
 <div class="flex flex-wrap gap-2 p-3 border border-base-300 rounded-lg max-h-28 overflow-y-auto">
 {#each collections as col}
 <label class="flex items-center gap-1.5 cursor-pointer">
 <input type="checkbox" class="checkbox checkbox-xs" checked={form.collections.includes(col.name)} onchange={() => toggleCollection(col.name)} />
 <span class="text-sm">{collectionLabel(col, i18n.locale)}</span>
 </label>
 {/each}
 <!-- A name whose collection was deleted: shown, so it can be taken off. -->
 {#each goneCollections as name (name)}
 <label class="flex items-center gap-1.5 cursor-pointer">
 <input type="checkbox" class="checkbox checkbox-xs" checked={form.collections.includes(name)} onchange={() => toggleCollection(name)} />
 <span class="text-sm line-through">{name}</span>
 </label>
 {/each}
 </div>
 </div>
 {/if}
 <label class="label cursor-pointer justify-start gap-3">
 <input type="checkbox" class="toggle toggle-success toggle-sm" bind:checked={form.active} />
 <span class="label-text">{m['common.col.active']()}</span>
 </label>
 </div>
 <div class="modal-action">
 <button type="button" class="btn btn-ghost" onclick={() => (showModal = false)}>{m['common.cancel']()}</button>
 <button type="submit" class="btn btn-primary"
 disabled={saving || !form.name || !form.url || form.events.length === 0}>
 {#if saving}<LoaderCircle size={16} class="animate-spin" />{/if}
 {editTarget ? m['common.save']() : m['common.create']()}
 </button>
 </div>
 </Modal>
{/if}

{#if newSecret}
  <!-- Not dismissible, as a new API key: a stray Escape would lose it. -->
  <Modal open={true} dismissible={false} title={m['wh.newSecretTitle']({ name: newSecret.name })} size="md">
    <p class="mb-4 text-sm text-base-content/70">{m['wh.newSecretHint']()}</p>
    <div class="flex items-center gap-2">
      <code class="flex-1 rounded bg-base-300 px-3 py-2 font-mono text-sm break-all">{newSecret.secret}</code>
      <button type="button" class="btn btn-square btn-sm" onclick={copySecret} aria-label={m['common.copy']()}>
        {#if copied}<Check size={16} class="text-success" />{:else}<Copy size={16} />{/if}
      </button>
    </div>
    <div class="modal-action">
      <button type="button" class="btn btn-primary" onclick={() => (newSecret = null)}>{m['common.done']()}</button>
    </div>
  </Modal>
{/if}

{#if deliveriesOpen && deliveriesOf}
  <WebhookDeliveries webhook={deliveriesOf} {eventLabel} bind:open={deliveriesOpen} />
{/if}

<ConfirmModal
 open={confirmState.open}
 title={confirmState.title}
 message={confirmState.message}
 confirmLabel={confirmState.confirmLabel ?? m['common.confirm']()}
 onconfirm={confirmState.onconfirm}
 oncancel={() => (confirmState.open = false)}
/>
