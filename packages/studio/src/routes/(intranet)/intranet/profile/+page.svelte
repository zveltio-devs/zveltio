<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { fmtDate } from '#lib/stores/format.svelte.js';
import { onMount } from 'svelte';
import { auth } from '#lib/auth.svelte.js';
import { api } from '#lib/api.js';
import { User as UserIcon, Save, Mail, Calendar } from '@lucide/svelte';
import PasswordSection from '#lib/components/common/PasswordSection.svelte';
import { toast } from '#lib/stores/toast.svelte.js';

let name = $state('');
let email = $state('');
let saving = $state(false);

onMount(async () => {
  await auth.init();
  name = auth.user?.name ?? '';
  email = auth.user?.email ?? '';
});

async function saveProfile() {
  if (!name.trim()) {
    toast.error(m['common.nameRequired']());
    return;
  }
  saving = true;
  try {
    // Better-Auth update-user endpoint
    const res = await api.fetch('/api/auth/update-user', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast.success(m['profile.updated']());
    await auth.init();
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  } catch (e: any) {
    toast.error(e.message ?? m['common.failed']());
  } finally {
    saving = false;
  }
}
</script>

<div class="space-y-6 max-w-2xl">

  <div>
    <h1 class="text-xl font-semibold flex items-center gap-2">
      <UserIcon size={18} class="text-primary" /> {m['portal.myProfile']()}
    </h1>
    <p class="text-sm text-base-content/65 mt-0.5">{m['portal.profileHint']()}</p>
  </div>

  <!-- Header card -->
  <div class="card bg-base-200 border border-base-300">
    <div class="card-body p-5 flex-row items-center gap-4">
      <div class="w-16 h-16 rounded-full bg-primary text-primary-content flex items-center justify-center text-2xl font-bold shrink-0">
        {auth.user?.name?.charAt(0).toUpperCase() ?? 'U'}
      </div>
      <div class="flex-1 min-w-0">
        <p class="font-semibold text-base">{auth.user?.name ?? m['common.col.user']()}</p>
        <p class="text-sm text-base-content/65 flex items-center gap-1.5"><Mail size={12} /> {auth.user?.email ?? '—'}</p>
        {#if auth.user?.createdAt}
          <p class="text-xs text-base-content/65 mt-1 flex items-center gap-1.5">
            <Calendar size={11} /> {m['users.joined']()} {fmtDate(auth.user.createdAt)}
          </p>
        {/if}
      </div>
    </div>
  </div>

  <!-- Edit profile -->
  <div class="card bg-base-200 border border-base-300">
    <div class="card-body p-5 gap-4">
      <h2 class="font-semibold text-sm">{m['portal.accountInfo']()}</h2>

      <div class="form-control">
        <label class="label py-1" for="profile-name"><span class="label-text text-xs">{m['common.col.name']()}</span></label>
        <input id="profile-name" type="text" bind:value={name} class="input input-sm input-bordered w-full" />
      </div>

      <div class="form-control">
        <label class="label py-1" for="profile-email"><span class="label-text text-xs">{m['account.email']()}</span></label>
        <input id="profile-email" type="email" value={email} disabled class="input input-sm input-bordered w-full opacity-60" />
        <span class="label-text-alt text-xs text-base-content/65 mt-1">{m['portal.emailByAdmin']()}</span>
      </div>

      <button class="btn btn-primary btn-sm w-fit gap-1.5" onclick={saveProfile} disabled={saving}>
        {#if saving}<span class="loading loading-spinner loading-xs"></span>{:else}<Save size={13} />{/if}
        {m['common.save']()}
      </button>
    </div>
  </div>

  <PasswordSection />
</div>
