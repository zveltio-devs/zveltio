import { i18n, m } from '#lib/i18n.svelte.js';
import { authClient, useSession } from '#lib/auth-client.js';
import { fromStore } from 'svelte/store';
import { goto } from '$app/navigation';
import { forgetWorkspace, openWorkspace } from '#lib/offline.js';
import { mayLose } from '#lib/offline-writes.svelte.js';
import { sync } from '#lib/zveltio.js';
import { afterSignIn } from '#lib/guards.js';
import { passkeys } from '#lib/passkeys.js';
import { ownWorkspace } from '#lib/workspace-owner.js';

/** Signed in: on to the page asked for, with nothing of whoever was here before. */
async function enter(data: unknown): Promise<void> {
  const id = (data as { user?: { id?: string } } | null)?.user?.id;
  if (id) await ownWorkspace(id);
  openWorkspace(afterSignIn(new URL(window.location.href)));
}

/**
 * Reactive auth store cu Svelte 5 rune.
 * Foloseste better-auth/svelte useSession() intern.
 */
export function useAuth() {
  // Through Svelte's own bridge: read with `.get()`, nothing on the page was told
  // when the answer came, and the front page showed a spinner for ever.
  const session = fromStore(useSession());

  return {
    get user() {
      return session.current.data?.user ?? null;
    },
    get isLoggedIn() {
      return !!session.current.data?.user;
    },
    get isPending() {
      return session.current.isPending;
    },

    async signIn(email: string, password: string) {
      const result = await authClient.signIn.email({ email, password });
      // With TOTP on, the password alone opens no session: the form asks for the code.
      const secondFactor =
        (result.data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect === true;
      if (!result.error && !secondFactor) {
        await enter(result.data);
      }
      return { error: result.error, secondFactor };
    },

    /** The second step: six digits are an authenticator code, anything else a backup code. */
    async verifySecondFactor(code: string) {
      const trimmed = code.trim();
      const path = /^\d{6}$/.test(trimmed) ? 'verify-totp' : 'verify-backup-code';
      const { data, error } = await authClient.$fetch(`/two-factor/${path}`, {
        method: 'POST',
        body: { code: trimmed },
      });
      if (!error) await enter(data);
      return { error, secondFactor: true };
    },

    /** The engine answers the same whether or not the address has an account. */
    async sendSignInCode(email: string) {
      const { error } = await authClient.$fetch('/email-otp/send-verification-otp', {
        method: 'POST',
        body: { email, type: 'sign-in' },
      });
      return { error };
    },

    /** An account with a second factor is asked for it by the guard of the page this opens. */
    async signInWithCode(email: string, otp: string) {
      const { data, error } = await authClient.$fetch('/sign-in/email-otp', {
        method: 'POST',
        body: { email, otp },
      });
      if (!error) await enter(data);
      return { error };
    },

    /** A passkey proves both factors at once. Throws what stopped it (`passkeyProblem`). */
    async signInWithPasskey() {
      await enter(await passkeys.signIn());
    },

    async signUp(data: { email: string; password: string; name: string }) {
      // The account's own field: the language the engine's mails to it are written in.
      const withLanguage = { ...data, language: i18n.locale };
      const result = await authClient.signUp.email(withLanguage);
      if (!result.error) {
        await goto('/auth/login?registered=true');
      }
      return result;
    },

    async signOut() {
      // Push what is pending while the session still exists, then forget it
      // all: the next user of this browser must not inherit it.
      if (!(await mayLose((count) => confirm(m['offline.lose']({ count }))))) return;
      await authClient.signOut();
      await sync.clearLocalData();
      await forgetWorkspace();
      await goto('/auth/login');
    },

    /** The account is gone, and its sessions with it: nothing to push, only what this browser holds. */
    async forget() {
      await authClient.signOut().catch(() => {});
      await sync.clearLocalData();
      await forgetWorkspace();
      await goto('/auth/login?deleted=true');
    },

    async resetPassword(email: string) {
      return authClient.requestPasswordReset({ email, redirectTo: '/auth/reset-password' });
    },

    /** Ends every session of the account; the person signs in with the new password. */
    async setNewPassword(token: string, newPassword: string) {
      const result = await authClient.resetPassword({ token, newPassword });
      if (!result.error) await goto('/auth/login?reset=true');
      return result;
    },
  };
}
