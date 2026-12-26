import { goesInParts, uploadInParts } from '@zveltio/sdk/upload';
import { ENGINE_URL } from './config.js';

/**
 * `detail` with the reasons the envelope's `errors` carries: one
 * `{ pointer, detail }` per failure (ADR 0072), `pointer` a JSON Pointer into
 * the request body (`/title`, `/records/2/title` in a bulk write, `""` for the
 * body as a whole). Without them the toast said "Bad Request" and never which
 * field, row or why.
 */
/**
 * A JSON Pointer as a person reads it: `/meta~1tags/0` → `meta/tags/0`. RFC
 * 6901 escapes `/` as `~1` and `~` as `~0` inside a segment; `~1` is undone
 * first, so `~01` stays the literal `~1` it encodes.
 */
export function pointerPath(pointer: string): string {
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))
    .join('/');
}

function withReasons(detail: unknown, errors: unknown): string {
  const reasons = Array.isArray(errors)
    ? errors
        .map((x) => {
          const e = x as { pointer?: unknown; detail?: unknown } | null;
          if (typeof e?.detail !== 'string') return null;
          const at = typeof e.pointer === 'string' ? pointerPath(e.pointer) : '';
          return at ? `${at}: ${e.detail}` : e.detail;
        })
        .filter((r): r is string => !!r && r !== detail)
    : [];
  const head = typeof detail === 'string' ? detail : '';
  if (reasons.length === 0) return head;
  return head ? `${head}: ${reasons.join('; ')}` : reasons.join('; ');
}

/**
 * The unit the Studio is standing in.
 *
 * The engine has read `x-tenant-slug` off the request since tenancy shipped, and
 * this client never sent it — so with hierarchical units now in the product,
 * there was no way for a person to see which unit they were in, let alone move
 * between them. The value lives in `localStorage` because it is a per-browser
 * choice, not an account setting: the same administrator may want one tab on the
 * county office and another on a district.
 *
 * Absent, the engine falls back to its own resolution, which is the behaviour
 * every install had before this existed.
 */
const TENANT_KEY = 'zveltio.tenantSlug';

export function currentTenantSlug(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage?.getItem(TENANT_KEY) || null;
  } catch {
    return null; // private mode
  }
}

export function setCurrentTenantSlug(slug: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (slug) window.localStorage.setItem(TENANT_KEY, slug);
    else window.localStorage.removeItem(TENANT_KEY);
  } catch {
    // nothing to do — the header simply will not be sent
  }
}

function tenantHeader(): Record<string, string> {
  const slug = currentTenantSlug();
  return slug ? { 'x-tenant-slug': slug } : {};
}

/**
 * Send; when the engine answers 403 `step_up_required` — a configuration change
 * with no step-up window open (engine middleware/config-step-up.ts), or an
 * action that wants its own token — open the step-up dialog for the action it
 * names and send once more with the token. A step-up also opens the window, so
 * the next changes go straight through. Closing the dialog leaves the refusal
 * as the answer. A streamed body is read by the first send, so a request
 * carrying one is never resent (`replayable: false`): its refusal stands.
 */
async function withStepUp(
  send: (stepUp: Record<string, string>) => Promise<Response>,
  replayable = true,
): Promise<Response> {
  const res = await send({});
  if (res.status !== 403) return res;
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown; errors?: { action?: unknown } } | null;
  // The instance demands a second factor this session has not proven (ADR 0087):
  // nothing here loads until it has. The page is left, so no caller gets an
  // answer to act on: an admin layout would read this 403 as "signed out".
  if (
    body?.code === 'second_factor_required' ||
    body?.code === 'second_factor_enrollment_required'
  ) {
    const { leaveForSecondFactor } = await import('./second-factor.js');
    return leaveForSecondFactor() ? new Promise<never>(() => {}) : res;
  }
  if (body?.code !== 'step_up_required' || !replayable) return res;
  // Imported here: step-up.svelte.ts sends its own requests through this client.
  const { stepUp, STEP_UP_HEADER } = await import('./step-up.svelte.js');
  const action = typeof body.errors?.action === 'string' ? body.errors.action : 'config';
  let token: string;
  try {
    token = await stepUp.token(action);
  } catch {
    return res; // Cancelled, or the account has no factor: the refusal stands.
  }
  return send({ [STEP_UP_HEADER]: token });
}

/**
 * A path with a `.` or `..` segment (raw or `%2e`), which fetch would resolve:
 * `encodeURIComponent` leaves dots as they are, so a collection named `..`
 * turns `/api/data/../me` into `/api/me`. No engine route has one.
 */
function dotSegment(path: string): TypeError | null {
  const pathOnly = path.split(/[?#]/, 1)[0] ?? '';
  return pathOnly.split('/').some((seg) => /^(\.|%2e){1,2}$/i.test(seg))
    ? new TypeError(`Refusing a dot segment in ${JSON.stringify(pathOnly)}`)
    : null;
}

class ApiClient {
  private base: string;

  constructor(base: string) {
    this.base = base;
  }

  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  private async request<T>(method: string, path: string, body?: any): Promise<T> {
    // A FormData body goes as multipart: fetch sets the Content-Type with its
    // boundary. Stringified, it reached the engine as `{}`.
    const bad = dotSegment(path);
    if (bad) throw bad;
    const form = body instanceof FormData;
    const res = await withStepUp((stepUp) =>
      fetch(`${this.base}${path}`, {
        method,
        credentials: 'include',
        headers: {
          ...tenantHeader(),
          ...(body && !form ? { 'Content-Type': 'application/json' } : {}),
          ...stepUp,
        },
        body: form ? body : body ? JSON.stringify(body) : undefined,
      }),
    );

    if (!res.ok) {
      // Unified error envelope (H-13): prefer problem+json `detail`/`title`,
      // keep tolerant fallback for legacy `{ error }` bodies during the beta.
      const err = await res.json().catch(() => ({}));
      const message =
        withReasons(err.detail, err.errors) ||
        err.title ||
        err.error ||
        err.message ||
        `Request failed: ${res.status}`;
      const e = new Error(message) as Error & {
        code?: string;
        status?: number;
        traceId?: string;
        resource?: string;
        confidential?: boolean;
        canGrant?: Array<{ name: string }>;
      };
      e.code = err.code;
      e.status = res.status;
      e.traceId = err.traceId;
      // A refusal carries what the person needs to act: which resource, whether
      // it is confidential, and who can grant it. `detail` above is the
      // engine's English fallback for logs and curl; the UI renders these
      // fields translated (see `denialMessage`).
      if (err.code === 'permission_required') {
        e.resource = err.resource;
        e.confidential = err.confidential;
        e.canGrant = Array.isArray(err.can_grant) ? err.can_grant : [];
      }
      throw e;
    }

    return res.json();
  }

  /**
   * Low-level fetch wrapper for callers that need the Response object
   * itself (streaming downloads, non-JSON bodies, manual status handling).
   * Adds the engine base URL and credentials so callers don't have to
   * remember to set them. Use the typed `.get/.post/.put/.patch/.delete`
   * helpers for the common JSON-in/JSON-out flow.
   */
  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const bad = dotSegment(path);
    if (bad) return Promise.reject(bad);
    return withStepUp(
      (stepUp) =>
        fetch(`${this.base}${path}`, {
          credentials: 'include',
          ...init,
          headers: { ...tenantHeader(), ...(init.headers ?? {}), ...stepUp },
        }),
      !(init.body instanceof ReadableStream),
    );
  }

  get<T>(path: string) {
    return this.request<T>('GET', path);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  post<T>(path: string, body?: any) {
    return this.request<T>('POST', path, body);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  put<T>(path: string, body: any) {
    return this.request<T>('PUT', path, body);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  patch<T>(path: string, body: any) {
    return this.request<T>('PATCH', path, body);
  }
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  delete<T>(path: string, body?: any) {
    return this.request<T>('DELETE', path, body);
  }
}

export const api = new ApiClient(ENGINE_URL);

/** A `zv_media_files` row, as the storage routes answer it. */
export interface StoredFile {
  id: string;
  original_name: string;
  size: number | string;
  mimetype: string;
}

/** Store a file as the signed-in user: in one request, or in parts for a large one. */
export async function uploadFile(
  file: File,
  options: { folderId?: string; onProgress?: (sent: number, total: number) => void } = {},
): Promise<StoredFile> {
  if (goesInParts(file, file.name)) {
    const stored = await uploadInParts((path, init) => api.fetch(path, init), file, {
      ...options,
      name: file.name,
    });
    return stored.file as unknown as StoredFile;
  }
  const form = new FormData();
  form.append('file', file, file.name);
  if (options.folderId) form.append('folder_id', options.folderId);
  return (await api.post<{ file: StoredFile }>('/api/storage/upload', form)).file;
}

// Short-lived in-memory cache to prevent duplicate requests when switching tabs.
// collections/list and field-types rarely change — 30s TTL is safe.
interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
const _cache = new Map<string, CacheEntry<any>>();
const TTL = 30_000;

function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = _cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.data);
  return fn().then((data) => {
    _cache.set(key, { data, expiresAt: Date.now() + TTL });
    return data;
  });
}

export function invalidateCollectionsCache() {
  _cache.delete('collections:list');
  _cache.delete('collections:field-types');
}

/**
 * Drop every memoised response.
 *
 * The Studio is a single-page app: signing out and back in never reloads the
 * page, so this Map outlives the session that filled it. What it holds is
 * tenant-scoped — the collection list is the schema of one unit — so a hit
 * served to the next account is a disclosure, not a stale screen. Called from
 * `auth` whenever the signed-in identity changes.
 */
export function clearApiCache() {
  _cache.clear();
}

// Typed helpers
export const collectionsApi = {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  list: () => cached('collections:list', () => api.get<{ collections: any[] }>('/api/collections')),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  get: (name: string) => api.get<{ collection: any }>(`/api/collections/${name}`),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  create: (data: any) =>
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    api.post<{ collection: any; job_id: string }>('/api/collections', data).then((r) => {
      invalidateCollectionsCache();
      return r;
    }),
  delete: (name: string) =>
    api.delete(`/api/collections/${name}`).then((r) => {
      invalidateCollectionsCache();
      return r;
    }),
  fieldTypes: () =>
    cached('collections:field-types', () =>
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      api.get<{ field_types: any[] }>('/api/collections/field-types'),
    ),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  jobStatus: (jobId: string) => api.get<{ job: any }>(`/api/collections/jobs/${jobId}`),
  /** Polls a schema job (a retype, DR-36) until it settles: its result, or its error thrown. */
  waitForJob: async <T>(jobId: string): Promise<T> => {
    for (;;) {
      const { job } = await collectionsApi.jobStatus(jobId);
      if (job.status === 'completed') return job.result as T;
      if (job.status === 'failed') throw new Error(job.error ?? 'Schema change failed');
      await new Promise((r) => setTimeout(r, 1000));
    }
  },
};

/**
 * Query parameters as callers actually write them.
 *
 * `Record<string, string>` was the declared type while every paging call site
 * passed `{ limit: 25, offset: 0 }` — numbers. It worked, because
 * `URLSearchParams` coerces, and it was a type error nobody could see: the
 * Studio's `typecheck` is `tsc`, which does not read `.svelte` files at all.
 */
export type QueryParams = Record<string, string | number | boolean>;

function toQueryString(params: QueryParams): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) out.set(k, String(v));
  return out.toString();
}

/** A collection name or a record id as one path segment: `../users` stays a name, not a path. */
const seg = encodeURIComponent;

export const dataApi = {
  list: (collection: string, params?: QueryParams) => {
    const qs = params ? `?${toQueryString(params)}` : '';
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    return api.get<{ records: any[]; pagination: any }>(`/api/data/${seg(collection)}${qs}`);
  },
  /** ADR 0050: the numbers the caller's own rows give. */
  aggregate: (collection: string, params: QueryParams) =>
    api.get<{
      data: Array<{
        group: Record<string, unknown>;
        values: Record<string, number | string | null>;
      }>;
      truncated: boolean;
    }>(`/api/data/${seg(collection)}/aggregate?${toQueryString(params)}`),
  // Note: GET/POST/PATCH return the record directly (no { record: ... } wrapper)
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  get: (collection: string, id: string) => api.get<any>(`/api/data/${seg(collection)}/${seg(id)}`),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  create: (collection: string, data: any) => api.post<any>(`/api/data/${seg(collection)}`, data),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  update: (collection: string, id: string, data: any) =>
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    api.patch<any>(`/api/data/${seg(collection)}/${seg(id)}`, data),
  delete: (collection: string, id: string) => api.delete(`/api/data/${seg(collection)}/${seg(id)}`),
  /** `POST /api/data/:collection/bulk`: up to 500 records, all or nothing; the created ones in order. */
  bulkCreate: (collection: string, records: Record<string, unknown>[]) =>
    api.post<{ created: number; records: { id: string }[] }>(`/api/data/${seg(collection)}/bulk`, {
      records,
    }),
  bulkDelete: (collection: string, ids: string[]) =>
    api.delete<{ deleted: number }>(`/api/data/${seg(collection)}/bulk`, { ids }),
  /**
   * `PATCH /api/data/:collection/bulk`: up to 500 records, all or nothing (ADR
   * 0044). One refused row (rules, validation, a hook) refuses the batch with a
   * 422 `bulk_refused` that names every refused row, and nothing is written; the
   * thrown error's message lists them.
   */
  bulkUpdate: (collection: string, records: ({ id: string } & Record<string, unknown>)[]) =>
    api.patch<{ updated: number }>(`/api/data/${seg(collection)}/bulk`, { records }),
};

export const usersApi = {
  list: async (params?: QueryParams) => {
    const qs = params ? `?${toQueryString(params)}` : '';
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const data = await api.get<{ users: any[]; pagination?: { total?: number } }>(
      `/api/users${qs}`,
    );
    // The total travels with the rows: returning the array alone left the
    // users screen counting the page it had just fetched as the whole list.
    return { users: data.users || [], total: data.pagination?.total ?? data.users?.length ?? 0 };
  },
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  get: (id: string) => api.get<{ user: any }>(`/api/users/${id}`),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  invite: (data: any) =>
    api.post<{ email_sent: boolean; invite_url: string; expires_at: string }>(
      '/api/users/invite',
      data,
    ),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  update: (id: string, data: any) => api.patch<{ user: any }>(`/api/users/${id}`, data),
  delete: (id: string) => api.delete(`/api/users/${id}`),
};

export const settingsApi = {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  getAll: () => api.get<Record<string, any>>('/api/settings'),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  getPublic: () => api.get<Record<string, any>>('/api/settings/public'),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  update: (key: string, value: any) => api.put(`/api/settings/${key}`, { value }),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  updateBulk: (data: Record<string, any>) => api.patch('/api/settings/bulk', data),
};

/** One event sent to one webhook; `status` is the receiver's HTTP answer, null when none came. */
export interface WebhookDelivery {
  id: string;
  payload: { event: string; collection: string };
  attempt: number;
  max_attempts: number;
  status: number | null;
  response_body: string | null;
  error: string | null;
  delivered_at: string | null;
  created_at: string;
}

export const webhooksApi = {
  list: async () => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const data = await api.get<{ webhooks: any[] }>('/api/webhooks');
    return data.webhooks || [];
  },
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  get: (id: string) => api.get<{ webhook: any }>(`/api/webhooks/${id}`),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  create: (data: any) => api.post<{ webhook: any; secret: string }>('/api/webhooks', data),
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  update: (id: string, data: any) => api.patch<{ webhook: any }>(`/api/webhooks/${id}`, data),
  delete: (id: string) => api.delete(`/api/webhooks/${id}`),
  rotateSecret: (id: string) => api.post<{ secret: string }>(`/api/webhooks/${id}/rotate-secret`),
  test: (id: string) =>
    api.post<{ success: boolean; status: number | null; error?: string }>(
      `/api/webhooks/${id}/test`,
    ),
  deliveries: async (id: string) =>
    (await api.get<{ deliveries: WebhookDelivery[] }>(`/api/webhooks/${id}/deliveries`)).deliveries,
  /** Deliveries whose last retry failed, over every webhook (up to 500). */
  abandoned: async () =>
    (await api.get<{ entries: { webhookId: string }[] }>('/api/webhooks/dlq?limit=500')).entries,
  replayAbandoned: () => api.post<{ replayed: number }>('/api/webhooks/dlq/replay'),
};

/**
 * The roles the signed-in user holds here (`GET /api/me`): what a flow or a
 * webhook may be saved to run as (ADR 0004). The engine checks it again.
 */
export const heldRoles = async (): Promise<string[]> =>
  (await api.get<{ user: { roles?: string[] } }>('/api/me')).user.roles ?? [];

/** The role a new flow or webhook preselects: the tenant's member role when held. */
export const defaultRunAsRole = (roles: string[]): string =>
  roles.includes('tenant_member') ? 'tenant_member' : (roles[0] ?? '');

export const importApi = {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  jobs: () => api.get<{ jobs: any[] }>('/ext/data/import/jobs'),
};

/**
 * `zonesApi` and `viewsApi` were here.
 *
 * Zones became SITES and views became `collection_list` BLOCKS when
 * content/portals and content/page-builder merged into content/pages, and the
 * engine stopped mounting `/api/zones` and `/api/views` with them. Both helpers
 * outlived their routes: every method pointed at a 404, and nothing in the
 * Studio called either — the intranet and the client portal reach
 * `/ext/content/pages/sites/...` directly.
 *
 * Deleted rather than repointed. A repointed helper with no callers is the same
 * dead code with a working URL.
 */
