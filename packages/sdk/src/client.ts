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
  /**
   * Relation fields whose records come along, each as `<field>_expanded`:
   * `customer`, one level further `customer.region`, or a collection that
   * points here, `invoices` (at most 100 a record, then `invoices_more`).
   */
  expand?: string[];
  /** The records as they were then: an ISO 8601 date and time. No `filter` or `search` with it. */
  asOf?: string;
  /** `none` leaves `total` and `pages` out and spares the engine the count. */
  count?: 'exact' | 'none';
}

/** What `get` takes beside the id. */
export type RecordParams = Pick<ListParams, 'fields' | 'expand'>;

/** A record of the history (`GET /api/revisions`). */
export interface Revision {
  id: string;
  collection: string;
  record_id: string;
  action: 'create' | 'update' | 'delete';
  user_id: string | null;
  created_at: string;
  /** What the record held, as far as the caller may read it. */
  data?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** A comment on a record. */
export interface RecordComment {
  id: string;
  comment: string;
  user_id: string | null;
  created_at: string;
  user_name?: string | null;
  user_email?: string | null;
}

/** An account, as `auth.me` answers it. */
export interface Account {
  id: string;
  email: string;
  name: string;
  image: string | null;
  /** False: with a mail server set, the first passkey or authenticator app waits for `sendVerificationEmail`. */
  emailVerified: boolean;
  [key: string]: unknown;
}

/** One of the signed-in person's notifications. */
export interface AppNotification {
  id: string;
  title: string;
  message: string;
  type: string;
  action_url: string | null;
  is_read: boolean;
  created_at: string;
  [key: string]: unknown;
}

/** What `functions.invoke` sends. */
export interface InvokeOptions {
  /** `POST` with a body, `GET` without one, when left out. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Text and form bodies go as they are; anything else as JSON. */
  body?: unknown;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** How `storage.image` answers a stored image. At least one of `width`, `height`, `format`. */
export interface ImageOptions {
  width?: number;
  height?: number;
  /** With both sizes: `contain` keeps the ratio, `stretch` does not. */
  fit?: 'contain' | 'stretch';
  format?: 'jpeg' | 'png' | 'webp';
  quality?: number;
}

export interface StorageFolder {
  id: string;
  name: string;
  parent_id: string | null;
  [key: string]: unknown;
}

function listQuery(params?: ListParams): string {
  const qs = new URLSearchParams();
  if (params?.page != null) qs.set('page', String(params.page));
  if (params?.limit != null) qs.set('limit', String(params.limit));
  if (params?.sort) qs.set('sort', params.sort);
  if (params?.order) qs.set('order', params.order);
  if (params?.search) qs.set('search', params.search);
  if (params?.filter) qs.set('filter', JSON.stringify(params.filter));
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (params?.fields?.length) qs.set('fields', params.fields.join(','));
  if (params?.expand?.length) qs.set('expand', params.expand.join(','));
  if (params?.asOf) qs.set('as_of', params.asOf);
  if (params?.count) qs.set('count', params.count);
  return query(qs);
}

/** `?…`, or nothing for no parameter. */
function query(qs: URLSearchParams): string {
  const text = qs.toString();
  return text ? `?${text}` : '';
}

function imageQuery(options: ImageOptions): string {
  const qs = new URLSearchParams();
  if (options.width != null) qs.set('w', String(options.width));
  if (options.height != null) qs.set('h', String(options.height));
  if (options.fit) qs.set('fit', options.fit);
  if (options.format) qs.set('format', options.format);
  if (options.quality != null) qs.set('quality', String(options.quality));
  return query(qs);
}

/**
 * A vector as `near` takes it in a URL (ADR 0082): float32s in base64url, since
 * 1536 numbers written out do not fit one. `filter: { embedding: { near: {
 * vector: encodeVector(v), max: 0.4 } } }`; each record answers its `_distance`.
 * With `search` and `blend: true` beside `vector`, words and meaning rank together.
 */
export function encodeVector(vector: readonly number[]): string {
  const view = new DataView(new ArrayBuffer(vector.length * 4));
  vector.forEach((n, i) => view.setFloat32(i * 4, n, true));
  let bytes = '';
  for (let i = 0; i < view.byteLength; i++) bytes += String.fromCharCode(view.getUint8(i));
  return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export type UniqueKey<T> = (keyof T & string) | Array<keyof T & string>;

const onQuery = (on: string | string[]) =>
  new URLSearchParams({ on: [on].flat().join(',') }).toString();

/** The id of the record an earlier operation of the batch wrote `as` this name. */
export interface BatchRef {
  $ref: string;
  /** Which record, from 0, when that operation wrote a list. */
  index?: number;
}

/** One write of `client.batch`. */
export type BatchOperation =
  | { op: 'create'; collection: string; data: Record<string, unknown>; as?: string }
  | { op: 'create'; collection: string; records: Record<string, unknown>[]; as?: string }
  | {
      op: 'upsert';
      collection: string;
      on: string[];
      data: Record<string, unknown>;
      as?: string;
    }
  | {
      op: 'update';
      collection: string;
      id: string | BatchRef;
      data: Record<string, unknown>;
      as?: string;
    }
  | { op: 'delete'; collection: string; id: string | BatchRef };

/**
 * What the operation would answer on its own; a delete's `record` is `{ success, id }`.
 * A create of `records` answers `records`, in the order sent, and no `record`.
 */
export interface BatchResult {
  status: number;
  record: Record<string, unknown> & { id: string };
  records?: Array<Record<string, unknown> & { id: string }>;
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
    return this.client['request']('GET', `${this.path}${listQuery(params)}`);
  }

  /**
   * Every record the filter finds, page after page, `limit` (100) at a time:
   * `for await (const order of orders.all({ filter })) …`. It follows the
   * cursor, so a record written meanwhile makes none repeat or go missing.
   */
  async *all(
    params?: Omit<ListParams, 'page' | 'cursor' | 'count' | 'asOf'>,
  ): AsyncGenerator<T, void, undefined> {
    const limit = params?.limit ?? 100;
    let cursor: string | undefined;
    for (let page = 1; ; page++) {
      const answer = await this.list({
        ...params,
        limit,
        count: 'none',
        ...(cursor ? { cursor } : { page }),
      });
      yield* answer.records;
      cursor = answer.next_cursor ?? undefined;
      if (cursor) continue;
      // A list ordered by likeness, or of a virtual collection, has pages only.
      const pagesOnly =
        answer.next_cursor === undefined || (answer.records[0] && '_distance' in answer.records[0]);
      if (!pagesOnly || answer.records.length < limit) return;
    }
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

  get(id: string, params?: RecordParams): Promise<T> {
    return this.client['request'](
      'GET',
      `${this.path}/${encodeURIComponent(id)}${listQuery(params)}`,
    );
  }

  getOne(id: string, params?: RecordParams): Promise<T> {
    return this.get(id, params);
  }

  /**
   * The address of the file the record owns in `field`, for a link or an `<img>`:
   * it stays the same when the file is replaced, and answers whoever may read the
   * record, a visitor too where `public` may. The field is one declared `ownsFile`
   * that an administrator opened (the permit `open_file`). `fileId` names one of several;
   * without it, the first.
   */
  fileUrl(id: string, field: string, fileId?: string): string {
    const one = fileId === undefined ? '' : `?file=${encodeURIComponent(fileId)}`;
    const record = `${this.path}/${encodeURIComponent(id)}`;
    return `${this.client['baseUrl']}${record}/files/${encodeURIComponent(field)}${one}`;
  }

  /** One record as it was at `when`, an ISO 8601 date and time. */
  getAsOf(
    id: string,
    when: string,
  ): Promise<{ record: T; time_travel: { as_of: string; snapshot_at: string } }> {
    return this.client['request'](
      'GET',
      `${this.path}/${encodeURIComponent(id)}${listQuery({ asOf: when })}`,
    );
  }

  /** At most 500 records in one transaction: all are created, or none. */
  createMany(
    records: Array<Omit<T, 'id' | 'created_at' | 'updated_at'>>,
  ): Promise<{ created: number; records: T[] }> {
    return this.client['request']('POST', `${this.path}/bulk`, { records });
  }

  /** At most 500 records, each with its `id` and the fields to change: all are, or none. */
  updateMany(
    records: Array<{ id: string } & Partial<Omit<T, 'id' | 'created_at' | 'updated_at'>>>,
  ): Promise<{ updated: number; records: T[] }> {
    return this.client['request']('PATCH', `${this.path}/bulk`, { records });
  }

  /** At most 500 records: all are deleted, or none. */
  deleteMany(ids: string[]): Promise<{ deleted: number; ids: string[] }> {
    return this.client['request']('DELETE', `${this.path}/bulk`, { ids });
  }

  /**
   * Update the record with the same `on` (a unique field, or the fields of a
   * composite unique index), or create it. Safe to send again.
   */
  upsert(
    data: Partial<Omit<T, 'id' | 'created_at' | 'updated_at'>>,
    { on }: { on: UniqueKey<T> },
  ): Promise<T> {
    return this.client['request']('POST', `${this.path}?${onQuery(on)}`, data);
  }

  /** At most 500 records, each updated or created by its `on`: all are, or none. */
  upsertMany(
    records: Array<Partial<Omit<T, 'id' | 'created_at' | 'updated_at'>>>,
    { on }: { on: UniqueKey<T> },
  ): Promise<{ created: number; updated: number; records: T[] }> {
    return this.client['request']('POST', `${this.path}/bulk?${onQuery(on)}`, { records });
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

const commentsPath = (collection: string, recordId: string) =>
  `/api/revisions/record/${encodeURIComponent(collection)}/${encodeURIComponent(recordId)}/comments`;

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

  /**
   * At most 100 writes of any collections, run in order: all are kept, or none.
   * `{ $ref: 'order' }` stands for the id of the record an earlier operation
   * wrote `as: 'order'`.
   */
  batch(operations: BatchOperation[]): Promise<{ results: BatchResult[] }> {
    return this.request('POST', '/api/data', { operations });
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
     * Start a sign-in with a provider (`google`, `github`, …): send the person
     * to the `url` answered. They come back to `callbackURL`, signed in.
     */
    loginWithProvider: (provider: string, callbackURL?: string) =>
      this.request<{ url: string }>('POST', '/api/auth/sign-in/social', {
        provider,
        callbackURL,
        disableRedirect: true,
      }),
    /** Start a sign-in through the organisation's own provider (SAML or OIDC), by its id. */
    loginWithSso: (providerId: string, callbackURL: string) =>
      this.request<{ url: string }>('POST', '/api/auth/sign-in/sso', { providerId, callbackURL }),
    /** Mail a sign-in link. The answer never says whether the address has an account. */
    sendLoginLink: (email: string, callbackURL?: string) =>
      this.request('POST', '/api/auth/sign-in/magic-link', { email, callbackURL }),
    /** The sign-in ways the installed extensions add; each starts at its `url`. Public. */
    providers: () =>
      this.request<{
        providers: Array<{
          id: string;
          label: string;
          kind: string;
          extension: string;
          url: string;
        }>;
      }>('GET', '/api/sign-in/providers'),
    twoFactor: {
      /** Start with an authenticator app: `totpURI` is the QR code's text. On once `verifyTotp` passes. */
      enable: (password: string) =>
        this.request<{ totpURI: string; backupCodes: string[] }>(
          'POST',
          '/api/auth/two-factor/enable',
          { password },
        ),
      /** The app's code: the end of `enable`, or the second step of a sign-in that answered `twoFactorRedirect`. */
      verifyTotp: (code: string) =>
        this.request('POST', '/api/auth/two-factor/verify-totp', { code }),
      /** A backup code in place of the app's, at sign-in. Each works once. */
      verifyBackupCode: (code: string) =>
        this.request('POST', '/api/auth/two-factor/verify-backup-code', { code }),
      /** New backup codes; the old ones stop working. Asks for a step-up. */
      newBackupCodes: (password: string) =>
        this.request<{ backupCodes: string[] }>(
          'POST',
          '/api/auth/two-factor/generate-backup-codes',
          { password },
        ),
      /** Asks for a step-up. */
      disable: (password: string) =>
        this.request('POST', '/api/auth/two-factor/disable', { password }),
    },
    /**
     * Confirm `action` with the authenticator app's code: the token that
     * `onStepUpRequired` answers. `(action) => client.auth.stepUp(action, code)`.
     */
    stepUp: async (action: string, code: string): Promise<string> =>
      (
        await this.request<{ token: string }>('POST', '/api/auth/step-up/verify', {
          action,
          code,
        })
      ).token,
    /**
     * Mail the link that confirms the signed-in person's own address, `email`. Opened in
     * the browser they are signed in with, it returns to `callbackURL`, a page of the app.
     */
    sendVerificationEmail: (email: string, callbackURL?: string) =>
      this.request('POST', '/api/auth/send-verification-email', { email, callbackURL }),
    /** Mail a link to `redirectTo`, a page of the app, which gets `?token=…`. */
    requestPasswordReset: (email: string, redirectTo?: string) =>
      this.request('POST', '/api/auth/request-password-reset', { email, redirectTo }),
    /** Set the password with that token. Ends every session and API key of the account. */
    resetPassword: (token: string, newPassword: string) =>
      this.request('POST', '/api/auth/reset-password', { token, newPassword }),
    changePassword: (currentPassword: string, newPassword: string) =>
      this.request('POST', '/api/auth/change-password', { currentPassword, newPassword }),
    /** The signed-in person, with their roles. */
    me: () => this.request<{ user: Account & { roles: string[] } }>('GET', '/api/me'),
    updateMe: (change: { name?: string; image?: string }) =>
      this.request<{ user: Account }>('PATCH', '/api/me', change),
    /** Everything the engine holds about the signed-in person. */
    exportMe: () =>
      this.request<{ exported_at: string } & Record<string, unknown>>('GET', '/api/me/export'),
    /** Erase the signed-in person's own account. Asks for the password, or a step-up. */
    deleteMe: async (password?: string) => {
      const answer = await this.request<{ success: true }>('DELETE', '/api/me', { password });
      if (this.bearer) this.setSessionToken(null);
      return answer;
    },
    /** What an invitation says, by the token in its link. Public. */
    invitation: (token: string) =>
      this.request<{
        email: string;
        name: string | null;
        role: string;
        expires_at: string;
        /** The unit it opens. */
        unit: string;
        /** The address has an account: that person signs in and accepts with the token alone. */
        has_account: boolean;
      }>('GET', `/api/invitations/${encodeURIComponent(token)}`),
    /**
     * With a password, make the invited account; it is not signed in: `login`
     * follows. With the token alone, join as the person signed in, whose address
     * must be the invited one.
     */
    acceptInvitation: (input: { token: string; password?: string; name?: string }) =>
      this.request('POST', '/api/invitations/accept', input),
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
    /** The units the signed-in person works in. */
    mine: () =>
      this.request<{
        tenants: Array<{ id: string; name: string; slug: string } & Record<string, unknown>>;
      }>('GET', '/api/tenants/me'),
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
    /** Run one, and answer its result: `run('finance/invoicing', 'createInvoice', { … })`. */
    run: async <R = unknown>(
      extension: string,
      name: string,
      input: Record<string, unknown> = {},
    ): Promise<R> => {
      const ext = extension.split('/').map(encodeURIComponent).join('/');
      const path = `/ext/${ext}/actions/${encodeURIComponent(name)}`;
      return (await this.request<{ result: R }>('POST', path, input)).result;
    },
  } as const;

  /** Call a database function the instance allows, with named arguments; its rows. */
  async rpc<Row = Record<string, unknown>>(
    fn: string,
    args: Record<string, unknown> = {},
  ): Promise<Row[]> {
    const { data } = await this.request<{ data: Row[] }>(
      'POST',
      `/api/rpc/${encodeURIComponent(fn)}`,
      args,
    );
    return data;
  }

  /** Edge functions, at `/api/fn/<name>`. */
  readonly functions = {
    /**
     * Run one. The answer is read by its content type: JSON, text, or a `Blob`
     * for the rest; `undefined` when there is none. A status that is not 2xx throws.
     */
    invoke: async <R = unknown>(name: string, options: InvokeOptions = {}): Promise<R> => {
      const { body, signal } = options;
      const { 'Content-Type': _json, ...own } = this.headers;
      const asItIs =
        typeof body === 'string' || body instanceof FormData || body instanceof URLSearchParams;
      const res = await this.send(
        `/api/fn/${encodeURIComponent(name)}${query(new URLSearchParams(options.query))}`,
        {
          method: options.method ?? (body === undefined ? 'GET' : 'POST'),
          headers: {
            ...own,
            ...(body !== undefined && !asItIs ? { 'Content-Type': 'application/json' } : {}),
            ...options.headers,
          },
          body: body === undefined || asItIs ? (body as BodyInit) : JSON.stringify(body),
          signal,
        },
      );
      const type = res.headers.get('content-type') ?? '';
      if (/[/+]json\b/i.test(type)) {
        const text = await res.text();
        return (text ? JSON.parse(text) : undefined) as R;
      }
      if (type.startsWith('text/')) return (await res.text()) as R;
      const blob = await res.blob();
      return (blob.size > 0 ? blob : undefined) as R;
    },
  } as const;

  /** Queries saved in Studio, run under the caller's own rights. */
  readonly savedQueries = {
    list: (collection?: string) =>
      this.request<{ queries: Array<Record<string, unknown> & { id: string; name: string }> }>(
        'GET',
        `/api/saved-queries${query(new URLSearchParams(collection ? { collection } : {}))}`,
      ),
    run: <R = unknown>(id: string, params: { page?: number; limit?: number } = {}) =>
      this.request<R>('POST', `/api/saved-queries/${encodeURIComponent(id)}/run`, params),
  } as const;

  /**
   * The history of records. For the tenant's administrators, signed in, and only
   * for records they may read; comments are for whoever may read the record.
   */
  readonly revisions = {
    list: (
      params: {
        collection?: string;
        recordId?: string;
        userId?: string;
        action?: Revision['action'];
        page?: number;
        limit?: number;
      } = {},
    ) => {
      const qs = new URLSearchParams();
      if (params.collection) qs.set('collection', params.collection);
      if (params.recordId) qs.set('record_id', params.recordId);
      if (params.userId) qs.set('user_id', params.userId);
      if (params.action) qs.set('action', params.action);
      if (params.page != null) qs.set('page', String(params.page));
      if (params.limit != null) qs.set('limit', String(params.limit));
      return this.request<{
        revisions: Revision[];
        pagination: { total: number; page: number; limit: number };
      }>('GET', `/api/revisions${query(qs)}`);
    },
    get: (id: string) =>
      this.request<{ revision: Revision }>('GET', `/api/revisions/${encodeURIComponent(id)}`),
    /**
     * Write a revision's values back, as an ordinary update of the record.
     * `skipped` names, by field, the linked records that are deleted since.
     */
    revert: (id: string) =>
      this.request<{
        success: true;
        record: Record<string, unknown>;
        skipped: { field: string; ids: string[] }[];
      }>('POST', `/api/revisions/${encodeURIComponent(id)}/revert`),
    comments: (collection: string, recordId: string) =>
      this.request<{ comments: RecordComment[] }>('GET', commentsPath(collection, recordId)),
    addComment: (collection: string, recordId: string, comment: string) =>
      this.request<{ comment: RecordComment }>('POST', commentsPath(collection, recordId), {
        comment,
      }),
    deleteComment: (commentId: string) =>
      this.request<{ success: true }>(
        'DELETE',
        `/api/revisions/record/comments/${encodeURIComponent(commentId)}`,
      ),
  } as const;

  /** The signed-in person's own notifications. A session only. */
  readonly notifications = {
    list: (params: { unreadOnly?: boolean; page?: number; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (params.unreadOnly) qs.set('unread_only', 'true');
      if (params.page != null) qs.set('page', String(params.page));
      if (params.limit != null) qs.set('limit', String(params.limit));
      return this.request<{
        notifications: AppNotification[];
        stats: { total: number; unread: number };
      }>('GET', `/api/notifications${query(qs)}`);
    },
    markRead: (id: string) =>
      this.request<{ success: true }>('PATCH', `/api/notifications/${encodeURIComponent(id)}/read`),
    markUnread: (id: string) =>
      this.request<{ success: true }>(
        'PATCH',
        `/api/notifications/${encodeURIComponent(id)}/unread`,
      ),
    markAllRead: () => this.request<{ success: true }>('POST', '/api/notifications/mark-all-read'),
    delete: (id: string) =>
      this.request<{ success: true }>('DELETE', `/api/notifications/${encodeURIComponent(id)}`),
    /** Delete those already read. */
    clearRead: () => this.request<{ success: true }>('DELETE', '/api/notifications/clear-all'),
    get: (id: string) =>
      this.request<{ notification: AppNotification }>(
        'GET',
        `/api/notifications/${encodeURIComponent(id)}`,
      ),
    /** Web push. `publicKey` is the browser's `applicationServerKey`; `null` when the instance has none. */
    webPush: {
      publicKey: async () =>
        (
          await this.request<{ publicKey: string | null }>(
            'GET',
            '/api/notifications/push/vapid-public-key',
          )
        ).publicKey,
      /**
       * The person's browsers. A password or factor reset empties it while each browser
       * keeps its half, so whether one is on is asked here, not of `getSubscription()`.
       */
      list: () =>
        this.request<{
          subscriptions: Array<{ endpoint: string; user_agent: string | null; created_at: string }>;
        }>('GET', '/api/notifications/push/subscriptions'),
      /** What the browser's `pushManager.subscribe()` gave. */
      subscribe: (subscription: Pick<PushSubscription, 'toJSON'>) => {
        const { endpoint, keys } = subscription.toJSON();
        return this.request<{ success: true }>('POST', '/api/notifications/push/subscribe', {
          endpoint,
          p256dh: keys?.p256dh,
          auth: keys?.auth,
        });
      },
      unsubscribe: (endpoint: string) =>
        this.request<{ success: true }>('DELETE', '/api/notifications/push/subscribe', {
          endpoint,
        }),
    },
    /** The devices of a native app that get the person's notifications. */
    devices: {
      list: () =>
        this.request<{
          tokens: Array<{
            id: string;
            platform: string;
            device_name: string | null;
            created_at: string;
          }>;
        }>('GET', '/api/notifications/push-tokens'),
      add: (input: { token: string; platform: 'fcm' | 'apns' | 'web'; device_name?: string }) =>
        this.request<{ success: true }>('POST', '/api/notifications/push-tokens', input),
      remove: (id: string) =>
        this.request<{ success: true }>(
          'DELETE',
          `/api/notifications/push-tokens/${encodeURIComponent(id)}`,
        ),
    },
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
        /** The unit the file lands in: one of those the person writes. */
        tenantId?: string;
        /** The collection that `tenantId` shares with this unit to write: the file is for its rows. */
        collection?: string;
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
      if (options?.collection) fd.append('collection', options.collection);
      return this.upload('/api/storage/upload', fd);
    },
    list: (folder?: string) =>
      this.get(`/api/storage${folder ? `?folder_id=${encodeURIComponent(folder)}` : ''}`),
    /** What is known of one file, not its bytes. */
    get: (id: string) => this.get<{ file: UploadedFile }>(`/api/storage/${encodeURIComponent(id)}`),
    delete: (key: string) => this.delete(`/api/storage/${encodeURIComponent(key)}`),
    /** A link that opens the file for anyone who has it, for `expires_in` seconds (an hour). */
    signedUrl: (id: string) =>
      this.get<{ url: string; expires_in: number }>(
        `/api/storage/${encodeURIComponent(id)}/signed-url`,
      ),
    /** The file's bytes. */
    download: async (id: string): Promise<Blob> => {
      const { url } = await this.storage.signedUrl(id);
      // The link carries its own right; on local storage it is a path of the engine.
      const res = await fetch(url.startsWith('/') ? `${this.baseUrl}${url}` : url, {
        credentials: 'omit',
      });
      return (await this.checked(res)).blob();
    },
    /** A stored image, resized or converted. */
    image: async (id: string, options: ImageOptions): Promise<Blob> => {
      const { 'Content-Type': _json, ...headers } = this.headers;
      const path = `/api/storage/${encodeURIComponent(id)}/transform${imageQuery(options)}`;
      return (await this.send(path, { method: 'GET', headers })).blob();
    },
    /**
     * The address of that image, for an `<img>` of a page whose person is signed in
     * by cookie. A client with a key or a bearer token uses `image`.
     */
    imageUrl: (id: string, options: ImageOptions): string =>
      `${this.baseUrl}/api/storage/${encodeURIComponent(id)}/transform${imageQuery(options)}`,
    folders: {
      list: () => this.get<{ folders: StorageFolder[] }>('/api/storage/folders'),
      create: (name: string, parent: string | null = null) =>
        this.post<{ folder: StorageFolder }>('/api/storage/folders', { name, parent_id: parent }),
      /** Rename a folder, or move it: `parent_id: null` is the top level. */
      update: (id: string, change: { name?: string; parent_id?: string | null }) =>
        this.patch<{ folder: StorageFolder }>(
          `/api/storage/folders/${encodeURIComponent(id)}`,
          change,
        ),
      /** What is in it moves to the top level. */
      delete: (id: string) =>
        this.delete<{ success: true }>(`/api/storage/folders/${encodeURIComponent(id)}`),
    },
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
