<script lang="ts">
import { type Passkey, passkeysSupported } from '@zveltio/ui/passkeys';
import { type DateStyle, dateText } from '@zveltio/ui/dates';
import type { FirstFactor } from '@zveltio/ui/step-up';
import { m } from '#lib/i18n.svelte.js';
import { passkeyProblem, passkeys } from '#lib/passkeys.js';
import { stepUp } from '#lib/step-up.svelte.js';
import ConfirmOwnAddress from './ConfirmOwnAddress.svelte';

/**
 * The account's passkeys: list, add, delete. The first factor of an account is
 * confirmed with its password or a fresh sign-in; a later one, and a deletion,
 * with the step-up dialog in the workspace layout.
 */
let { dates }: { dates: DateStyle } = $props();

const supported = passkeysSupported('create');

let list = $state<Passkey[]>([]);
/** The form is open; what confirms it is the account's owner. */
let adding = $state(false);
let first = $state<FirstFactor | null>(null);
let name = $state('');
let password = $state('');
let removing = $state<Passkey | null>(null);
let problem = $state<string | null>(null);
let busy = $state(false);

async function run(action: () => Promise<void>): Promise<void> {
  problem = null;
  busy = true;
  try {
    await action();
  } catch (e) {
    problem = passkeyProblem(e);
  } finally {
    busy = false;
  }
}

const load = async () => {
  list = await passkeys.list();
};
$effect(() => {
  void run(load);
});

function close() {
  adding = false;
  removing = null;
  name = '';
  password = '';
  problem = null;
}

const start = () =>
  run(async () => {
    first = await stepUp.firstFactor('factor.passkey.add');
    adding = true;
  });

const add = () =>
  run(async () => {
    if (first === 'password') await passkeys.checkPassword(password);
    await passkeys.add(
      name.trim() || m['passkeys.unnamed'](),
      first === null
        ? { headers: await stepUp.headers('factor.passkey.add') }
        : { password: password || undefined },
    );
    close();
    await load();
  });

const remove = (pk: Passkey) =>
  run(async () => {
    await passkeys.remove(pk.id, await stepUp.headers('factor.passkey.remove'));
    close();
    await load();
  });
</script>

<div class="card bg-base-100 shadow">
  <div class="card-body gap-3">
    <h2 class="card-title">{m['passkeys.title']()}</h2>
    <p class="text-sm text-base-content/70">{m['passkeys.intro']()}</p>
    {#if problem}<div role="alert" class="alert alert-error text-sm">{problem}</div>{/if}

    <ul class="divide-y divide-base-300">
      {#each list as pk (pk.id)}
        <li class="py-2 flex flex-wrap items-center gap-3 text-sm">
          <div class="flex-1 min-w-0 wrap-anywhere">
            <div>{pk.name ?? m['passkeys.unnamed']()}</div>
            <div class="text-base-content/60 text-xs">
              {m['passkeys.added']({ date: dateText(pk.createdAt, dates) })}
            </div>
          </div>
          {#if removing?.id === pk.id}
            <p class="basis-full">{m['passkeys.deleteConfirm']()}</p>
            <button class="btn btn-ghost btn-sm" onclick={close}>{m['common.cancel']()}</button>
            <button class="btn btn-error btn-sm" disabled={busy} onclick={() => remove(pk)}>
              {m['passkeys.delete']()}
            </button>
          {:else}
            <button class="btn btn-ghost btn-xs text-error" onclick={() => (removing = pk)}>
              {m['passkeys.delete']()}
            </button>
          {/if}
        </li>
      {:else}
        <li class="py-2 text-sm text-base-content/60">{m['passkeys.none']()}</li>
      {/each}
    </ul>

    {#if adding && first === 'confirm_address'}
      <ConfirmOwnAddress />
    {:else if adding && first === 'sign_in_again'}
      <p class="text-sm">{m['account.sign_in_again']()}</p>
    {:else if adding}
      <form
        class="space-y-3"
        onsubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <label class="floating-label">
          <span>{m['passkeys.name']()}</span>
          <input class="input w-full" maxlength="100" placeholder={m['passkeys.name']()} bind:value={name} />
        </label>
        {#if first === 'password'}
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
          <button class="btn btn-primary" disabled={busy}>{m['passkeys.add']()}</button>
        </div>
      </form>
    {:else if supported}
      <div class="flex justify-end">
        <button class="btn btn-primary" onclick={start} disabled={busy}>{m['passkeys.add']()}</button>
      </div>
    {/if}
  </div>
</div>
