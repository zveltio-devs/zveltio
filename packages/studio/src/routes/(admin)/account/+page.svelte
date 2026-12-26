<script lang="ts">
import { api } from '#lib/api.js';
import { ENGINE_URL } from '#lib/config.js';
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { auth } from '#lib/auth.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import PageHeader from '#lib/components/common/PageHeader.svelte';
import PasswordSection from '#lib/components/common/PasswordSection.svelte';
import PasskeysSection from '#lib/components/common/PasskeysSection.svelte';
import TotpSection from '#lib/components/common/TotpSection.svelte';
import Slot from '#lib/components/common/Slot.svelte';
import { Download, User as UserIcon, Save } from '@lucide/svelte';

let name = $state('');
let email = $state('');
let saving = $state(false);

onMount(async () => {
  await auth.init();
  name = auth.user?.name ?? '';
  email = auth.user?.email ?? '';
});

async function saveProfile(): Promise<void> {
  if (!name.trim()) {
    toast.error(m['common.nameRequired']());
    return;
  }
  saving = true;
  try {
    const res = await api.fetch('/api/auth/update-user', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() }),
    });
    if (!res.ok) {
      // The engine's own message, not `HTTP 400` — it says which field was
      // refused, and this is the only place a person can act on that.
      const body = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
      throw new Error(body.detail ?? body.error ?? `HTTP ${res.status}`);
    }
    toast.success(m['profile.updated']());
    await auth.init();
  } catch (e) {
    toast.error(e instanceof Error ? e.message : m['profile.updateFailed']());
  } finally {
    saving = false;
  }
}
</script>

<div class="space-y-6 max-w-2xl">
  <PageHeader title={m['acct.title']()} subtitle={m['acct.subtitle']()} />

  <!-- Profile -->
  <section class="card bg-base-100">
    <div class="card-body">
      <div class="flex items-start gap-3">
        <div class="p-2 bg-primary/10 rounded-lg shrink-0">
          <UserIcon size={20} class="text-primary" />
        </div>
        <div class="flex-1">
          <h2 class="card-title text-base">{m['acct.profile']()}</h2>
          <p class="text-sm text-base-content/65 mt-0.5">{m['acct.profileDesc']()}</p>
        </div>
      </div>

      <div class="space-y-3 mt-4">
        <div class="form-control">
          <label class="label" for="acct-name"><span class="label-text">{m['common.col.name']()}</span></label>
          <input
            id="acct-name"
            type="text"
            class="input input-bordered w-full"
            bind:value={name}
            placeholder={m['acct.yourNamePh']()}
          />
        </div>
        <div class="form-control">
          <label class="label" for="acct-email"><span class="label-text">{m['common.col.email']()}</span></label>
          <input
            id="acct-email"
            type="email"
            class="input input-bordered w-full"
            value={email}
            disabled
          />
        </div>
        <div class="flex justify-end">
          <button class="btn btn-primary btn-sm gap-1.5" onclick={saveProfile} disabled={saving}>
            <Save size={14} />
            {saving ? m['common.saving']() : m['acct.saveProfile']()}
          </button>
        </div>
      </div>
    </div>
  </section>

  <PasswordSection />

  <!-- Passkeys -->
  <PasskeysSection />

  <!-- Authenticator app: the only second factor that works without a domain. -->
  <TotpSection />

  <section class="card bg-base-100">
    <div class="card-body">
      <h2 class="card-title text-base">{m['acct.myData']()}</h2>
      <p class="text-sm text-base-content/65">{m['acct.myDataDesc']()}</p>
      <div class="flex justify-end">
        <a class="btn btn-sm gap-1.5" href="{ENGINE_URL}/api/me/export" download="my-data.json"><Download size={14} />{m['acct.myDataDownload']()}</a>
      </div>
    </div>
  </section>

  <!-- S3-03: slot for extensions to add account-page sections (e.g.
       API keys, audit log, organization membership). Renders below the
       built-in sections. ctx exposes the current user. -->
  <Slot name="account.sections" ctx={{ user: auth.user }} />
</div>
