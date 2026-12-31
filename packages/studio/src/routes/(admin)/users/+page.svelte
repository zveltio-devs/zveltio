<script lang="ts">
import { ago } from '#lib/utils/ago.js';
import { i18n, m } from '#lib/i18n.svelte.js';
import { page } from '$app/state';
import { replaceState } from '$app/navigation';
import { fmtDate, fmtDateTime, formatSettings } from '#lib/stores/format.svelte.js';
import { onDestroy, onMount } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { api, usersApi } from '#lib/api.js';
import {
  Ban,
  Check,
  Copy,
  KeyRound,
  MailCheck,
  Shield,
  ShieldCheck,
  Trash2,
  UserPlus,
} from '@lucide/svelte';
import { copyText } from '#lib/clipboard.js';
import { banBody, isBarred } from '#lib/ban.js';
import { refusalText, stepUpAborted, stepUpHeaders } from '#lib/step-up.svelte.js';
import { resolve } from '$app/paths';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import Pagination from '#lib/components/common/Pagination.svelte';
import { toast } from '#lib/stores/toast.svelte.js';
import CrudListPage from '#lib/components/common/CrudListPage.svelte';
import InlineEdit from '#lib/components/common/InlineEdit.svelte';
import '#lib/view/host.js';
import SchemaForm from '@zveltio/ui/view/SchemaForm.svelte';
import { auth } from '#lib/auth.svelte.js';
import type { FormSchema } from '@zveltio/sdk/extension';

// S3-02: schema-driven invite form so extensions can register form-alter
// hooks against `core:user-invite` (e.g. add `preferred_language`, hide
// `name` for tenants that don't want it, attach extra validators).
const inviteSchema: FormSchema = {
  id: 'core:user-invite',
  fields: [
    {
      name: 'email',
      type: 'email',
      label: m['common.col.email'](),
      required: true,
      placeholder: m['users.phEmail'](),
    },
    {
      name: 'name',
      type: 'text',
      label: m['users.nameOptional'](),
      placeholder: m['users.phName'](),
    },
    {
      name: 'role',
      type: 'select',
      label: m['common.col.role'](),
      required: true,
      options: [
        { value: 'member', label: m['roles.member']() },
        { value: 'manager', label: m['roles.manager']() },
        { value: 'admin', label: m['roles.admin']() },
      ],
    },
    {
      name: 'language',
      type: 'select',
      label: m['users.inviteLanguage'](),
      options: i18n.locales.map((code) => ({
        value: code,
        label: new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(code) ?? code,
      })),
    },
  ],
};
let inviteFormRef: { validateAll: () => boolean } | null = $state(null);

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let users = $state<any[]>([]);
let loading = $state(true);
let currentPage = $state(1);
let total = $state(0);
const LIMIT = 20;
let showInviteModal = $state(false);

// `?new=1` opens the create dialog.
//
// This is what lets the command palette DO something rather than only navigate:
// an action is a URL, so it also survives a bookmark, a paste into chat, and a
// reload — none of which a function call does. The parameter is read once on
// mount; leaving it in the address bar would reopen the dialog on every back
// navigation, so it is cleared as soon as it has been honoured.
$effect(() => {
  if (page.url.searchParams.get('new') === '1') {
    showInviteModal = true;
    const url = new URL(page.url.href);
    url.searchParams.delete('new');
    replaceState(url, {});
  }
});

let inviting = $state(false);
let search = $state('');

// Bulk-select state (L29). Set keeps O(1) membership checks; reset when
// the page changes or the user list reloads.
let selectedIds = $state<Set<string>>(new SvelteSet());
const selectedCount = $derived(selectedIds.size);
// The engine refuses to delete one's own account, so that row is not selectable.
const selectable = $derived(users.filter((u) => u.id !== auth.user?.id));
const allOnPageSelected = $derived(
  selectable.length > 0 && selectable.every((u) => selectedIds.has(u.id)),
);
const someOnPageSelected = $derived(selectedCount > 0 && !allOnPageSelected);
function toggleSelect(id: string) {
  const next = new SvelteSet(selectedIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds = next;
}
function toggleSelectAllOnPage() {
  const next = new SvelteSet(selectedIds);
  if (allOnPageSelected) {
    for (const u of selectable) next.delete(u.id);
  } else {
    for (const u of selectable) next.add(u.id);
  }
  selectedIds = next;
}
function clearSelection() {
  selectedIds = new SvelteSet();
}

// The search is the engine's: the browser holds one page of the list, so a
// filter here missed everyone on the other pages.
let searchTimer: ReturnType<typeof setTimeout> | undefined;
function onSearch(value: string) {
  search = value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    currentPage = 1;
    void loadUsers();
  }, 250);
}
onDestroy(() => clearTimeout(searchTimer));

const newInvite = () => ({ email: '', name: '', role: 'member', language: i18n.locale });
let inviteForm = $state(newInvite());
let confirmState = $state<{
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onconfirm: () => void;
}>({ open: false, title: '', message: '', onconfirm: () => {} });

onMount(async () => {
  await loadUsers();
});

let loadSeq = 0;
async function loadUsers() {
  // Only the last request counts: an earlier search may answer after a later one.
  const seq = ++loadSeq;
  loading = true;
  // A selection covers the rows on screen; one kept from another page would be
  // deleted unseen.
  clearSelection();
  try {
    // `page`, not `offset`: `/api/users` reads `page`, so the pager kept
    // fetching the first page whatever was clicked.
    const res = await usersApi.list({
      limit: LIMIT,
      page: currentPage,
      ...(search.trim() ? { search: search.trim() } : {}),
    });
    if (seq !== loadSeq) return;
    users = res.users;
    total = res.total;
  } catch (err) {
    if (seq !== loadSeq) return;
    // A rejection here used to leave an empty table and no explanation — the
    // same shape as a tenant that genuinely has no users.
    toast.error(err instanceof Error ? err.message : m['users.loadFailed']());
  } finally {
    if (seq === loadSeq) loading = false;
  }
}

// The engine creates the invitation whether or not it can send mail, and shows
// the link once: only its digest is stored.
let invited = $state<{ email: string; sent: boolean; url: string; until: string } | null>(null);
let inviteDoneOpen = $state(false);
let linkCopied = $state(false);

async function inviteUser() {
  if (inviteFormRef && !inviteFormRef.validateAll()) return;
  if (!inviteForm.email) return;
  inviting = true;
  try {
    const res = await usersApi.invite(inviteForm);
    invited = {
      email: inviteForm.email,
      sent: res.email_sent,
      url: res.invite_url,
      until: res.expires_at,
    };
    inviteDoneOpen = true;
    linkCopied = false;
    showInviteModal = false;
    inviteForm = newInvite();
    await loadUsers();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : m['users.inviteFailed']());
  } finally {
    inviting = false;
  }
}

async function renameUser(id: string, name: string) {
  try {
    await usersApi.update(id, { name });
  } catch (err) {
    // The row must not keep the new name when the server refused it.
    toast.error(err instanceof Error ? err.message : m['common.saveFailed']());
    return;
  }
  // Optimistic local update — keep the table reactive without a full reload.
  users = users.map((u) => (u.id === id ? { ...u, name } : u));
}

async function deleteUser(id: string, email: string) {
  confirmState = {
    open: true,
    title: m['confirm.deleteUser.title'](),
    message: m['users.deleteMsg']({ email }),
    confirmLabel: m['common.delete'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        await usersApi.delete(id);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : m['common.deleteFailed']());
      }
      await loadUsers();
    },
  };
}

// The engine decides who may (god: anyone else; an admin: ordinary users) and
// asks the actor for a step-up bound to this user.
function resetFactors(id: string, email: string) {
  confirmState = {
    open: true,
    title: m['users.resetFactors'](),
    message: m['users.resetFactorsMsg']({ email }),
    confirmLabel: m['users.resetFactors'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        const res = await api.fetch(`/api/users/${id}/factors/reset`, {
          method: 'POST',
          headers: await stepUpHeaders(`user.factors.reset:${id}`),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          throw new Error(refusalText(body, res.status));
        }
        toast.success(m['users.resetFactorsDone']({ email }));
      } catch (e) {
        if (stepUpAborted(e)) return;
        toast.error(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// For a person no mail reaches (ADR 0087). What the account holds is shown first:
// once confirmed, a password reset by mail no longer takes it out.
async function confirmAddress(id: string, email: string) {
  let holds: {
    password: boolean;
    passkeys: number;
    totp: boolean;
    api_keys: number;
    external_accounts: string[];
  };
  try {
    holds = (await usersApi.get(id)).user.holds;
  } catch (e) {
    toast.error(e instanceof Error ? e.message : String(e));
    return;
  }
  const held = [
    ...(holds.password ? [m['common.col.password']()] : []),
    ...(holds.passkeys ? [`${m['passkeys.title']()} (${holds.passkeys})`] : []),
    ...(holds.totp ? [m['totp.title']()] : []),
    ...(holds.api_keys ? [`${m['nav.apiKeys']()} (${holds.api_keys})`] : []),
    ...holds.external_accounts,
  ];
  confirmState = {
    open: true,
    title: m['users.confirmAddress'](),
    message: m['users.confirmAddressMsg']({ email, holds: held.join(', ') || '—' }),
    confirmLabel: m['users.confirmAddress'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        const res = await api.fetch(`/api/users/${id}/confirm-address`, {
          method: 'POST',
          headers: await stepUpHeaders(`user.confirm_address:${id}`),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          throw new Error(refusalText(body, res.status));
        }
        toast.success(m['users.confirmAddressDone']({ email }));
        await loadUsers();
      } catch (e) {
        if (stepUpAborted(e)) return;
        toast.error(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// Block / unblock (ADR 0066): same step-up as the factors reset; the engine
// refuses self and god, and its refusal is shown as is.
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
let banTarget = $state<any>(null);
let banOpen = $state(false);
let banPermanent = $state(true);
let banUntil = $state('');
let banReason = $state('');
let banError = $state('');
let banning = $state(false);

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function openBan(user: any) {
  banTarget = user;
  banPermanent = true;
  banUntil = '';
  banReason = '';
  banError = '';
  banOpen = true;
}

async function submitBan() {
  const r = banBody(banPermanent, banUntil, banReason, formatSettings().timezone);
  if ('error' in r) {
    banError = r.error === 'past' ? m['users.banPast']() : m['users.banInvalid']();
    return;
  }
  banError = '';
  const { id, email } = banTarget;
  banning = true;
  try {
    const res = await api.fetch(`/api/users/${id}/ban`, {
      method: 'POST',
      headers: { ...(await stepUpHeaders(`user.ban:${id}`)), 'Content-Type': 'application/json' },
      body: JSON.stringify(r.body),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      throw new Error(refusalText(body, res.status));
    }
    banOpen = false;
    toast.success(m['users.banDone']({ email }));
    await loadUsers();
  } catch (e) {
    if (stepUpAborted(e)) return;
    banError = e instanceof Error ? e.message : String(e);
  } finally {
    banning = false;
  }
}

function unbanUser(id: string, email: string) {
  confirmState = {
    open: true,
    title: m['users.unban'](),
    message: m['users.unbanMsg']({ email }),
    confirmLabel: m['users.unban'](),
    onconfirm: async () => {
      confirmState.open = false;
      try {
        const res = await api.fetch(`/api/users/${id}/unban`, {
          method: 'POST',
          headers: await stepUpHeaders(`user.unban:${id}`),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          throw new Error(refusalText(body, res.status));
        }
        toast.success(m['users.unbanDone']({ email }));
        await loadUsers();
      } catch (e) {
        if (stepUpAborted(e)) return;
        toast.error(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

async function deleteSelected() {
  const ids = Array.from(selectedIds);
  if (ids.length === 0) return;
  confirmState = {
    open: true,
    title: m['users.bulkDeleteTitle']({ count: ids.length }),
    message: m['users.bulkDeleteMsg']({ count: ids.length }),
    confirmLabel: m['common.deleteCount']({ count: ids.length }),
    onconfirm: async () => {
      confirmState.open = false;
      const results = await Promise.allSettled(ids.map((id) => usersApi.delete(id)));
      const failures = results.filter((r) => r.status === 'rejected').length;
      if (failures > 0) {
        toast.error(
          m['users.bulkDeleteSome']({
            done: ids.length - failures,
            count: ids.length,
            reason: failureReason(results),
          }),
        );
      } else {
        toast.success(m['users.bulkDeleteDone']({ count: ids.length }));
      }
      await loadUsers();
    },
  };
}

/** The first refusal's own words: a count alone does not say what to do next. */
function failureReason(results: PromiseSettledResult<unknown>[]): string {
  const first = results.find((r) => r.status === 'rejected');
  return first?.reason instanceof Error ? first.reason.message : m['common.deleteFailed']();
}

function formatDate(d?: string) {
  if (!d) return '—';
  return fmtDate(d);
}

// Role badges represent levels of access, NOT severity. Avoid badge-error
// (looks like a problem) and badge-warning (looks like attention needed).
// god → secondary (distinct, signals superuser-level access).
// admin → primary (the main authority role for normal operators).
// manager → info (mid-level).
// member → ghost (default, low-key — they're just regular users).
const ROLE_BADGES: Record<string, string> = {
  god: 'badge-secondary',
  admin: 'badge-primary',
  manager: 'badge-info',
  member: 'badge-ghost',
};

function roleColor(role: string) {
  return ROLE_BADGES[role] ?? 'badge-ghost';
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function confirmDelete(user: any) {
  deleteUser(user.id, user.email);
}
</script>

<CrudListPage
  title={m['nav.users']()}
  subtitle={m['users.subtitle']()}
  count={total}
  {loading}
  search={search}
  onSearchChange={onSearch}
  searchPlaceholder={m['users.searchPlaceholder']()}
  searchThreshold={0}
  actionLabel={m['users.inviteUser']()}
  actionIcon={UserPlus}
  onAction={() => (showInviteModal = true)}
  empty={{
    illustration: 'list',
    illustrationColor: 'text-primary',
    title: m['users.emptyTitle'](),
    description: m['users.emptyDesc'](),
    actionLabel: m['users.inviteUser'](),
    onAction: () => (showInviteModal = true),
  }}
>
  {#snippet headerExtras()}
    {#if selectedCount > 0}
      <div role="region" aria-label={m['common.bulkActions']()} class="card bg-primary/5 border border-primary/30">
        <div class="card-body p-3 flex flex-row items-center gap-3">
          <span class="text-sm">
            {m['common.selectedCount']({ count: selectedCount })}
          </span>
          <button type="button" class="btn btn-ghost btn-sm" onclick={clearSelection} aria-label={m['common.clearSelection']()}>{m['common.clear']()}</button>
          <div class="grow"></div>
          <button type="button" class="btn btn-error btn-sm gap-2" onclick={deleteSelected} aria-label={m['users.deleteSelected']()}>
            <Trash2 size={14} /> {m['data.deleteSelected']({ count: selectedCount })}
          </button>
        </div>
      </div>
    {/if}
  {/snippet}

  {#snippet noSearchMatch(query: string)}
    <p class="text-center py-10 text-sm text-base-content/65">{m['users.noMatch']({ query })}</p>
  {/snippet}

  {#snippet list()}
   <div class="card bg-base-100">
     <div class="overflow-x-auto">
       <table class="table table-sm w-full">
         <thead>
           <tr>
             <th class="w-8">
               <input
                 type="checkbox"
                 class="checkbox checkbox-xs"
                 checked={allOnPageSelected}
                 indeterminate={someOnPageSelected}
                 onchange={toggleSelectAllOnPage}
                 aria-label={m['users.selectAll']()}
               />
             </th>
             <th>{m['common.col.user']()}</th><th>{m['common.col.role']()}</th><th>{m['users.joined']()}</th><th class="text-right">{m['common.actions']()}</th>
           </tr>
         </thead>
         <tbody>
           {#each users as user (user.id)}
             <tr class="hover group {selectedIds.has(user.id) ? 'bg-primary/5' : ''}">
               <td>
                 {#if user.id !== auth.user?.id}
                   <input
                     type="checkbox"
                     class="checkbox checkbox-xs"
                     checked={selectedIds.has(user.id)}
                     onchange={() => toggleSelect(user.id)}
                     aria-label={m['users.selectItem']({ email: user.email })}
                   />
                 {/if}
               </td>
               <td>
                 <div class="flex items-center gap-2.5">
                   <div class="w-7 h-7 rounded-full bg-primary/15 text-primary flex items-center justify-center text-xs font-semibold">
                     {user.name?.charAt(0)?.toUpperCase() ?? '?'}
                   </div>
                   <div class="min-w-0">
                     <div class="text-sm font-medium">
                       <InlineEdit
                         value={user.name ?? ''}
                         label={m['users.editName']()}
                         placeholder="—"
                         onsave={(next) => renameUser(user.id, next)}
                       />
                     </div>
                     <div class="text-xs text-base-content/65">{user.email}</div>
                     {#if isBarred(user)}
                       <span class="badge badge-error badge-sm badge-outline mt-0.5">
                         {m['users.blocked']()}{user.banned_until ? ` ${m['users.blockedUntil']({ date: fmtDateTime(user.banned_until) })}` : ''}{user.ban_source && user.ban_source !== 'admin' ? ` ${m['users.blockedBy']({ source: user.ban_source })}` : ''}
                       </span>
                     {/if}
                   </div>
                 </div>
               </td>
               <td>
                 <span class="badge badge-sm {roleColor(user.role)}">
                   {user.role || 'member'}
                 </span>
               </td>
               <td class="text-xs text-base-content/65">{formatDate(user.createdAt)}</td>
               <td class="text-right">
                 <div class="flex gap-0.5 justify-end opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                   <a
                     href={resolve(`permissions?user=${user.id}`)}
                     class="btn btn-ghost btn-xs"
                     title={m['users.permsItem']({ email: user.email })}
                     aria-label={m['users.managePermsItem']({ email: user.email })}
                   >
                     <Shield size={13} />
                   </a>
                   {#if user.emailVerified === false}
                     <button type="button"
                       class="btn btn-ghost btn-xs"
                       onclick={() => confirmAddress(user.id, user.email)}
                       title={m['users.confirmAddress']()}
                       aria-label={m['users.confirmAddressItem']({ email: user.email })}
                     >
                       <MailCheck size={13} />
                     </button>
                   {/if}
                   {#if user.id !== auth.user?.id && user.role !== 'god'}
                     {#if isBarred(user)}
                       <button type="button"
                         class="btn btn-ghost btn-xs"
                         onclick={() => unbanUser(user.id, user.email)}
                         title={m['users.unban']()}
                         aria-label={m['users.unbanItem']({ email: user.email })}
                       >
                         <ShieldCheck size={13} />
                       </button>
                     {:else}
                       <button type="button"
                         class="btn btn-ghost btn-xs"
                         onclick={() => openBan(user)}
                         title={m['users.ban']()}
                         aria-label={m['users.banItem']({ email: user.email })}
                       >
                         <Ban size={13} />
                       </button>
                     {/if}
                   {/if}
                   {#if user.id !== auth.user?.id}
                     <button type="button"
                       class="btn btn-ghost btn-xs"
                       onclick={() => resetFactors(user.id, user.email)}
                       title={m['users.resetFactors']()}
                       aria-label={m['users.resetFactorsItem']({ email: user.email })}
                     >
                       <KeyRound size={13} />
                     </button>
                   <button type="button"
                     class="btn btn-ghost btn-xs text-error"
                     onclick={() => confirmDelete(user)}
                     title={m['users.remove']()}
                     aria-label={m['users.removeItem']({ email: user.email })}
                   >
                     <Trash2 size={13} />
                   </button>
                   {/if}
                 </div>
               </td>
             </tr>
           {/each}
         </tbody>
       </table>
     </div>
   </div>
  {/snippet}

  {#snippet pagination()}
    <Pagination {total} page={currentPage} limit={LIMIT} onchange={(p) => { currentPage = p; loadUsers(); }} />
  {/snippet}
</CrudListPage>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape') showInviteModal = false; }} />

{#if showInviteModal}
 <Modal bind:open={showInviteModal} title={m['dashboard.inviteUser']()} size="md" onSubmit={inviteUser}>

 <SchemaForm
   bind:this={inviteFormRef}
   formId="core:user-invite"
   schema={inviteSchema}
   bind:values={inviteForm}
   ctx={{ user: auth.user, mode: 'create' }}
 />

 <div class="modal-action">
 <button type="button" class="btn btn-ghost" onclick={() => (showInviteModal = false)}>{m['common.cancel']()}</button>
 <button type="submit" class="btn btn-primary" disabled={inviting}>
 {#if inviting}<span class="loading loading-spinner loading-sm"></span>{/if}
 {m['users.sendInvite']()}
 </button>
 </div>
 </Modal>
{/if}

{#if inviteDoneOpen && invited}
 <Modal bind:open={inviteDoneOpen} title={m['users.invitedTitle']()} size="md">
 <p class="text-sm mb-3">
 {invited.sent ? m['users.invitedSent']({ email: invited.email }) : m['users.invitedNoMail']({ email: invited.email })}
 </p>
 <div class="flex gap-2">
 <input class="input input-bordered input-sm grow font-mono" readonly value={invited.url} aria-label={m['users.inviteLink']()} onfocus={(e) => e.currentTarget.select()} />
 <button type="button" class="btn btn-sm btn-primary" onclick={async () => { linkCopied = await copyText(invited?.url ?? ''); }}>
 {#if linkCopied}<Check size={14} />{:else}<Copy size={14} />{/if}
 {m['common.copyShort']()}
 </button>
 </div>
 <p class="text-xs text-base-content/65 mt-2">{m['users.inviteLinkHint']({ date: fmtDateTime(invited.until) })} {m['users.inviteLinkNote']()}</p>
 <div class="modal-action">
 <button type="button" class="btn btn-ghost" onclick={() => (inviteDoneOpen = false)}>{m['common.close']()}</button>
 </div>
 </Modal>
{/if}

{#if banOpen && banTarget}
 <Modal bind:open={banOpen} title={m['users.banTitle']()} size="md" onSubmit={submitBan}>
 <p class="text-sm mb-3">{banTarget.email}</p>
 <fieldset class="mb-3">
 <label class="label cursor-pointer justify-start gap-2">
 <input type="radio" class="radio radio-sm" name="ban-mode" checked={banPermanent} onchange={() => (banPermanent = true)} />
 <span>{m['users.banPermanent']()}</span>
 </label>
 <label class="label cursor-pointer justify-start gap-2">
 <input type="radio" class="radio radio-sm" name="ban-mode" checked={!banPermanent} onchange={() => (banPermanent = false)} />
 <span>{m['users.banUntil']()}</span>
 </label>
 {#if !banPermanent}
 <input type="datetime-local" class="input input-bordered input-sm mt-1" bind:value={banUntil} aria-label={m['users.banUntil']()} required />
 {/if}
 </fieldset>
 <label class="form-control mb-3">
 <span class="label-text mb-1">{m['users.banReason']()}</span>
 <textarea class="textarea textarea-bordered w-full" maxlength="500" rows="2" bind:value={banReason}></textarea>
 </label>
 <p class="text-sm mb-3">{m['users.banPush']()}</p>
 {#if banError}<p class="text-error text-sm" role="alert">{banError}</p>{/if}
 <div class="modal-action">
 <button type="button" class="btn btn-ghost" onclick={() => (banOpen = false)}>{m['common.cancel']()}</button>
 <button type="submit" class="btn btn-error" disabled={banning}>
 {#if banning}<span class="loading loading-spinner loading-sm"></span>{/if}
 {m['users.banConfirm']()}
 </button>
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
