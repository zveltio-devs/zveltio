import { ZveltioApiError } from './errors.js';
import { goesInParts, type UploadedFile, uploadInParts } from './upload/index.js';

/** The header a step-up token rides in (engine lib/step-up.ts). */
const STEP_UP_HEADER = 'X-Zveltio-Step-Up';

type SendInit = Omit<RequestInit, 'headers'> & { headers: Record<string, string> };

export interface ZveltioClientConfig {
  baseUrl: string;
  apiKey?: string;
  /**
   * A session token for a client with no cookie jar (native app, server): sent as
   * `Authorization: Bearer`, with cookies off. Giving this or `onSessionToken`
   * turns that mode on; a browser leaves both unset and keeps the httpOnly cookie.
   */
  sessionToken?: string;
  /**
   * Called with each token the engine issues (sign-in, a session it replaces) and
   * with `null` on logout: persist it here and pass it back as `sessionToken`.
   */
  onSessionToken?: (token: string | null) => void;
  /**
   * Called when the engine answers 403 `step_up_required` (a configuration change,
   * or an action that wants a fresh second factor). Confirm the user's passkey or
   * TOTP for `action` and resolve with the step-up token; the call is then sent
   * once more with it. Resolve `null` to give up: the 403 is thrown as before.
   */
  onStepUpRequired?: (action: string) => Promise<string | null>;
  headers?: Record<string, string>;
  /**
   * The slug of the tenant to work in, asked on every call and sent as
   * `X-Tenant-Slug`; `null` leaves it to the address. The caller must be a member.
   */
  tenant?: () => string | null;
}

/** `GET /api/api-keys/self` — the key a client authenticates with, as the engine holds it. */
export interface ApiKeySelf {
  id: string;
  name: string;
  key_prefix: string;
  scopes: Array<{ collection: string; actions: string[] }>;
  tenant_id: string | null;
  expires_at: string | null;
  rls_bypass: boolean;
}

/** A key in `GET /api/me/api-keys` — never the hash or the raw key. */
export interface MemberApiKey extends ApiKeySelf {
  last_used_at: string | null;
  created_at: string;
  is_active: boolean;
}

/** `POST /api/me/api-keys`: explicit scopes and an expiry at most one year out. */
export interface MemberApiKeyInput {
  name: string;
  scopes: Array<{ collection: string; actions: string[] }>;
  expires_at: string;
  rls_bypass?: boolean;
}

/** A unit-to-unit share of one collection (ADR 0080): `read`, or `read_write` (insert, update, delete). */
export interface TenantShare {
  id: string;
  owner_tenant_id: string;
  grantee_tenant_id: string;
  collection: string;
  access: 'read' | 'read_write';
  expires_at: string | null;
  created_by: string | null;
  created_at: string;
  /** Unit names, on the list routes only (additive). */
  owner_tenant_name?: string;
  grantee_tenant_name?: string;
}

/** `POST /api/tenants/:id/shares`: upsert on (grantee, collection, owner). */
export interface TenantShareInput {
  grantee_tenant_id: string;
  collection: string;
  access: 'read' | 'read_write';
  /** Must be in the future; `null` or absent = no expiry. */
  expires_at?: string | null;
}

/** An action in `GET /api/actions` (ADR 0029): one the caller may run, with its input JSON Schema. */
export interface RunnableAction {
  extension: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ListParams {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  search?: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filter?: Record<string, any>;
  cursor?: string;
  /** Fields to answer, `id` always among them; without it, all the caller may read. */
  fields?: string[];
}

/**
 * A vector as `near` takes it in a URL (ADR 0082): float32s in base64url, since
 * 1536 numbers written out do not fit one. `filter: { embedding: { near: {
 * vector: encodeVector(v), max: 0.4 } } }`; each record answers its `_distance`.
 */
export function encodeVector(vector: readonly number[]): string {
  const view = new DataView(new ArrayBuffer(vector.length * 4));
  vector.forEach((n, i) => view.setFloat32(i * 4, n, true));
  let bytes = '';
  for (let i = 0; i < view.byteLength; i++) bytes += String.fromCharCode(view.getUint8(i));
  return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/**
 * What `GET /api/data/:collection` answers (`listRecords` in the engine). This
 * declared `{ data, total, page, limit }`, a shape the engine has never sent, so
 * every typed reader of `.data` got `undefined` — the sync manager's paged pull
 * among them, which applied no row at all.
 */
export interface ListResult<T> {
  records: T[];
  pagination: {
    /** Absent when the count was skipped. */
    total?: number;
    page: number;
    limit: number;
    pages?: number;
  };
  next_cursor?: string;
}

/** `GET /api/data/:collection/aggregate` (ADR 0050). */
export interface AggregateParams {
  /** `count`, or `count|sum|avg|min|max:<field>`; at most 8. */
  fn: string[];
  /** At most 3 fields. */
  groupBy?: string[];
  /** `<field>:day|week|month|year`, on a date field named in `groupBy`. */
  bucket?: string;
  /** Same filter shape as `ListParams.filter`. */
  filter?: Record<string, unknown>;
  search?: string;
  /** Groups returned: default 100, at most 500. */
  limit?: number;
}

export interface AggregateResult {
  data: Array<{ group: Record<string, unknown>; values: Record<string, number | string | null> }>;
  /** More groups exist past `limit`. */
  truncated: boolean;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
class CollectionRef<T extends Record<string, any>> {
  /** URL-encoded once, here: a record id is caller data (a slug, an email, a
   * composite key), and an unencoded `/`, `?` or `#` in one silently routes
   * the request somewhere else. */
  private readonly path: string;

  constructor(
    name: string,
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    private readonly client: ZveltioClient<any>,
  ) {
    this.path = `/api/data/${encodeURIComponent(name)}`;
  }

  list(params?: ListParams): Promise<ListResult<T>> {
    const qs = new URLSearchParams();
    if (params?.page != null) qs.set('page', String(params.page));
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.sort) qs.set('sort', params.sort);
    if (params?.order) qs.set('order', params.order);
    if (params?.search) qs.set('search', params.search);
    if (params?.filter) qs.set('filter', JSON.stringify(params.filter));
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.fields?.length) qs.set('fields', params.fields.join(','));
    const q = qs.toString();
    return this.client['request']('GET', `${this.path}${q ? `?${q}` : ''}`);
  }

  /** Aggregates under the list's read rules: the numbers the caller's own rows give. */
  aggregate(params: AggregateParams): Promise<AggregateResult> {
    const qs = new URLSearchParams({ fn: params.fn.join(',') });
    if (params.groupBy?.length) qs.set('group_by', params.groupBy.join(','));
    if (params.bucket) qs.set('bucket', params.bucket);
    if (params.filter) qs.set('filter', JSON.stringify(params.filter));
    if (params.search) qs.set('search', params.search);
    if (params.limit != null) qs.set('limit', String(params.limit));
    return this.client['request']('GET', `${this.path}/aggregate?${qs}`);
  }

  getMany(params?: ListParams): Promise<ListResult<T>> {
    return this.list(params);
  }

  get(id: string): Promise<T> {
    return this.client['request']('GET', `${this.path}/${encodeURIComponent(id)}`);
  }

  getOne(id: string): Promise<T> {
    return this.get(id);
  }

  create(data: Omit<T, 'id' | 'created_at' | 'updated_at'>): Promise<T> {
    return this.client['request']('POST', this.path, data);
  }

  update(id: string, data: Partial<Omit<T, 'id' | 'created_at' | 'updated_at'>>): Promise<T> {
    return this.client['request']('PATCH', `${this.path}/${encodeURIComponent(id)}`, data);
  }

  delete(id: string): Promise<{ success: boolean }> {
    return this.client['request']('DELETE', `${this.path}/${encodeURIComponent(id)}`);
  }
}

/**
 * ZveltioClient — generic over your schema type.
 *
 * Usage with generated types (run `zveltio generate-types` once):
 *
 *   import type { ZveltioSchema } from './zveltio-types';
 *   const client = createZveltioClient<ZveltioSchema>({ baseUrl: '...' });
 *   const { records } = await client.collection('products').list();
 *   //          ^-- typed as your Products interface
 *
 * Usage without types (untyped, same as before):
 *   const client = createZveltioClient({ baseUrl: '...' });
 */

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export class ZveltioClient<Schema extends Record<string, any> = Record<string, any>> {
  private baseUrl: string;
  private headers: Record<string, string>;
  private bearer: boolean;
  private sessionToken: string | null;
  private onSessionToken?: (token: string | null) => void;
  private onStepUpRequired?: (action: string) => Promise<string | null>;
  /** The tenant this client names, for a socket opened beside it. */
  readonly tenant: () => string | null;

  constructor(config: ZveltioClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.headers = {
      'Content-Type': 'application/json',
      ...(config.apiKey ? { 'X-API-Key': config.apiKey } : {}),
      ...config.headers,
    };
    this.bearer = config.sessionToken !== undefined || config.onSessionToken !== undefined;
    this.sessionToken = config.sessionToken ?? null;
    this.onSessionToken = config.onSessionToken;
    this.onStepUpRequired = config.onStepUpRequired;
    this.tenant = config.tenant ?? (() => null);
  }

  /** Switch to bearer mode with `token` (or sign this client out of it with `null`). */
  setSessionToken(token: string | null): void {
    this.bearer = true;
    this.sessionToken = token;
    this.onSessionToken?.(token);
  }

  /** The token bearer mode sends; null in cookie mode or when signed out. */
  getSessionToken(): string | null {
    return this.sessionToken;
  }

  /** Every call goes through here: the bearer out, a newly issued token in. */
  private async send(path: string, init: SendInit) {
    const res = await this.sendOnce(path, init);
    if (res.status !== 403 || !this.onStepUpRequired) return this.checked(res);
    const err = await ZveltioApiError.fromResponse(res);
    if (err.code !== 'step_up_required') throw err;
    const action = (err.errors as { action?: unknown } | undefined)?.action;
    const token = typeof action === 'string' ? await this.onStepUpRequired(action) : null;
    if (!token) throw err;
    return this.checked(
      await this.sendOnce(path, {
        ...init,
        headers: { ...init.headers, [STEP_UP_HEADER]: token },
      }),
    );
  }

  private async checked(res: Response): Promise<Response> {
    if (!res.ok) throw await ZveltioApiError.fromResponse(res);
    return res;
  }

  private async sendOnce(path: string, init: SendInit) {
    // `encodeURIComponent` leaves `.` and `..` as they are and fetch resolves
    // them (`%2e` too), so `collection('..').delete('me')` would reach
    // `DELETE /api/me`. No engine route has one, so a dot segment is caller data.
    const pathOnly = path.split(/[?#]/, 1)[0] ?? '';
    if (pathOnly.split('/').some((seg) => /^(\.|%2e){1,2}$/i.test(seg))) {
      throw new TypeError(`Refusing a dot segment in ${JSON.stringify(pathOnly)}`);
    }
    const tenant = this.tenant();
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...init.headers,
        ...(tenant ? { 'X-Tenant-Slug': tenant } : {}),
        ...(this.bearer && this.sessionToken
          ? { Authorization: `Bearer ${this.sessionToken}` }
          : {}),
      },
      // A cookie jar beside the bearer would carry a session the bearer then overrides.
      credentials: this.bearer ? 'omit' : 'include',
    });
    const issued = this.bearer ? res.headers.get('set-auth-token') : null;
    if (issued && issued !== this.sessionToken) this.setSessionToken(issued);
    return res;
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  private async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.send(path, {
      method,
      headers: this.headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    // `/api/auth/step-up/check-password` answers with no body.
    return res.status === 204 ? (undefined as T) : res.json();
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  get<T = any>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  post<T = any>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  patch<T = any>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  delete<T = any>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('DELETE', path, body);
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async upload<T = any>(path: string, formData: FormData): Promise<T> {
    const headers = { ...this.headers };
    delete headers['Content-Type'];
    const res = await this.send(path, { method: 'POST', headers, body: formData });
    return res.json();
  }

  /**
   * Returns a fully-typed collection reference.
   * If Schema is provided (via createZveltioClient<MySchema>()),
   * the return type reflects the collection's record shape.
   */
  collection<K extends keyof Schema & string>(name: K): CollectionRef<Schema[K]>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  collection(name: string): CollectionRef<Record<string, any>>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  collection(name: string): CollectionRef<any> {
    return new CollectionRef(name, this);
  }

  /** Auth helpers */
  readonly auth = {
    login: (email: string, password: string) =>
      this.request('POST', '/api/auth/sign-in/email', { email, password }),
    signup: (email: string, password: string, name: string) =>
      this.request('POST', '/api/auth/sign-up/email', { email, password, name }),
    logout: async () => {
      try {
        return await this.request('POST', '/api/auth/sign-out');
      } finally {
        if (this.bearer) this.setSessionToken(null);
      }
    },
    session: () => this.request('GET', '/api/auth/get-session'),
    /**
     * The API key this client was made with: its scopes, tenant, expiry and RLS
     * exemption — never the hash. 403 for a session, 401 for a key that no
     * longer authenticates.
     */
    apiKey: () => this.request<ApiKeySelf>('GET', '/api/api-keys/self'),
    /**
     * The signed-in member's own keys (`/api/me/api-keys`, ADR 0010), when the
     * instance lets members issue them. A session only; creating one needs a
     * step-up, which `onStepUpRequired` answers. The raw `key` is returned once.
     */
    apiKeys: {
      list: () => this.request<{ api_keys: MemberApiKey[] }>('GET', '/api/me/api-keys'),
      create: (input: MemberApiKeyInput) =>
        this.request<MemberApiKey & { key: string }>('POST', '/api/me/api-keys', input),
      revoke: (id: string) => this.request('DELETE', `/api/me/api-keys/${encodeURIComponent(id)}`),
    },
  } as const;

  /**
   * Units (ADR 0080 shares). Instance administrators who administer the unit
   * named by `unitId` only; the engine answers 403 otherwise.
   */
  readonly tenants = {
    shares: {
      /** What `unitId` shares out to other units of its tree. */
      list: (unitId: string) =>
        this.request<{ shares: TenantShare[] }>(
          'GET',
          `/api/tenants/${encodeURIComponent(unitId)}/shares`,
        ),
      /**
       * What other units share with `unitId`. Read-only, for any member of the
       * unit (the other share calls are for its administrators); `created_by` is
       * `null` unless the caller administers `unitId`.
       */
      sharedWithMe: (unitId: string) =>
        this.request<{ shares: TenantShare[] }>(
          'GET',
          `/api/tenants/${encodeURIComponent(unitId)}/shared-with-me`,
        ),
      /** Share a collection of `unitId` with another unit; changes access or expiry of an existing share. */
      put: (unitId: string, input: TenantShareInput) =>
        this.request<{ share: TenantShare }>(
          'POST',
          `/api/tenants/${encodeURIComponent(unitId)}/shares`,
          input,
        ),
      remove: (unitId: string, shareId: string) =>
        this.request<{ success: true }>(
          'DELETE',
          `/api/tenants/${encodeURIComponent(unitId)}/shares/${encodeURIComponent(shareId)}`,
        ),
    },
  } as const;

  /** Extension actions: `list()` is those this client's session or key may run. */
  readonly actions = {
    list: () => this.request<{ actions: RunnableAction[] }>('GET', '/api/actions'),
  } as const;

  /**
   * Storage helpers. A client made with `apiKey` needs a key holding the `$storage`
   * scope — `{ collection: '$storage', actions: ['read', 'create', 'update', 'delete'] }`
   * (`update` for `setVisibility`); a `*` collection does not include it, and the
   * engine answers 403 without it.
   */
  readonly storage = {
    /**
     * `tenantId`: the unit the file lands in, for a `write_scope: "subtree"` person
     * whose row of a child unit will own it; another unit is refused (403).
     *
     * A file above 8 MB goes in parts: a lost connection is waited out and the
     * upload goes on from where it was. `onProgress` and `signal` are for that
     * one; a smaller file is a single request.
     */
    upload: (
      file: File,
      folder?: string,
      options?: {
        tenantId?: string;
        onProgress?: (sent: number, total: number) => void;
        signal?: AbortSignal;
      },
    ): Promise<{ file: UploadedFile }> => {
      if (goesInParts(file, file.name)) {
        const { 'Content-Type': _json, ...own } = this.headers;
        return uploadInParts(
          (path, init) =>
            this.sendOnce(path, {
              ...init,
              headers: { ...own, ...init.headers },
              signal: init.method === 'DELETE' ? undefined : options?.signal,
            }),
          file,
          { ...options, name: file.name, folderId: folder },
        );
      }
      const fd = new FormData();
      fd.append('file', file);
      // The engine reads `folder_id`; a `folder` field is ignored and the file
      // lands in the root.
      if (folder) fd.append('folder_id', folder);
      if (options?.tenantId) fd.append('tenant_id', options.tenantId);
      return this.upload('/api/storage/upload', fd);
    },
    list: (folder?: string) =>
      this.get(`/api/storage${folder ? `?folder_id=${encodeURIComponent(folder)}` : ''}`),
    delete: (key: string) => this.delete(`/api/storage/${encodeURIComponent(key)}`),
    /** Who sees a file: its uploader alone (`personal`) or its tenant. Whoever may delete it. */
    setVisibility: (id: string, visibility: 'personal' | 'tenant') =>
      this.patch<{ file: Record<string, unknown> }>(`/api/storage/${encodeURIComponent(id)}`, {
        visibility,
      }),
    /** Move a file to another folder, `null` for the top level. Whoever may delete it. */
    move: (id: string, folder: string | null) =>
      this.patch<{ file: Record<string, unknown> }>(`/api/storage/${encodeURIComponent(id)}`, {
        folder_id: folder,
      }),
    /** Give a file another name, with the same extension. Whoever may delete it. */
    rename: (id: string, name: string) =>
      this.patch<{ file: Record<string, unknown> }>(`/api/storage/${encodeURIComponent(id)}`, {
        original_name: name,
      }),
    /** The caller's own stored bytes and allowance (a key's are its issuer's). */
    quota: () => this.get<{ used_bytes: number; quota_bytes: number }>('/api/storage/quota'),
  } as const;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function createZveltioClient<Schema extends Record<string, any> = Record<string, any>>(
  config: ZveltioClientConfig,
): ZveltioClient<Schema> {
  return new ZveltioClient<Schema>(config);
}
