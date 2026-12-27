import { describe, it, expect, afterEach } from 'bun:test';
import { createZveltioClient } from '../client.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Records the URL each call is given and answers `{}` without a network hop. */
function captureUrls(): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return urls;
}

describe('ZveltioClient URL building', () => {
  it('encodes a record id into a single path segment', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    const products = client.collection('products');
    await products.get('a/b');
    await products.update('a/b', { name: 'x' });
    await products.delete('a/b');
    expect(urls).toEqual([
      'https://engine.test/api/data/products/a%2Fb',
      'https://engine.test/api/data/products/a%2Fb',
      'https://engine.test/api/data/products/a%2Fb',
    ]);
  });

  it('takes an answer with no body for what it is', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    expect(
      await client.post('/api/auth/step-up/check-password', { password: 'x' }),
    ).toBeUndefined();
  });

  it('refuses a caller value that is a dot segment instead of letting fetch resolve it', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await expect(client.collection('..').delete('me')).rejects.toThrow(TypeError);
    await expect(client.collection('products').get('.')).rejects.toThrow(TypeError);
    await expect(client.auth.apiKeys.revoke('..')).rejects.toThrow(TypeError);
    await expect(client.storage.delete('..')).rejects.toThrow(TypeError);
    await expect(client.get('/api/data/%2E%2e/x')).rejects.toThrow(TypeError);
    await client.collection('products').get('..x');
    expect(urls).toEqual(['https://engine.test/api/data/products/..x']);
  });

  it('a list sends only what it was given', async () => {
    const urls = captureUrls();
    const orders = createZveltioClient({ baseUrl: 'https://engine.test' }).collection('orders');
    await orders.list();
    await orders.list({ expand: ['customer', 'lines'], fields: ['total'], count: 'none' });
    await orders.get('o1', { expand: ['customer'] });
    expect(
      urls.map((u) => decodeURIComponent(u.slice('https://engine.test/api/data'.length))),
    ).toEqual([
      '/orders',
      '/orders?fields=total&expand=customer,lines&count=none',
      '/orders/o1?expand=customer',
    ]);
  });

  it('all() follows the cursor and stops at its end', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const cursor = new URL(String(input)).searchParams.get('cursor');
      urls.push(cursor ?? 'first');
      return Response.json(
        cursor
          ? { records: [{ id: '3' }], pagination: {}, next_cursor: null }
          : { records: [{ id: '1' }, { id: '2' }], pagination: {}, next_cursor: 'c1' },
      );
    }) as typeof fetch;
    const orders = createZveltioClient({ baseUrl: 'https://engine.test' }).collection('orders');
    const ids: string[] = [];
    for await (const order of orders.all({ limit: 2 })) ids.push(order.id);
    expect(ids).toEqual(['1', '2', '3']);
    expect(urls).toEqual(['first', 'c1']);
  });

  it('a function’s answer is read by its content type', async () => {
    const answers = [
      new Response('{"a":1}', { headers: { 'content-type': 'application/problem+json' } }),
      new Response('', { headers: { 'content-type': 'application/json' } }),
      new Response('a,b', { headers: { 'content-type': 'text/csv' } }),
      new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'application/pdf' } }),
      new Response(null, { status: 204 }),
    ];
    const sent: Array<[string | undefined, string | null]> = [];
    globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      sent.push([init?.method, new Headers(init?.headers).get('content-type')]);
      return answers.shift()!;
    }) as typeof fetch;
    const { functions } = createZveltioClient({ baseUrl: 'https://engine.test' });
    expect(await functions.invoke('f')).toEqual({ a: 1 });
    expect(await functions.invoke('f', { body: { x: 1 } })).toBeUndefined();
    expect(await functions.invoke('f', { body: 'plain' })).toBe('a,b');
    expect((await functions.invoke<Blob>('f', { body: new FormData() })).size).toBe(2);
    expect(await functions.invoke('f', { method: 'DELETE' })).toBeUndefined();
    expect(sent).toEqual([
      ['GET', null],
      ['POST', 'application/json'],
      ['POST', null],
      ['POST', null],
      ['DELETE', null],
    ]);
  });

  it('aggregate() names the route and the query the engine parses (ADR 0050)', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.collection('orders').aggregate({
      fn: ['count', 'sum:total'],
      groupBy: ['status', 'placed_at'],
      bucket: 'placed_at:month',
      filter: { status: { eq: 'open' } },
      limit: 10,
    });
    const url = new URL(urls[0] as string);
    expect(url.pathname).toBe('/api/data/orders/aggregate');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      fn: 'count,sum:total',
      group_by: 'status,placed_at',
      bucket: 'placed_at:month',
      filter: '{"status":{"eq":"open"}}',
      limit: '10',
    });
  });

  it('sends a zero page or limit for the engine to refuse, instead of dropping it', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.collection('orders').list({ page: 0, limit: 0 });
    await client.collection('orders').aggregate({ fn: ['count'], limit: 0 });
    expect(new URL(urls[0] as string).search).toBe('?page=0&limit=0');
    expect(new URL(urls[1] as string).searchParams.get('limit')).toBe('0');
  });

  it('asks for the fields named, and for none when none are', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.collection('orders').list({ fields: ['number', 'total'] });
    await client.collection('orders').list({ fields: [] });
    expect(new URL(urls[0] as string).searchParams.get('fields')).toBe('number,total');
    expect(new URL(urls[1] as string).search).toBe('');
  });

  it('asks the engine who its key is at the route that answers it', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test', apiKey: 'zvk_x' });
    await client.auth.apiKey();
    expect(urls).toEqual(['https://engine.test/api/api-keys/self']);
  });

  it('lists the runnable actions at /api/actions', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test', apiKey: 'zvk_x' });
    await client.actions.list();
    expect(urls).toEqual(['https://engine.test/api/actions']);
  });

  it("reaches the member's own keys at /api/me/api-keys", async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.auth.apiKeys.list();
    await client.auth.apiKeys.revoke('a/b');
    expect(urls).toEqual([
      'https://engine.test/api/me/api-keys',
      'https://engine.test/api/me/api-keys/a%2Fb',
    ]);
  });

  it('reaches the unit shares under /api/tenants/:id (ADR 0080)', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.tenants.shares.list('a/b');
    await client.tenants.shares.sharedWithMe('a/b');
    await client.tenants.shares.put('a/b', {
      grantee_tenant_id: 'g',
      collection: 'employees',
      access: 'read',
    });
    await client.tenants.shares.remove('a/b', 's/1');
    expect(urls).toEqual([
      'https://engine.test/api/tenants/a%2Fb/shares',
      'https://engine.test/api/tenants/a%2Fb/shared-with-me',
      'https://engine.test/api/tenants/a%2Fb/shares',
      'https://engine.test/api/tenants/a%2Fb/shares/s%2F1',
    ]);
  });

  it('encodes the storage folder into the query string', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.storage.list('invoices&limit=9999');
    expect(urls).toEqual(['https://engine.test/api/storage?folder_id=invoices%26limit%3D9999']);
  });

  it('reaches a file visibility and the own quota under /api/storage', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.storage.setVisibility('a/b', 'tenant');
    await client.storage.quota();
    expect(urls).toEqual([
      'https://engine.test/api/storage/a%2Fb',
      'https://engine.test/api/storage/quota',
    ]);
  });

  it('moves and renames a stored file', async () => {
    const sent: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push([init?.method, String(input), JSON.parse(String(init?.body))]);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.storage.move('f1', null);
    await client.storage.rename('f1', 'b.pdf');
    expect(sent).toEqual([
      ['PATCH', 'https://engine.test/api/storage/f1', { folder_id: null }],
      ['PATCH', 'https://engine.test/api/storage/f1', { original_name: 'b.pdf' }],
    ]);
  });

  it('sends the upload folder under the field name the engine reads', async () => {
    let body: FormData | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = init?.body as FormData;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.storage.upload(new File(['x'], 'a.txt'), 'folder-uuid');
    expect(body?.get('folder_id')).toBe('folder-uuid');
    expect(body?.has('folder')).toBe(false);
    expect(body?.has('tenant_id')).toBe(false);
    await client.storage.upload(new File(['x'], 'a.txt'), undefined, { tenantId: 'unit-uuid' });
    expect(body?.get('tenant_id')).toBe('unit-uuid');
  });

  it('leaves an ordinary id and collection name untouched', async () => {
    const urls = captureUrls();
    const client = createZveltioClient({ baseUrl: 'https://engine.test/' });
    await client.collection('order_items').get('018f2a1e-0000-7000-8000-000000000000');
    expect(urls).toEqual([
      'https://engine.test/api/data/order_items/018f2a1e-0000-7000-8000-000000000000',
    ]);
  });
});

describe('ZveltioClient session token (bearer mode)', () => {
  function engine(issue: string | null) {
    const sent: Array<{ auth: string | null; credentials?: RequestCredentials }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        auth: new Headers(init?.headers).get('Authorization'),
        credentials: init?.credentials,
      });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (issue) headers['set-auth-token'] = issue;
      return new Response('{}', { status: 200, headers });
    }) as typeof fetch;
    return sent;
  }

  it('captures the token at sign-in, sends it as a bearer, and forgets it on logout', async () => {
    const seen: Array<string | null> = [];
    const sent = engine('tok.sig');
    const client = createZveltioClient({
      baseUrl: 'https://engine.test',
      onSessionToken: (t) => seen.push(t),
    });
    await client.auth.login('a@b.c', 'pw');
    const next = engine(null);
    await client.collection('products').list();
    await client.auth.logout();
    await client.collection('products').list();
    expect(sent[0]).toEqual({ auth: null, credentials: 'omit' });
    expect(next.map((s) => s.auth)).toEqual(['Bearer tok.sig', 'Bearer tok.sig', null]);
    expect(seen).toEqual(['tok.sig', null]);
    expect(client.getSessionToken()).toBeNull();
  });

  it('a browser client keeps cookies and ignores an issued token', async () => {
    const sent = engine('tok.sig');
    const client = createZveltioClient({ baseUrl: 'https://engine.test' });
    await client.auth.login('a@b.c', 'pw');
    await client.collection('products').list();
    expect(sent.map((s) => [s.auth, s.credentials])).toEqual([
      [null, 'include'],
      [null, 'include'],
    ]);
  });
});

describe('ZveltioClient tenant', () => {
  it('is asked on every call and sent as X-Tenant-Slug', async () => {
    const sent: Array<string | null> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('X-Tenant-Slug'));
      return new Response('{}');
    }) as typeof fetch;
    let tenant: string | null = null;
    const client = createZveltioClient({ baseUrl: 'https://engine.test', tenant: () => tenant });
    await client.get('/api/me');
    tenant = 'beta';
    await client.get('/api/me');
    await client.storage.upload(new File(['x'], 'x.txt'));
    expect(sent).toEqual([null, 'beta', 'beta']);
  });
});

describe('ZveltioClient step-up', () => {
  function engine() {
    const sent: Array<string | null> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('X-Zveltio-Step-Up');
      sent.push(token);
      if (token === 'su-1') return new Response('{"ok":true}', { status: 200 });
      return new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'Forbidden',
          status: 403,
          code: 'step_up_required',
          errors: { action: 'config' },
        }),
        { status: 403, headers: { 'content-type': 'application/problem+json' } },
      );
    }) as typeof fetch;
    return sent;
  }

  it('asks for a step-up on 403 step_up_required and sends once more with the token', async () => {
    const sent = engine();
    const asked: string[] = [];
    const client = createZveltioClient({
      baseUrl: 'https://engine.test',
      onStepUpRequired: async (action) => {
        asked.push(action);
        return 'su-1';
      },
    });
    expect(await client.post<{ ok: boolean }>('/api/collections', { name: 'x' })).toEqual({
      ok: true,
    });
    expect(asked).toEqual(['config']);
    expect(sent).toEqual([null, 'su-1']);
  });

  it('throws the 403 when the hook gives up, and without a hook', async () => {
    const sent = engine();
    const giveUp = createZveltioClient({
      baseUrl: 'https://engine.test',
      onStepUpRequired: async () => null,
    });
    await expect(giveUp.post('/api/collections', {})).rejects.toMatchObject({
      code: 'step_up_required',
    });
    const plain = createZveltioClient({ baseUrl: 'https://engine.test' });
    await expect(plain.post('/api/collections', {})).rejects.toMatchObject({
      code: 'step_up_required',
    });
    expect(sent).toEqual([null, null]);
  });
});
