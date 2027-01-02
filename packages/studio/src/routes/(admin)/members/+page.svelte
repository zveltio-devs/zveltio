<script lang="ts">
/**
 * The people of the unit one is in, for its owner or administrator (ADR 0105):
 * their roles, who was invited and has not answered, and a new invitation.
 * Accounts stay with the installation's administrator, on the Users screen.
 */
import { Building2, Trash2, UserPlus, X } from '@lucide/svelte';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import { auth } from '#lib/auth.svelte.js';
import UnitChildren from '#lib/components/admin/UnitChildren.svelte';
import ConfirmModal from '#lib/components/common/ConfirmModal.svelte';
import EmptyState from '#lib/components/common/EmptyState.svelte';
import Modal from '#lib/components/common/Modal.svelte';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import PageSpinner from '#lib/components/common/PageSpinner.svelte';
import SectionCard from '#lib/components/common/SectionCard.svelte';
import { i18n, m } from '#lib/i18n.svelte.js';
import { fmtDate, fmtDateTime } from '#lib/stores/format.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

type Role = 'owner' | 'admin' | 'manager' | 'member' | 'viewer';
type Member = { user_id: string; email: string; name: string; role: Role; joined_at: string };
type Invitation = {
  id: string;
  email: string;
  role: Role;
  invited_by_name: string | null;
  expires_at: string;
};

const ROLES: Record<Role, () => string> = {
  owner: m['members.role.owner'],
  admin: m['roles.admin'],
  manager: m['roles.manager'],
  member: m['roles.member'],
  viewer: m['members.role.viewer'],
};
const MEMBERS = '/api/tenants/current/members';
const INVITATIONS = '/api/tenants/current/invitations';
const id = $props.id();

let members = $state<Member[]>([]);
let invitations = $state<Invitation[]>([]);
let loading = $state(true);
let error = $state('');
/** The engine's refusal: they administer another unit than the one they stand in. */
let elsewhere = $state(false);
let inviting = $state(false);
let sending = $state(false);
let problem = $state('');
let form = $state({ email: '', name: '', role: 'member' as Role, language: '' });
let confirm = $state<{
  title: string;
  message: string;
  label: string;
  run: () => Promise<unknown>;
}>();

/** Only an owner gives or changes an owner's role; the engine refuses the rest. */
const owner = $derived(
  auth.user?.role === 'god' ||
    members.some((p) => p.user_id === auth.user?.id && p.role === 'owner'),
);
const mayGive = $derived(
  (Object.keys(ROLES) as Role[]).filter((role) => owner || role !== 'owner'),
);
const mayChange = (role: Role) => owner || role !== 'owner';
const reason = (e: unknown) => (e instanceof Error ? e.message : m['common.failed']());
const languageName = (code: string) =>
  new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(code) ?? code;

async function load() {
  error = '';
  try {
    const [people, waiting] = await Promise.all([
      api.get<{ members: Member[] }>(MEMBERS),
      api.get<{ invitations: Invitation[] }>(INVITATIONS),
    ]);
    members = people.members;
    invitations = waiting.invitations;
  } catch (e) {
    if ((e as { status?: number }).status === 403) elsewhere = true;
    else error = reason(e);
  } finally {
    loading = false;
  }
}
onMount(load);

/** What the engine refused is shown, and the list says again what holds. */
async function change(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (e) {
    toast.error(reason(e));
  }
  await load();
}

function openInvite() {
  form = { email: '', name: '', role: 'member', language: '' };
  problem = '';
  inviting = true;
}

async function invite() {
  sending = true;
  problem = '';
  try {
    await api.post(INVITATIONS, {
      email: form.email.trim(),
      role: form.role,
      ...(form.name.trim() ? { name: form.name.trim() } : {}),
      ...(form.language ? { language: form.language } : {}),
    });
    toast.success(m['members.invited']({ email: form.email.trim() }));
    inviting = false;
    await load();
  } catch (e) {
    problem = reason(e);
  } finally {
    sending = false;
  }
}

const askRemove = (p: Member) => {
  confirm = {
    title: m['tenants.removeMember'](),
    message: m['members.removeMsg']({ email: p.email }),
    label: m['common.remove'](),
    run: () => api.delete(`${MEMBERS}/${encodeURIComponent(p.user_id)}`),
  };
};
const askWithdraw = (i: Invitation) => {
  confirm = {
    title: m['members.withdraw'](),
    message: m['members.withdrawMsg']({ email: i.email }),
    label: m['members.withdraw'](),
    run: () => api.delete(`${INVITATIONS}/${i.id}`),
  };
};
</script>

<div class="space-y-6">
  <PageHeader
    title={m['nav.members']()}
    subtitle={m['members.subtitle']()}
    count={loading || elsewhere ? null : members.length}
  >
    {#if !loading && !elsewhere && !error}
      <button class="btn btn-primary btn-sm gap-2" onclick={openInvite}>
        <UserPlus size={14} />
        {m['members.invite']()}
      </button>
    {/if}
  </PageHeader>

  {#if loading}
    <PageSpinner py={20} />
  {:else if elsewhere}
    <EmptyState
      icon={Building2}
      title={m['dashboard.unitElsewhere']()}
      description={m['dashboard.unitElsewhereHint']()}
    />
  {:else if error}
    <div class="alert alert-error" role="alert">{error}</div>
  {:else}
    <SectionCard padding={false}>
      <div class="overflow-x-auto">
        <table class="table">
          <thead>
            <tr>
              <th>{m['common.col.name']()}</th>
              <th>{m['common.col.role']()}</th>
              <th>{m['users.joined']()}</th>
              <th><span class="sr-only">{m['common.actions']()}</span></th>
            </tr>
          </thead>
          <tbody>
            {#each members as p (p.user_id)}
              <tr>
                <td>
                  <div class="font-medium">{p.name}</div>
                  <div class="text-xs text-base-content/65">{p.email}</div>
                </td>
                <td>
                  {#if mayChange(p.role)}
                    <select
                      class="select select-bordered select-sm min-w-32"
                      aria-label={m['members.roleOf']({ email: p.email })}
                      value={p.role}
                      onchange={(e) => {
                        const select = e.currentTarget;
                        const role = select.value;
                        // The list says which role holds, not what was picked.
                        select.value = p.role;
                        return change(() =>
                          api.patch(`${MEMBERS}/${encodeURIComponent(p.user_id)}`, { role }),
                        );
                      }}
                    >
                      {#each mayGive as role (role)}
                        <option value={role}>{ROLES[role]()}</option>
                      {/each}
                    </select>
                  {:else}
                    {ROLES[p.role]()}
                  {/if}
                </td>
                <td class="text-sm">{fmtDate(p.joined_at)}</td>
                <td class="text-right">
                  {#if mayChange(p.role)}
                    <button
                      class="btn btn-ghost btn-sm btn-square text-error"
                      aria-label={m['users.removeItem']({ email: p.email })}
                      onclick={() => askRemove(p)}
                    >
                      <Trash2 size={15} />
                    </button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </SectionCard>

    {#if invitations.length > 0}
      <SectionCard title={m['members.waiting']()} padding={false}>
        <ul class="divide-y divide-base-200">
          {#each invitations as i (i.id)}
            <li class="flex flex-wrap items-center gap-3 px-4 py-3">
              <div class="min-w-0 flex-1">
                <div class="truncate font-medium">{i.email}</div>
                <div class="text-xs text-base-content/65">
                  {[ROLES[i.role](), i.invited_by_name, m['members.until']({ date: fmtDateTime(i.expires_at) })]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              </div>
              {#if mayChange(i.role)}
                <button
                  class="btn btn-ghost btn-sm gap-2"
                  aria-label={m['members.withdrawItem']({ email: i.email })}
                  onclick={() => askWithdraw(i)}
                >
                  <X size={14} />
                  {m['members.withdraw']()}
                </button>
              {/if}
            </li>
          {/each}
        </ul>
      </SectionCard>
    {/if}

    <UnitChildren />
  {/if}
</div>

{#if inviting}
  <Modal bind:open={inviting} title={m['members.invite']()} size="md" onSubmit={invite}>
    <div class="space-y-3">
      <p class="text-sm text-base-content/70">{m['members.inviteHint']()}</p>
      <div>
        <label class="label text-sm" for="{id}-email">{m['common.col.email']()}</label>
        <input id="{id}-email" type="email" class="input input-bordered w-full" bind:value={form.email} required maxlength="320" autocomplete="off" />
      </div>
      <div>
        <label class="label text-sm" for="{id}-name">{m['users.nameOptional']()}</label>
        <input id="{id}-name" class="input input-bordered w-full" bind:value={form.name} maxlength="200" autocomplete="off" />
      </div>
      <div>
        <label class="label text-sm" for="{id}-role">{m['common.col.role']()}</label>
        <select id="{id}-role" class="select select-bordered w-full" bind:value={form.role}>
          {#each mayGive as role (role)}
            <option value={role}>{ROLES[role]()}</option>
          {/each}
        </select>
      </div>
      <div>
        <label class="label text-sm" for="{id}-language">{m['users.inviteLanguage']()}</label>
        <select id="{id}-language" class="select select-bordered w-full" bind:value={form.language}>
          <option value="">—</option>
          {#each i18n.locales as code (code)}
            <option value={code}>{languageName(code)}</option>
          {/each}
        </select>
      </div>
      {#if problem}<p class="text-sm text-error" role="alert">{problem}</p>{/if}
    </div>
    <div class="modal-action">
      <button type="button" class="btn btn-ghost" onclick={() => (inviting = false)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary" disabled={sending}>
        {#if sending}<span class="loading loading-spinner loading-sm"></span>{/if}
        {m['users.sendInvite']()}
      </button>
    </div>
  </Modal>
{/if}

{#if confirm}
  <ConfirmModal
    open
    title={confirm.title}
    message={confirm.message}
    confirmLabel={confirm.label}
    onconfirm={() => {
      const run = confirm?.run;
      confirm = undefined;
      if (run) void change(run);
    }}
    oncancel={() => (confirm = undefined)}
  />
{/if}
