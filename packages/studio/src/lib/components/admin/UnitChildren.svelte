<script lang="ts">
/**
 * The units directly below the one one is in, for its owner or administrator
 * (ADR 0110): make one, as many as the installation allows, and invite its first
 * administrator, again while nobody has joined. Shown where there is one or where
 * one may be made.
 */
import { MailPlus, Plus } from '@lucide/svelte';
import { onMount } from 'svelte';
import { api } from '#lib/api.js';
import Modal from '#lib/components/common/Modal.svelte';
import SectionCard from '#lib/components/common/SectionCard.svelte';
import { i18n, m } from '#lib/i18n.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';

type Child = {
  id: string;
  name: string;
  slug: string;
  status: string;
  awaiting_first_admin: boolean;
};
const CHILDREN = '/api/tenants/current/children';
const id = $props.id();

let children = $state<Child[]>([]);
let limit = $state(0);
/** What the form is for: a new unit, or the one whose administrator is invited again. */
let open = $state<'new' | Child>();
let form = $state({ name: '', slug: '', email: '', language: '' });
let sending = $state(false);
let problem = $state('');

const full = $derived(children.length >= limit);
const reason = (e: unknown) => (e instanceof Error ? e.message : m['common.failed']());
const languageName = (code: string) =>
  new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(code) ?? code;

async function load() {
  try {
    const r = await api.get<{ children: Child[]; child_limit: number }>(CHILDREN);
    children = r.children;
    limit = r.child_limit;
  } catch (e) {
    toast.error(reason(e));
  }
}
onMount(load);

function start(what: 'new' | Child) {
  form = { name: '', slug: '', email: '', language: '' };
  problem = '';
  open = what;
}

async function send() {
  const what = open;
  if (!what) return;
  sending = true;
  problem = '';
  const email = form.email.trim();
  const language = form.language ? { language: form.language } : {};
  try {
    if (what === 'new') {
      const name = form.name.trim();
      const r = await api.post<{ invited: boolean }>(CHILDREN, {
        name,
        slug: form.slug.trim(),
        admin_email: email,
        ...language,
      });
      if (r.invited) toast.success(m['members.belowCreated']({ name }));
      else toast.error(m['members.belowNotInvited']({ name }));
    } else {
      await api.post(`${CHILDREN}/${what.id}/invitation`, { email, ...language });
      toast.success(m['members.invited']({ email }));
    }
    open = undefined;
    await load();
  } catch (e) {
    problem = reason(e);
  } finally {
    sending = false;
  }
}
</script>

{#if limit > 0 || children.length > 0}
  <SectionCard title={m['members.below']()}>
    <div class="flex flex-wrap items-center gap-3">
      <p class="min-w-0 flex-1 text-sm text-base-content/70">
        {full ? m['members.belowFull']() : m['members.belowHint']()}
      </p>
      <span class="text-sm tabular-nums text-base-content/65">{children.length} / {limit}</span>
      <button class="btn btn-sm gap-2" disabled={full} onclick={() => start('new')}>
        <Plus size={14} />
        {m['members.belowNew']()}
      </button>
    </div>
    {#if children.length > 0}
      <ul class="mt-3 divide-y divide-base-200">
        {#each children as child (child.id)}
          <li class="flex flex-wrap items-center gap-3 py-3">
            <div class="min-w-0 flex-1">
              <div class="truncate font-medium">{child.name}</div>
              <div class="truncate font-mono text-xs text-base-content/65">{child.slug}</div>
            </div>
            {#if child.status === 'suspended'}
              <span class="badge badge-sm badge-warning">{m['tenants.statusSuspended']()}</span>
            {/if}
            {#if child.awaiting_first_admin}
              <span class="text-sm text-base-content/65">{m['members.belowWaits']()}</span>
              <button
                class="btn btn-ghost btn-sm gap-2"
                aria-label={m['members.inviteAgainItem']({ name: child.name })}
                onclick={() => start(child)}
              >
                <MailPlus size={14} />
                {m['members.inviteAgain']()}
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </SectionCard>
{/if}

{#if open}
  <Modal
    open
    title={open === 'new' ? m['members.belowNew']() : m['members.inviteAgainItem']({ name: open.name })}
    size="md"
    onSubmit={send}
    onClose={() => (open = undefined)}
  >
    <div class="space-y-3">
      {#if open === 'new'}
        <div>
          <label class="label text-sm" for="{id}-name">{m['common.col.name']()}</label>
          <input id="{id}-name" class="input input-bordered w-full" bind:value={form.name} required maxlength="200" autocomplete="off" />
        </div>
        <div>
          <label class="label text-sm" for="{id}-slug">{m['common.col.slug']()}</label>
          <input
            id="{id}-slug"
            class="input input-bordered w-full font-mono"
            bind:value={form.slug}
            required
            maxlength="63"
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            aria-describedby="{id}-slug-hint"
            autocomplete="off"
          />
          <p id="{id}-slug-hint" class="mt-1 text-xs text-base-content/65">{m['members.belowSlugHint']()}</p>
        </div>
      {/if}
      <div>
        <label class="label text-sm" for="{id}-email">{m['members.belowAdmin']()}</label>
        <input id="{id}-email" type="email" class="input input-bordered w-full" bind:value={form.email} required maxlength="320" autocomplete="off" />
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
      <button type="button" class="btn btn-ghost" onclick={() => (open = undefined)}>{m['common.cancel']()}</button>
      <button type="submit" class="btn btn-primary" disabled={sending}>
        {#if sending}<span class="loading loading-spinner loading-sm"></span>{/if}
        {open === 'new' ? m['common.create']() : m['users.sendInvite']()}
      </button>
    </div>
  </Modal>
{/if}
