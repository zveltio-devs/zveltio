/**
 * Virtual Collection Adapter
 *
 * Proxies CRUD operations to an external API instead of querying PostgreSQL.
 * The calling route sees a uniform interface regardless of data source.
 *
 * RULE: Never fetch all data from external API and filter in memory.
 * The adapter translates query AST → URL parameters specific to the external API.
 * If the API doesn't support an operator, throw a clear error.
 */

export interface VirtualConfig {
  source_url: string;
  auth_type: 'none' | 'bearer' | 'api_key' | 'basic';
  auth_value?: string;
  /** zveltio_field_name → external_field_name */
  field_mapping: Record<string, string>;
  /** JSONPath-like selector for the items array, e.g. "$.data.items" or "$.results" */
  list_path: string;
  /** Field used as the record id, e.g. "id" */
  id_field: string;

  // ── Query Translation Config (optional, enables full filter translation) ──
  /** List endpoint path relative to source_url. Defaults to '/'. */
  list_endpoint?: string;
  /** Single-item endpoint with :id placeholder. Defaults to '/:id'. */
  get_endpoint?: string;
  /**
   * Operators this API supports. If defined, unsupported operators throw an error
   * instead of silently being ignored.
   * Supported values: 'eq' | 'neq' | 'gt' | 'lt' | 'gte' | 'lte' | 'in' | 'like' | 'search'
   */
  supported_operators?: string[];
  /** How the external API handles pagination. Defaults to 'page'. */
  pagination_style?: 'offset' | 'page' | 'cursor';
  /** Maximum page size the external API accepts. Defaults to 100. */
  max_page_size?: number;
}

/**
 * A stored `virtual_config` without its upstream credential. `auth_value` is
 * write-only: the collection GETs and the schema export (`schema pull`, the dev
 * writer's `schema/` files) serve the rest. A config stored as a jsonb string
 * (the shape 010 describes; `getVirtualConfig` still reads it) is parsed first,
 * and one that does not parse to a config is withheld whole.
 */
export function withoutAuthValue(config: unknown): unknown {
  let vc = config;
  if (typeof vc === 'string') {
    try {
      vc = JSON.parse(vc);
    } catch {
      return null;
    }
    // Encoded twice is no config `getVirtualConfig` can use, and may hold one.
    if (typeof vc === 'string') return null;
  }
  if (!vc || typeof vc !== 'object' || Array.isArray(vc)) return vc;
  const { auth_value: _secret, ...rest } = vc as Record<string, unknown>;
  return rest;
}

export interface VirtualQuery {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filters?: Array<{ field: string; op: string; value: any }>;
  sort?: { field: string; direction: 'asc' | 'desc' };
  page: number;
  limit: number;
  search?: string;
}

export interface VirtualListResult {
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  data: any[];
  total: number;
}

// safeFetch, not bare fetch + a one-off validatePublicUrl on the base URL: the
// old shape validated `source_url` and then fetched a DIFFERENT string (base +
// endpoint path) with fetch's default redirect-following, so a validated host
// could 302 the request straight to 169.254.169.254. safeFetch validates the
// exact URL it dials and re-validates every redirect hop.
import { safeFetch } from './edge-functions/safe-fetch.js';

function buildAuthHeaders(config: VirtualConfig): Record<string, string> {
  if (config.auth_type === 'bearer' && config.auth_value) {
    return { Authorization: `Bearer ${config.auth_value}` };
  }
  if (config.auth_type === 'api_key' && config.auth_value) {
    return { 'X-API-Key': config.auth_value };
  }
  if (config.auth_type === 'basic' && config.auth_value) {
    return { Authorization: `Basic ${btoa(config.auth_value)}` };
  }
  return {};
}

/** Extract a nested value using a simple dot-path selector (e.g. "$.data.items"). */
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function extractByPath(data: any, path: string): any[] {
  const parts = path
    .replace(/^\$\.?/, '')
    .split('.')
    .filter(Boolean);
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  let current: any = data;
  for (const part of parts) {
    if (current == null) return [];
    current = current[part];
  }
  return Array.isArray(current) ? current : current != null ? [current] : [];
}

/** Remap external field names to Zveltio field names using field_mapping. */
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function mapToZveltio(item: any, fieldMapping: Record<string, string>): any {
  if (!fieldMapping || Object.keys(fieldMapping).length === 0) return item;
  const external = new Set(Object.values(fieldMapping));
  const result: Record<string, unknown> = {};
  // A mapped field reads its source name alone, never the source's own field of that name.
  for (const [name, value] of Object.entries(item)) {
    if (!external.has(name) && !Object.hasOwn(fieldMapping, name)) result[name] = value;
  }
  for (const [zveltioField, externalField] of Object.entries(fieldMapping)) {
    if (externalField in item) result[zveltioField] = item[externalField];
  }
  return result;
}

/** Remap Zveltio field names back to external field names for write operations. */
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
function mapToExternal(item: any, fieldMapping: Record<string, string>): any {
  if (!fieldMapping || Object.keys(fieldMapping).length === 0) return item;
  const external = new Set(Object.values(fieldMapping));
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(item)) {
    if (Object.hasOwn(fieldMapping, name)) result[fieldMapping[name]!] = value;
    else if (!external.has(name)) result[name] = value;
  }
  return result;
}

/**
 * The record a write leaves behind: `body` over `before` under the source's own
 * names, read back. So a rule judges what the source is sent, where two fields
 * share a source name included.
 */
export function virtualAfter(
  config: VirtualConfig,
  before: Record<string, unknown>,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const { field_mapping: names } = config;
  return mapToZveltio({ ...mapToExternal(before, names), ...mapToExternal(body, names) }, names);
}

/**
 * Translate a VirtualQuery to URL parameters for the external API.
 * THROWS ERROR if an unsupported operator is requested and supported_operators is defined.
 * Does NOT do fetch-all — sends parameters directly to API.
 */
export function translateQuery(config: VirtualConfig, query: VirtualQuery): string {
  const params = new URLSearchParams();
  const supportedOps = config.supported_operators;
  const paginationStyle = config.pagination_style ?? 'page';
  const maxPageSize = config.max_page_size ?? 100;

  // Translate filters
  for (const filter of query.filters ?? []) {
    // The list parser hands canonical operators: `like` arrives as `ilike`,
    // and both translate the same below, so a config naming either admits both.
    const named = filter.op === 'ilike' || filter.op === 'like' ? ['like', 'ilike'] : [filter.op];
    if (supportedOps && !named.some((op) => supportedOps.includes(op))) {
      // No source_url here: the caller sees this message, and an operator may
      // put a credential in the URL.
      throw new Error(
        `Virtual source does not support operator "${filter.op}" ` +
          `on field "${filter.field}". Supported operators: ${supportedOps.join(', ')}`,
      );
    }

    // Map field name: zveltio field → external field
    const apiField = config.field_mapping?.[filter.field] ?? filter.field;

    switch (filter.op) {
      case 'eq':
        params.append(apiField, String(filter.value));
        break;
      case 'neq':
        params.append(`${apiField}[neq]`, String(filter.value));
        break;
      case 'gt':
        params.append(`${apiField}[gt]`, String(filter.value));
        break;
      case 'lt':
        params.append(`${apiField}[lt]`, String(filter.value));
        break;
      case 'gte':
        params.append(`${apiField}[gte]`, String(filter.value));
        break;
      case 'lte':
        params.append(`${apiField}[lte]`, String(filter.value));
        break;
      case 'in':
        params.append(
          `${apiField}[in]`,
          Array.isArray(filter.value) ? filter.value.join(',') : String(filter.value),
        );
        break;
      case 'like':
      case 'ilike':
        params.append(`${apiField}[like]`, String(filter.value));
        break;
      default:
        // Unknown operator — pass as-is if no supported_operators constraint
        params.append(`${apiField}[${filter.op}]`, String(filter.value));
    }
  }

  // Search
  if (query.search) {
    params.append('search', query.search);
  }

  // Pagination
  const effectiveLimit = Math.min(query.limit, maxPageSize);
  if (paginationStyle === 'offset') {
    params.append('offset', String((query.page - 1) * effectiveLimit));
    params.append('limit', String(effectiveLimit));
  } else {
    // page-based (default)
    params.append('page', String(query.page));
    params.append('per_page', String(effectiveLimit));
  }

  // Sort
  if (query.sort) {
    const apiField = config.field_mapping?.[query.sort.field] ?? query.sort.field;
    params.append('sort', `${query.sort.direction === 'desc' ? '-' : ''}${apiField}`);
  }

  return params.toString();
}

/**
 * Fetch list from Virtual Source — does NOT do fetch-all.
 * Translates query (filters, pagination, sort) directly to URL params and sends to API.
 */
export async function virtualList(
  config: VirtualConfig,
  query: VirtualQuery,
): Promise<VirtualListResult> {
  const headers = { Accept: 'application/json', ...buildAuthHeaders(config) };

  // Build URL with translated query
  const baseUrl = config.source_url.replace(/\/$/, '');
  const listPath = config.list_endpoint ?? '';
  const qs = translateQuery(config, query);
  const url = `${baseUrl}${listPath}${qs ? `?${qs}` : ''}`;

  const response = await safeFetch(url, { headers });
  if (!response.ok) {
    throw new Error(`Virtual source returned ${response.status}: ${await response.text()}`);
  }

  const json = await response.json();
  const extractPath = config.list_path || '$.data';
  const items = extractByPath(json, extractPath);
  const data = items.map((item) => mapToZveltio(item, config.field_mapping));
  const total: number = json.total ?? json.count ?? json.meta?.total ?? data.length;

  return { data, total };
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function virtualGetOne(config: VirtualConfig, id: string): Promise<any | null> {
  const headers = { Accept: 'application/json', ...buildAuthHeaders(config) };
  const baseUrl = config.source_url.replace(/\/$/, '');
  const getPath = (config.get_endpoint ?? '/:id').replace(':id', encodeURIComponent(id));
  const url = `${baseUrl}${getPath}`;

  const response = await safeFetch(url, { headers });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Virtual source returned ${response.status}: ${await response.text()}`);
  }

  const item = await response.json();
  return mapToZveltio(item, config.field_mapping);
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function virtualCreate(config: VirtualConfig, body: any): Promise<any> {
  const headers = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(config),
  };
  const externalBody = mapToExternal(body, config.field_mapping);

  // The collection resource is where the list is read from: a source with
  // `list_endpoint: '/items'` lists at base/items and creates there too. It
  // used to POST to the bare source_url, a different resource.
  const url = `${config.source_url.replace(/\/$/, '')}${config.list_endpoint ?? ''}`;
  const response = await safeFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(externalBody),
  });
  if (!response.ok) {
    throw new Error(`Virtual source returned ${response.status}: ${await response.text()}`);
  }

  const item = await response.json();
  return mapToZveltio(item, config.field_mapping);
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export async function virtualUpdate(config: VirtualConfig, id: string, body: any): Promise<any> {
  const headers = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(config),
  };
  const baseUrl = config.source_url.replace(/\/$/, '');
  const getPath = (config.get_endpoint ?? '/:id').replace(':id', encodeURIComponent(id));
  const url = `${baseUrl}${getPath}`;
  const externalBody = mapToExternal(body, config.field_mapping);

  const response = await safeFetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(externalBody),
  });
  if (!response.ok) {
    throw new Error(`Virtual source returned ${response.status}: ${await response.text()}`);
  }

  const item = await response.json();
  return mapToZveltio(item, config.field_mapping);
}

export async function virtualDelete(config: VirtualConfig, id: string): Promise<void> {
  const headers = { Accept: 'application/json', ...buildAuthHeaders(config) };
  const baseUrl = config.source_url.replace(/\/$/, '');
  const getPath = (config.get_endpoint ?? '/:id').replace(':id', encodeURIComponent(id));
  const url = `${baseUrl}${getPath}`;

  const response = await safeFetch(url, { method: 'DELETE', headers });
  if (response.status === 404 || response.status === 204) return;
  if (!response.ok) {
    throw new Error(`Virtual source returned ${response.status}: ${await response.text()}`);
  }
}
