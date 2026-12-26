<script lang="ts">
import type { FirstFactor } from '@zveltio/ui/step-up';
import { authPost } from '#lib/auth-post.js';
import { m } from '#lib/i18n.svelte.js';
import { stepUp, StepUpCancelled } from '#lib/step-up.svelte.js';
import AuthenticatorSetup from './AuthenticatorSetup.svelte';
import BackupCodes from './BackupCodes.svelte';

/**
 * The account's authenticator app: turn it on, off, or ask for new backup codes.
 * Turning it off and new codes need a code from the app itself (the step-up
 * dialog in the workspace layout), and the password where the account has one.
 */
let {
  enabled,
  hasPassword,
  onchanged,
}: { enabled: boolean; hasPassword: boolean; onchanged: () => void } = $props();

let open = $state<'setup' | 'disable' | 'codes' | 'new-codes' | null>(null);
let first = $state<FirstFactor | null>(null);
let phase = $state<'start' | 'verify' | 'saved'>('start');
let password = $state('');
let codes = $state<string[]>([]);
let problem = $state<string | null>(null);
let busy = $state(false);

async function run(action: () => Promise<void>): Promise<void> {
  problem = null;
  busy = true;
  try {
    await action();
  } catch (e) {
    if (!(e instanceof StepUpCancelled)) problem = e instanceof Error ? e.message : String(e);
  } finally {
    busy = false;
  }
}

function close() {
  open = null;
  password = '';
  codes = [];
  problem = null;
}

const start = () =>
  run(async () => {
    first = await stepUp.firstFactor('factor.totp.add');
    phase = 'start';
    open = 'setup';
  });

const confirm = () =>
  run(async () => {
    const body = password ? { password } : {};
    if (open === 'disable') {
      await authPost('/two-factor/disable', body, await stepUp.headers('factor.totp.disable'));
      close();
      onchanged();
    } else {
      const made = await authPost(
        '/two-factor/generate-backup-codes',
        body,
        await stepUp.headers('factor.backup-codes.regenerate'),
      );
      codes = (made.backupCodes as string[] | undefined) ?? [];
      password = '';
      open = 'new-codes';
    }
  });
</script>

<div class="card bg-base-100 shadow">
  <div class="card-body gap-3">
    <h2 class="card-title">
      {m['account.second_factor']()}
      <span class={['badge badge-sm', enabled ? 'badge-success' : 'badge-ghost']}>
        {enabled ? m['account.on']() : m['account.off']()}
      </span>
    </h2>
    <p class="text-sm text-base-content/70">{m['account.second_factor_intro']()}</p>
    {#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}

    {#if open === 'setup'}
      <div class="flex flex-col gap-3">
        <AuthenticatorSetup
          {first}
          hasPassword={hasPassword && first !== 'recent_sign_in'}
          bind:phase
          ondone={() => {
            close();
            onchanged();
          }}
        />
      </div>
    {:else if open === 'new-codes'}
      <BackupCodes {codes} ondone={close} />
    {:else if open}
      <p class="text-sm">
        {open === 'disable' ? m['account.disable_app_intro']() : m['account.new_codes_intro']()}
      </p>
      <form
        class="space-y-3"
        onsubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        {#if hasPassword}
          <label class="floating-label">
            <span>{m['auth.password']()}</span>
            <input
              class="input w-full"
              type="password"
              autocomplete="current-password"
              placeholder={m['auth.password']()}
              bind:value={password}
              required
            />
          </label>
        {/if}
        <div class="flex justify-end gap-2">
          <button type="button" class="btn btn-ghost" onclick={close}>{m['common.cancel']()}</button>
          <button class={['btn', open === 'disable' ? 'btn-error' : 'btn-primary']} disabled={busy}>
            {open === 'disable' ? m['account.disable_app']() : m['account.new_codes']()}
          </button>
        </div>
      </form>
    {:else}
      <div class="flex flex-wrap justify-end gap-2">
        {#if enabled}
          <button class="btn" onclick={() => (open = 'codes')}>{m['account.new_codes']()}</button>
          <button class="btn btn-ghost text-error" onclick={() => (open = 'disable')}>
            {m['account.disable_app']()}
          </button>
        {:else}
          <button class="btn btn-primary" onclick={start} disabled={busy}>
            {m['secondFactor.set_up']()}
          </button>
        {/if}
      </div>
    {/if}
    {#if open === 'setup' && phase !== 'saved'}
      <button class="btn btn-ghost btn-sm self-end" onclick={close}>{m['common.cancel']()}</button>
    {/if}
  </div>
</div>
