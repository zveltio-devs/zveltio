<!--
  Passkeys section — list, register, delete WebAuthn credentials
  for the signed-in user.

  Talks to the engine's @better-auth/passkey plugin via the standard
  /api/auth/passkey/* endpoints. Uses @simplewebauthn/browser to handle
  the WebAuthn ceremony — startRegistration() / startAuthentication()
  encode the challenge/response correctly for what better-auth's server
  expects.

  Component is dropped into /admin/account but designed to be reusable.
  No props for now; the signed-in user is taken from auth.user.
-->
<script lang="ts">
import { m } from '#lib/i18n.svelte.js';
import { onMount } from 'svelte';
import { Fingerprint, Plus, Trash2, RefreshCw } from '@lucide/svelte';
import { api } from '#lib/api.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { startRegistration } from '@simplewebauthn/browser';
import { refusalText, stepUp, stepUpAborted, stepUpHeaders } from '#lib/step-up.svelte.js';
import Modal from './Modal.svelte';

interface Passkey {
  id: string;
  name: string | null;
  deviceType: string | null;
  backedUp: boolean;
  createdAt: string;
}

let passkeys = $state<Passkey[]>([]);
let loading = $state(true);
let registering = $state(false);
let deletingId = $state<string | null>(null);

// The first sign-in factor is confirmed with the password — or, on an account with
// none, by a fresh OAuth or magic-link sign-in, which needs nothing asked here;
// every later change with a step-up from an existing factor.
let passwordAsk = $state<((pw: string | null) => void) | null>(null);
let password = $state('');
function askPassword(): Promise<string | null> {
  password = '';
  return new Promise((resolve) => {
    passwordAsk = resolve;
  });
}
function answerPassword(pw: string | null) {
  passwordAsk?.(pw);
  passwordAsk = null;
}

onMount(load);

async function load(): Promise<void> {
  loading = true;
  try {
    const res = await api.fetch('/api/auth/passkey/list-user-passkeys');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { passkeys?: Passkey[] };
    passkeys = body.passkeys ?? [];
  } catch (e) {
    // 404 = endpoint not present (older engine) → silently empty.
    // anything else = log + show empty so the page still renders.
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.includes('404')) console.warn('[passkeys] load failed:', msg);
    passkeys = [];
  } finally {
    loading = false;
  }
}

async function registerNew(): Promise<void> {
  if (!browserSupportsPasskey()) {
    toast.error(m['passkeys.unsupported']());
    return;
  }
  const label = prompt(m['passkeys.namePrompt']());
  if (label == null) return; // user cancelled

  registering = true;
  try {
    const confirm: { password?: string; headers?: Record<string, string> } = {};
    const first = await stepUp.firstFactor('factor.passkey.add');
    if (first === null) {
      confirm.headers = await stepUpHeaders('factor.passkey.add');
    } else if (first === 'password') {
      // Checked before the ceremony: refused only at verify-registration, a wrong
      // password leaves a passkey in the authenticator that the server never stored.
      for (;;) {
        const pw = await askPassword();
        if (pw == null) return;
        const res = await api.fetch('/api/auth/step-up/check-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pw }),
        });
        if (res.ok) {
          confirm.password = pw;
          break;
        }
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        toast.error(refusalText(body, res.status));
        if (body.code !== 'password_required') return;
      }
    } else if (first === 'sign_in_again') {
      toast.error(m['passkeys.signInAgain']());
      return;
    }

    // 1. Ask the server for a challenge. GET: Better Auth serves it on GET only.
    const name = label.trim() || m['passkeys.unnamed']();
    const optsRes = await api.fetch(
      `/api/auth/passkey/generate-register-options?name=${encodeURIComponent(name)}`,
    );
    if (!optsRes.ok) throw new Error(`Failed to get registration options: HTTP ${optsRes.status}`);
    const options = await optsRes.json();

    // 2. Drive the browser ceremony.
    const attestation = await startRegistration({ optionsJSON: options });

    // 3. Send the attestation back for verification + storage.
    const verifyRes = await api.fetch('/api/auth/passkey/verify-registration', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...confirm.headers },
      body: JSON.stringify({ response: attestation, name, password: confirm.password }),
    });
    if (!verifyRes.ok) {
      const body = (await verifyRes.json().catch(() => ({}))) as Record<string, unknown>;
      toast.error(refusalText(body, verifyRes.status));
      return;
    }
    toast.success(m['passkeys.registered']());
    await load();
  } catch (e) {
    if (stepUpAborted(e)) return;
    const msg = e instanceof Error ? e.message : String(e);
    // User-cancelled ceremonies throw NotAllowedError / AbortError — not real errors.
    if (
      msg.includes('NotAllowedError') ||
      msg.includes('AbortError') ||
      msg.includes('cancelled')
    ) {
      // Quiet — user backed out.
      return;
    }
    toast.error(m['passkeys.registerFailed']({ error: msg }));
  } finally {
    registering = false;
  }
}

async function deleteOne(id: string): Promise<void> {
  if (!confirm(m['passkeys.deleteConfirm']())) return;
  deletingId = id;
  try {
    const res = await api.fetch('/api/auth/passkey/delete-passkey', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await stepUpHeaders('factor.passkey.remove')),
      },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      throw new Error(refusalText(body, res.status));
    }
    toast.success(m['passkeys.deleted']());
    await load();
  } catch (e) {
    if (stepUpAborted(e)) return;
    toast.error(m['passkeys.deleteFailed']({ error: e instanceof Error ? e.message : String(e) }));
  } finally {
    deletingId = null;
  }
}

function browserSupportsPasskey(): boolean {
  return (
    typeof window !== 'undefined' &&
    'PublicKeyCredential' in window &&
    typeof navigator.credentials?.create === 'function'
  );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso;
  }
}
</script>

<section class="card bg-base-100">
  <div class="card-body">
    <div class="flex flex-wrap sm:flex-nowrap items-start justify-between gap-4">
      <div class="flex items-start gap-3">
        <div class="p-2 bg-primary/10 rounded-lg shrink-0">
          <Fingerprint size={20} class="text-primary" />
        </div>
        <div>
          <h2 class="card-title text-base">{m['passkeys.title']()}</h2>
          <p class="text-sm text-base-content/65 mt-0.5">
            {m['passkeys.intro']()}
          </p>
        </div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button
          class="btn btn-ghost btn-sm"
          onclick={load}
          disabled={loading}
          title={m['common.refresh']()}
          aria-label={m['passkeys.refreshList']()}
        >
          <RefreshCw size={14} class={loading ? 'animate-spin' : ''} />
        </button>
        <button
          class="btn btn-primary btn-sm gap-1.5"
          onclick={registerNew}
          disabled={registering || !browserSupportsPasskey()}
        >
          <Plus size={14} />
          {registering ? m['passkeys.registering']() : m['passkeys.add']()}
        </button>
      </div>
    </div>

    {#if !browserSupportsPasskey()}
      <div class="alert alert-warning mt-4 text-sm">
        <span>{m['passkeys.unsupported']()}</span>
      </div>
    {/if}

    <div class="mt-4">
      {#if loading}
        <div class="text-sm text-base-content/65 py-6 text-center">{m['passkeys.loading']()}</div>
      {:else if passkeys.length === 0}
        <div class="text-sm text-base-content/65 py-6 text-center">
          {m['passkeys.noneYet']({ action: m['passkeys.add']() })}
        </div>
      {:else}
        <ul class="divide-y divide-base-300">
          {#each passkeys as pk (pk.id)}
            <li class="py-2.5 flex items-center gap-3">
              <Fingerprint size={16} class="text-base-content/65 shrink-0" />
              <div class="flex-1 min-w-0">
                <p class="text-sm font-medium truncate">{pk.name ?? m['passkeys.unnamed']()}</p>
                <p class="text-xs text-base-content/65 mt-0.5">
                  {m['passkeys.added']({ date: formatDate(pk.createdAt) })}
                  {#if pk.deviceType}· {pk.deviceType}{/if}
                  {#if pk.backedUp}· {m['passkeys.synced']()}{/if}
                </p>
              </div>
              <button
                class="btn btn-ghost btn-xs text-error"
                onclick={() => deleteOne(pk.id)}
                disabled={deletingId === pk.id}
                aria-label={m['passkeys.delete']()}
              >
                <Trash2 size={13} />
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </div>
</section>

<Modal
  open={!!passwordAsk}
  title={m['passkeys.passwordTitle']()}
  size="sm"
  onClose={() => answerPassword(null)}
  onSubmit={() => answerPassword(password)}
>
  <p class="text-sm text-base-content/70">{m['passkeys.passwordIntro']()}</p>
  <input
    type="password"
    class="input input-bordered w-full mt-4"
    autocomplete="current-password"
    aria-label={m['passkeys.passwordTitle']()}
    required
    bind:value={password}
  />
  <div class="modal-action">
    <button type="button" class="btn btn-ghost btn-sm" onclick={() => answerPassword(null)}>
      {m['common.cancel']()}
    </button>
    <button type="submit" class="btn btn-primary btn-sm">{m['passkeys.add']()}</button>
  </div>
</Modal>
