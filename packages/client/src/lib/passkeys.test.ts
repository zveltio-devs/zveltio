/** Passkeys in the App: the account page's section, and signing in with one. */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rpId: 'localhost',
  first: 'password' as string | null,
  calls: [] as { path: string; body: unknown; stepUp: string | null }[],
  /** The browser's own dialog, for a passkey made or used. */
  ceremony: vi.fn(async (): Promise<unknown> => null),
  openWorkspace: vi.fn(),
  owner: vi.fn(async () => {}),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('#lib/offline.js', () => ({ openWorkspace: h.openWorkspace, forgetWorkspace: vi.fn() }));
vi.mock('#lib/workspace-owner.js', () => ({ ownWorkspace: h.owner }));
vi.mock('#lib/zveltio.js', () => ({ sync: {} }));
vi.mock('#lib/auth-client.js', () => ({
  authClient: {},
  useSession: () => ({ subscribe: () => () => {} }),
}));
vi.mock('#lib/step-up.svelte.js', async (actual) => ({
  ...(await actual<typeof import('#lib/step-up.svelte.js')>()),
  stepUp: {
    firstFactor: async () => h.first,
    headers: async (action: string) => ({ 'X-Zveltio-Step-Up': action }),
  },
}));

const { default: Section } = await import('#lib/components/account/PasskeysSection.svelte');
const { default: SignIn } = await import('#lib/components/auth/PasskeySignIn.svelte');

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const paths = () => h.calls.map((c) => c.path);
const bytes = new Uint8Array([1]).buffer;
const credential = {
  id: 'made',
  rawId: bytes,
  type: 'public-key',
  response: {
    attestationObject: bytes,
    clientDataJSON: bytes,
    authenticatorData: bytes,
    signature: bytes,
  },
  getClientExtensionResults: () => ({}),
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  h.rpId = window.location.hostname;
  h.first = 'password';
  h.calls.length = 0;
  h.ceremony.mockResolvedValue(credential);
  vi.stubGlobal('PublicKeyCredential', class {});
  vi.stubGlobal('navigator', { credentials: { create: h.ceremony, get: h.ceremony } });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname.replace('/api/auth/', '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    h.calls.push({ path, body, stepUp: new Headers(init.headers).get('X-Zveltio-Step-Up') });
    if (path === 'passkey/list-user-passkeys') {
      return json([{ id: 'pk1', name: 'Laptop', createdAt: '2027-01-01T00:00:00Z' }]);
    }
    if (path === 'step-up/check-password' && body.password !== 'right') {
      return json({ code: 'password_required' }, 403);
    }
    if (path === 'passkey/generate-register-options') {
      return json({
        challenge: 'AA',
        rp: { id: h.rpId, name: 'x' },
        user: { id: 'AA', name: 'ana', displayName: 'Ana' },
        pubKeyCredParams: [],
      });
    }
    if (path === 'passkey/generate-authenticate-options') {
      return json({ challenge: 'AA', rpId: h.rpId });
    }
    if (path === 'passkey/verify-authentication') return json({ user: { id: 'u1' }, session: {} });
    return json({});
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('on the account page', () => {
  const open = async () => {
    render(Section, { props: { dates: { locale: 'en' } } });
    await screen.findByText('Laptop');
  };
  const add = async (password?: string) => {
    await press('Add passkey');
    await fireEvent.input(await screen.findByLabelText(/^Name, such as/), {
      target: { value: 'Phone' },
    });
    if (password) {
      await fireEvent.input(screen.getByLabelText('Password'), { target: { value: password } });
    }
    await press('Add passkey');
  };

  it('a first one asks for the password, and a wrong one starts no ceremony', async () => {
    await open();
    await add('wrong');
    expect((await screen.findByRole('alert')).textContent).toContain('not correct');
    expect(h.ceremony).not.toHaveBeenCalled();

    await fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'right' } });
    await press('Add passkey');
    await waitFor(() => expect(paths()).toContain('passkey/verify-registration'));
    expect(h.calls.find((c) => c.path === 'passkey/verify-registration')?.body).toMatchObject({
      response: { id: 'made' },
      name: 'Phone',
      password: 'right',
    });
  });

  it('a later one, and a deletion, are confirmed with a step-up', async () => {
    h.first = null;
    await open();
    await add();
    await waitFor(() => expect(paths()).toContain('passkey/verify-registration'));
    expect(h.calls.find((c) => c.path === 'passkey/verify-registration')?.stepUp).toBe(
      'factor.passkey.add',
    );
    await waitFor(() => expect(screen.queryByLabelText(/^Name, such as/)).toBeNull());

    await press('Delete passkey');
    expect(paths()).not.toContain('passkey/delete-passkey');
    await press('Delete passkey');
    await waitFor(() => expect(paths()).toContain('passkey/delete-passkey'));
    const gone = h.calls.find((c) => c.path === 'passkey/delete-passkey');
    expect(gone).toMatchObject({ body: { id: 'pk1' }, stepUp: 'factor.passkey.remove' });
  });

  it('says where passkeys work when this is another address', async () => {
    h.first = null;
    h.rpId = 'example.org';
    await open();
    await add();
    expect((await screen.findByRole('alert')).textContent).toContain('example.org');
    expect(h.ceremony).not.toHaveBeenCalled();
  });
});

describe('at sign-in', () => {
  it('opens the App as the account the passkey belongs to', async () => {
    render(SignIn);
    await press('Sign in with passkey');
    await waitFor(() => expect(h.openWorkspace).toHaveBeenCalledWith('/app'));
    expect(h.owner).toHaveBeenCalledWith('u1');
  });

  it('says nothing when the person closes the browser’s dialog', async () => {
    h.ceremony.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    render(SignIn);
    await press('Sign in with passkey');
    await waitFor(() => expect(h.ceremony).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(h.openWorkspace).not.toHaveBeenCalled();
  });
});
