import type { ViewApi } from './host.js';

/**
 * Query parameters as callers actually write them.
 *
 * `Record<string, string>` was the declared type while every paging call site
 * passed `{ limit: 25, offset: 0 }` — numbers. It worked, because
 * `URLSearchParams` coerces, and it was a type error nobody could see: the
 * Studio's `typecheck` is `tsc`, which does not read `.svelte` files at all.
 */
export type QueryParams = Record<string, string | number | boolean>;

export function toQueryString(params: QueryParams): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) out.set(k, String(v));
  return out.toString();
}

/** A collection name or a record id as one path segment: `../users` stays a name, not a path. */
const seg = encodeURIComponent;

/** The data API over a front end's own client: one set of calls for the Console and the App. */
export const dataApiOf = (api: ViewApi) => ({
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
});

export type DataApi = ReturnType<typeof dataApiOf>;
