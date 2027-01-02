/**
 * The Studio's API client — specifically its error envelope.
 *
 * Every page in the Studio surfaces failures through this one path, so what it
 * extracts from a response body is what an administrator reads when something
 * goes wrong. The fallback chain (`detail → title → error → message → status`)
 * exists because the engine emits RFC 9457 problem+json while some routes still
 * answer with `{ error }` from before H-13. If the chain regresses, nothing
 * crashes — every message in the product quietly degrades to "Request failed:
 * 500", which is the least useful true thing it could say.
 *
 * `code`, `status` and `traceId` are carried on the thrown Error because
 * callers branch on them: a 409 renders differently from a 500, and the traceId
 * is what makes an operator's report matchable to a log line.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, uploadFile } from './api';
// Every text of the Studio: loaded here, so the test that needs one does not pay for it.
import './i18n.svelte.js';

const token = vi.fn(async (_action: string) => 'tok-1');
vi.mock('./step-up.svelte.js', () => ({
  STEP_UP_HEADER: 'X-Zveltio-Step-Up',
  stepUp: { token: (action: string) => token(action) },
  refusalText: (body: { message?: string }) => body.message,
}));
const leave = vi.fn(() => false);
vi.mock('./second-factor.js', () => ({ leaveForSecondFactor: () => leave() }));

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  leave.mockClear();
});

/**
 * The shape the client attaches to a thrown error. Narrowed once here rather
 * than cast at every assertion — the point of the tests is these fields.
 */
type ApiError = Error & { code?: string; status?: number; traceId?: string };

/** Read a rejection as the client's error shape. */
function asApiError(e: unknown): ApiError {
  if (!(e instanceof Error)) throw new Error(`Not an Error: ${String(e)}`);
  return e as ApiError;
}

/** Stub `fetch` with one response. */
function respond(status: number, body: unknown, ok = status < 400) {
  globalThis.fetch = vi.fn(
    async () =>
      ({
        ok,
        status,
        json: async () => body,
        clone() {
          return this;
        },
      }) as unknown as Response,
  );
}

/** A body that cannot be parsed — an HTML error page from a proxy, say. */
function respondUnparseable(status: number) {
  globalThis.fetch = vi.fn(
    async () =>
      ({
        ok: false,
        status,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
        clone() {
          return this;
        },
      }) as unknown as Response,
  );
}

describe('api — successful responses', () => {
  it('refuses a dot segment instead of letting fetch resolve it', async () => {
    const f = vi.fn();
    globalThis.fetch = f as unknown as typeof fetch;
    await expect(api.delete('/api/data/../me')).rejects.toThrow(TypeError);
    await expect(api.get('/api/data/%2E%2e/x')).rejects.toThrow(TypeError);
    await expect(api.fetch('/api/storage/..')).rejects.toThrow(TypeError);
    expect(f).not.toHaveBeenCalled();
  });

  it('returns the parsed body', async () => {
    respond(200, { records: [{ id: 'a' }] });
    const out = await api.get<{ records: { id: string }[] }>('/api/data/x');
    expect(out.records[0]!.id).toBe('a');
  });

  it('sends credentials so the session cookie travels', async () => {
    // Without this every request is anonymous and the Studio looks logged out.
    respond(200, {});
    await api.get('/api/data/x');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/data/x'),
      expect.objectContaining({ credentials: 'include' }),
    );
  });

  it('sends x-tenant-slug from localStorage on JSON requests', async () => {
    // The low-level fetch() wrapper always added the header, but the typed
    // JSON helpers built on request() did not — so changing the selected tenant
    // in the UI had no effect on most API calls.
    const storage: Record<string, string> = { 'zveltio.tenantSlug': 'district-7' };
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = v;
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
    });
    respond(200, {});
    await api.get('/api/data/x');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/data/x'),
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-tenant-slug': 'district-7' }),
      }),
    );
    vi.unstubAllGlobals();
  });

  it('sends a FormData body as multipart, not as JSON', async () => {
    // Mail attachments posted FormData through api.post; JSON.stringify turned
    // it into `{}` and the engine answered "No file provided".
    respond(200, {});
    const form = new FormData();
    form.append('file', new Blob(['x']), 'a.txt');
    await api.post('/api/storage/upload', form);
    const init = vi.mocked(globalThis.fetch).mock.calls[0]![1]!;
    expect(init.body).toBe(form);
    expect(init.headers).not.toHaveProperty('Content-Type');
  });
});

describe('uploadFile', () => {
  it('sends a small file whole and a large one in parts, with the unit the Studio stands in', async () => {
    localStorage.setItem('zveltio.tenantSlug', 'acme');
    const asked: { call: string; headers: Headers }[] = [];
    const folders: unknown[] = [];
    globalThis.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = new URL(url, 'http://x').pathname;
      const headers = new Headers(init.headers);
      asked.push({ call: `${init.method} ${path}`, headers });
      if (init.body instanceof FormData) folders.push(init.body.get('folder_id'));
      else if (headers.has('upload-metadata')) folders.push(headers.get('upload-metadata'));
      if (init.method === 'POST' && path.endsWith('/uploads'))
        return new Response(null, { status: 201, headers: { location: `${path}/u1` } });
      if (init.method === 'PATCH') {
        const end = Number(headers.get('upload-offset')) + (init.body as Blob).size;
        return new Response(null, { status: 204, headers: { 'upload-offset': String(end) } });
      }
      return new Response(JSON.stringify({ file: { id: path.split('/').pop() } }));
    }) as never;
    try {
      expect((await uploadFile(new File(['x'], 'a.txt'), { folderId: 'd1' })).id).toBe('upload');
      const large = new File([new Uint8Array(17 * 1024 * 1024)], 'film.mp4');
      expect((await uploadFile(large, { folderId: 'd1' })).id).toBe('u1');
      expect(folders).toEqual(['d1', expect.stringContaining(`folder_id ${btoa('d1')}`)]);
    } finally {
      localStorage.removeItem('zveltio.tenantSlug');
    }
    expect(asked.map((a) => a.call)).toEqual([
      'POST /api/storage/upload',
      'POST /api/storage/uploads',
      'PATCH /api/storage/uploads/u1',
      'PATCH /api/storage/uploads/u1',
      'GET /api/storage/u1',
    ]);
    expect(asked.every((a) => a.headers.get('x-tenant-slug') === 'acme')).toBe(true);
  });
});

describe('api — the error envelope', () => {
  it('prefers problem+json detail', async () => {
    respond(403, {
      type: 'about:blank',
      title: 'Forbidden',
      detail: 'You are not a member of this tenant.',
      code: 'tenant.membership_required',
    });

    const err = asApiError(await api.get('/api/data/x').catch((e) => e));
    expect(err.message).toBe('You are not a member of this tenant.');
  });

  it('falls back to title when there is no detail', async () => {
    respond(403, { title: 'Forbidden', code: 'forbidden' });
    const err = asApiError(await api.get('/api/data/x').catch((e) => e));
    expect(err.message).toBe('Forbidden');
  });

  it('still reads a legacy { error } body', async () => {
    // Routes that predate H-13 answer this way. Dropping the fallback would
    // turn every one of their messages into the status line.
    respond(400, { error: 'target_folder_id required' });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('target_folder_id required');
  });

  it('reads { message } as the last body shape', async () => {
    respond(400, { message: 'Bad input' });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('Bad input');
  });

  it('falls back to the status when the body says nothing', async () => {
    respond(500, {});
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('Request failed: 500');
  });

  it('does not throw a parse error when the body is not JSON', async () => {
    // A gateway returning an HTML 502 must surface as "Request failed: 502",
    // not as a SyntaxError from deep inside the client — which would hide the
    // real failure behind a confusing one.
    respondUnparseable(502);
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('Request failed: 502');
    expect(err).toBeInstanceOf(Error);
  });

  it('carries code, status and traceId for callers that branch on them', async () => {
    respond(409, {
      detail: 'Extension is published.',
      code: 'LISTING_FROZEN',
      traceId: 'abc-123',
    });

    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.status).toBe(409);
    expect(err.code).toBe('LISTING_FROZEN');
    expect(err.traceId).toBe('abc-123');
  });

  it('names the field and reason a refused body carries in errors', async () => {
    // validation_failed has no detail: the reasons are in `errors` (ADR 0072).
    respond(400, {
      title: 'Bad Request',
      code: 'validation_failed',
      errors: [{ pointer: '/egress/0', detail: 'Not a host name: 127.1', code: 'custom' }],
    });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('egress/0: Not a host name: 127.1');
  });

  it('adds the field pipeline reasons to detail, once', async () => {
    respond(422, {
      detail: 'Invalid record',
      errors: [
        { pointer: '/code', detail: 'code is required' },
        { pointer: '', detail: 'Invalid record' },
      ],
    });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('Invalid record: code: code is required');
  });

  it('names every row a refused bulk write lists (ADR 0044)', async () => {
    respond(422, {
      code: 'bulk_refused',
      detail: 'A refused row refuses the whole batch; nothing was written',
      errors: [
        { pointer: '/records/0/label', detail: 'label is required' },
        { pointer: '/records/2', detail: 'frozen', code: 'EXT_HOOK_ABORTED' },
      ],
    });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe(
      'A refused row refuses the whole batch; nothing was written: records/0/label: label is required; records/2: frozen',
    );
  });

  it('decodes the JSON Pointer escapes ~1 and ~0 in a field name', async () => {
    respond(422, {
      errors: [
        { pointer: '/records/1/a~1b', detail: 'refused' },
        { pointer: '/x~0y', detail: 'too long' },
        { pointer: '/lit~01', detail: 'kept' },
      ],
    });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toBe('records/1/a/b: refused; x~y: too long; lit~1: kept');
  });

  it('prefers detail over title when both are present', async () => {
    // Ordering is the whole point of the chain: `title` is the status name
    // ("Forbidden"), `detail` is what actually happened.
    respond(403, { title: 'Forbidden', detail: 'Writing requires the "traceability" permission.' });
    const err = asApiError(await api.get('/api/x').catch((e) => e));
    expect(err.message).toContain('traceability');
  });
});

describe('api — the 30s response cache and who it belongs to', () => {
  it('does not serve one account its predecessor cached collections', async () => {
    // `collectionsApi.list()` is memoised for 30 seconds in a module-level Map.
    // The Studio is a single-page app: signing out and signing back in never
    // reloads the page, so that Map outlives the session that filled it. The
    // collection list is tenant-scoped, which makes a stale hit a disclosure of
    // another unit's schema, not merely a stale screen.
    const { auth } = await import('./auth.svelte.js');
    const { collectionsApi } = await import('./api.js');

    respond(200, { user: { id: 'user-a' } });
    await auth.signIn('a@example.test', 'pw');

    respond(200, { collections: [{ name: 'county_payroll' }] });
    const first = await collectionsApi.list();
    expect(first.collections[0]!.name).toBe('county_payroll');

    respond(200, {});
    await auth.signOut();
    respond(200, { user: { id: 'user-b' } });
    await auth.signIn('b@example.test', 'pw');

    respond(200, { collections: [{ name: 'district_invoices' }] });
    const second = await collectionsApi.list();
    expect(second.collections[0]!.name).toBe('district_invoices');
  });
});

describe('auth — sign-in on an account with TOTP', () => {
  it('asks for the second factor instead of reading the 200 as a session', async () => {
    // Better Auth answers the password of a TOTP account with 200
    // `{ twoFactorRedirect }` and no session. Read as a sign-in, it sent the
    // person to the admin guard, which bounced them back to the form, silently.
    const { auth } = await import('./auth.svelte.js');
    respond(200, {});
    await auth.signOut();

    respond(200, { twoFactorRedirect: true, twoFactorMethods: ['totp'] });
    expect(await auth.signIn('t@example.test', 'pw')).toEqual({ twoFactor: true });
    expect(auth.isAuthenticated).toBe(false);

    respond(200, { user: { id: 'user-t' } });
    await auth.verifySecondFactor(' 123456 ');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/two-factor/verify-totp'),
      expect.objectContaining({ body: JSON.stringify({ code: '123456' }) }),
    );
    expect(auth.user.id).toBe('user-t');

    respond(200, { user: { id: 'user-t' } });
    await auth.verifySecondFactor('abcde-fghij');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/two-factor/verify-backup-code'),
      expect.anything(),
    );

    respond(401, { message: 'Invalid code' });
    await expect(auth.verifySecondFactor('000000')).rejects.toThrow('Invalid code');
  });
});

describe('api — a configuration change without a step-up', () => {
  it('opens the step-up for the action the engine names and sends once more', async () => {
    const refusal = { code: 'step_up_required', errors: { action: 'config' } };
    const calls: RequestInit[] = [];
    globalThis.fetch = vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(init);
      return calls.length === 1
        ? new Response(JSON.stringify(refusal), { status: 403 })
        : new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch;
    expect(await api.post('/api/collections', { name: 'x' })).toEqual({ ok: true });
    expect(token).toHaveBeenCalledWith('config');
    expect(calls[1]!.headers).toMatchObject({ 'X-Zveltio-Step-Up': 'tok-1' });
  });

  it('an account with no second factor adds one, then the change goes on', async () => {
    const { enroll } = await import('./enroll.svelte.js');
    const refusal = () => new Response('{"code":"step_up_enrollment_required"}', { status: 403 });
    const answers = [refusal(), new Response('{"ok":true}', { status: 200 })];
    globalThis.fetch = vi.fn(async () => answers.shift()!) as unknown as typeof fetch;
    const unmount = enroll.mount();
    const sent = api.post('/api/collections', { name: 'x' });
    await vi.waitFor(() => expect(enroll.open).toBe(true));
    enroll.answer(true);
    expect(await sent).toEqual({ ok: true });

    // Closed instead: nothing is sent again, and the words are the reader's.
    answers.push(refusal());
    const refused = api.post('/api/collections', { name: 'x' });
    await vi.waitFor(() => expect(enroll.open).toBe(true));
    enroll.answer(false);
    await expect(refused).rejects.toThrow('Nothing was changed: the change was not confirmed.');

    // The routes that add a factor answer their own form.
    answers.push(refusal());
    expect((await api.fetch('/api/auth/step-up/options', { method: 'POST' })).status).toBe(403);
    expect(enroll.open).toBe(false);
    unmount();
  });

  it('never resends a streamed body, which the first send consumed', async () => {
    token.mockClear();
    respond(403, { code: 'step_up_required', errors: { action: 'config' } });
    const res = await api.fetch('/api/admin/migrate', {
      method: 'POST',
      body: new ReadableStream({ start: (c) => c.close() }),
    });
    expect(res.status).toBe(403);
    expect(token).not.toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves any other 403 alone', async () => {
    token.mockClear();
    respond(403, { code: 'permission_required', detail: 'no' });
    await expect(api.post('/api/data/x', {})).rejects.toThrow('no');
    expect(token).not.toHaveBeenCalled();
  });
});

describe('dataApi paths', () => {
  it('a collection name or a record id is one path segment', async () => {
    const { dataApi } = await import('./api');
    respond(200, {});
    await dataApi.get('../users', 'a/b?x');
    const url = String((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    expect(url).toContain('/api/data/..%2Fusers/a%2Fb%3Fx');
  });
});

describe('collectionsApi.waitForJob — a retype answered 202 (DR-36)', () => {
  /** Answers each poll with the next job state. */
  function jobs(...states: unknown[]) {
    const fetch = vi.fn(async () => {
      const job = states.shift();
      return {
        ok: true,
        status: 200,
        json: async () => ({ job }),
        clone() {
          return this;
        },
      } as unknown as Response;
    });
    globalThis.fetch = fetch;
    return fetch;
  }

  it('polls until the job completes and returns its result', async () => {
    vi.useFakeTimers();
    try {
      const { collectionsApi } = await import('./api.js');
      const fetch = jobs(
        { status: 'running' },
        { status: 'completed', result: { actions: ['type text→integer'] } },
      );
      const done = collectionsApi.waitForJob<{ actions: string[] }>('job-1');
      await vi.advanceTimersByTimeAsync(1000);
      expect(await done).toEqual({ actions: ['type text→integer'] });
      expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain(
        '/api/collections/jobs/job-1',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws the error of a job that failed', async () => {
    const { collectionsApi } = await import('./api.js');
    jobs({ status: 'failed', error: 'invalid input syntax for type integer' });
    await expect(collectionsApi.waitForJob('job-2')).rejects.toThrow(
      'invalid input syntax for type integer',
    );
  });
});

/**
 * The schema is the instance administrator's: a tenant's administrator got
 * "Admin access required" and an empty page for every collection.
 */
describe('the collections of who does not administer the instance', () => {
  const engine = (data: (path: string) => [number, unknown]) => {
    globalThis.fetch = vi.fn(async (url: string) => {
      const [status, body] = data(new URL(url, 'http://x').pathname);
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
  };
  const refused: [number, unknown] = [403, { detail: 'Admin access required' }];

  it('are the ones the data API lets them read, and their schema is read-only', async () => {
    const { collectionsApi, clearApiCache } = await import('./api.js');
    clearApiCache();
    const orders = { name: 'orders', fields: [{ name: 'total', type: 'number' }] };
    engine((path) => (path === '/api/data' ? [200, { collections: [orders] }] : refused));
    expect(await collectionsApi.list()).toEqual({ collections: [orders], readOnly: true });
    expect(await collectionsApi.get('orders')).toEqual({ collection: orders, readOnly: true });
    await expect(collectionsApi.get('payroll')).rejects.toThrow('Admin access required');
  });

  it('are not read from the data API for any other failure', async () => {
    const { collectionsApi, clearApiCache } = await import('./api.js');
    clearApiCache();
    engine((path) => (path === '/api/data' ? [200, { collections: [] }] : [500, { detail: 'no' }]));
    await expect(collectionsApi.list()).rejects.toThrow('no');
  });
});

/**
 * A session without the second factor the instance demands (ADR 0087) is
 * refused everywhere. Read as any other 403, the admin layout took it for
 * "signed out", and the sign-in page sent the person back to it, for ever.
 */
describe('a second factor the instance demands', () => {
  for (const code of ['second_factor_required', 'second_factor_enrollment_required']) {
    it(`${code} leaves for the page that asks for it, and answers no caller`, async () => {
      leave.mockReturnValueOnce(true);
      respond(403, { code });
      const settled = vi.fn();
      void api.fetch('/api/me').then(settled, settled);
      await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(settled).not.toHaveBeenCalled();
    });
  }

  it('on that page itself the refusal is the answer', async () => {
    respond(403, { code: 'second_factor_required' });
    expect((await api.fetch('/api/me')).status).toBe(403);
  });
});
