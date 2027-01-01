/**
 * Passkeys: list, add, remove, sign in with one. Better Auth's endpoints
 * (`/api/auth/passkey/*`) and the browser's ceremonies, once for every surface.
 * The host passes how it reaches the engine and how it words a refusal; what
 * proves that it is the account's owner (`proof`) is the page's to ask for.
 */
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

export interface Passkey {
  id: string;
  name: string | null;
  deviceType: string | null;
  backedUp: boolean;
  createdAt: string;
}

export interface PasskeysHost {
  /** Sends a request to the engine with the person's credentials, e.g. `api.fetch`. */
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** The engine's refusal in the host's words. */
  refusalText: (body: Record<string, unknown>, status: number) => string;
}

/** The engine said no: the host's words, and the engine's `code`. */
export class PasskeyRefused extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A passkey belongs to one address (`PASSKEY_RP_ID`), and this page is on another. */
export class PasskeyElsewhere extends Error {
  constructor(readonly address: string) {
    super(`Passkeys work on ${address} only`);
  }
}

/**
 * Whether the browser can `create` a passkey, or `get` one to sign in with. On
 * plain http it has no such API, and on an IP address it refuses every passkey.
 */
export const passkeysSupported = (ceremony: 'create' | 'get'): boolean =>
  typeof window !== 'undefined' &&
  !/^[\d.]+$|:/.test(window.location.hostname) &&
  'PublicKeyCredential' in window &&
  typeof navigator.credentials?.[ceremony] === 'function';

/** True when the person closed the browser's own dialog: not a failure. */
export function passkeyDismissed(e: unknown): boolean {
  const { name, message } = (e ?? {}) as { name?: string; message?: string };
  return /NotAllowedError|AbortError|cancelled/.test(`${name} ${message}`);
}

function onThisAddress(rpId: string | undefined): void {
  const host = window.location.hostname;
  if (rpId && host !== rpId && !host.endsWith(`.${rpId}`)) throw new PasskeyElsewhere(rpId);
}

export function createPasskeys(host: PasskeysHost) {
  async function ask(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await host.fetch(
      path,
      body === undefined
        ? undefined
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
          },
    );
    const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return answer;
    throw new PasskeyRefused(
      host.refusalText(answer, res.status),
      typeof answer.code === 'string' ? answer.code : null,
      res.status,
    );
  }

  return {
    async list(): Promise<Passkey[]> {
      const rows = await ask('/api/auth/passkey/list-user-passkeys');
      return Array.isArray(rows) ? (rows as Passkey[]) : [];
    },

    /**
     * Ask before `add`: refused only at verify-registration, a wrong password
     * leaves a passkey in the authenticator that the server never stored.
     */
    async checkPassword(password: string): Promise<void> {
      await ask('/api/auth/step-up/check-password', { password });
    },

    /** `proof`: the password for a first factor, or a step-up's headers for a later one. */
    async add(
      name: string,
      proof: { password?: string; headers?: Record<string, string> },
    ): Promise<void> {
      // GET: Better Auth serves it on GET only.
      const options = (await ask(
        `/api/auth/passkey/generate-register-options?name=${encodeURIComponent(name)}`,
      )) as unknown as Parameters<typeof startRegistration>[0]['optionsJSON'];
      onThisAddress(options.rp?.id);
      const response = await startRegistration({ optionsJSON: options });
      await ask(
        '/api/auth/passkey/verify-registration',
        { response, name, password: proof.password },
        proof.headers,
      );
    },

    async remove(id: string, headers: Record<string, string>): Promise<void> {
      await ask('/api/auth/passkey/delete-passkey', { id }, headers);
    },

    /** Opens a session; answers it with its user. */
    async signIn(): Promise<Record<string, unknown>> {
      const options = (await ask(
        '/api/auth/passkey/generate-authenticate-options',
      )) as unknown as Parameters<typeof startAuthentication>[0]['optionsJSON'];
      onThisAddress(options.rpId);
      const response = await startAuthentication({ optionsJSON: options });
      return ask('/api/auth/passkey/verify-authentication', { response });
    },
  };
}
