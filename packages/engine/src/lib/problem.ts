/**
 * Unified error envelope (H-13) — engine side.
 *
 * Guarantees every non-2xx response under `/api/*` and `/ext/*` is an RFC 9457
 * `application/problem+json` body, via three hooks wired in index.ts:
 *   - `problemOnError`     — thrown errors / HTTPException → envelope.
 *   - `problemNotFound`    — unmatched API routes → envelope.
 *   - `problemNormalizer()`— scoped middleware that rewraps any non-2xx a route
 *                            returned (legacy `c.json({ error })`, `c.notFound()`)
 *                            into the envelope, inferring a `code` from status.
 *
 * Routes that want a rich, stable `code` throw `problem(code, status, detail)`
 * instead of `c.json({ error }, status)`; everything else is upgraded for free.
 *
 * The `ProblemDetails` shape is the SDK contract (`@zveltio/sdk` → errors.ts);
 * it is mirrored here because the engine can't import the SDK root at build
 * time. Keep the two in sync.
 */

import type { Context, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { sqlState } from '../db/bun-sql-quirks.js';
import { requestId } from './request-id.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** RFC 9457 problem-details + Zveltio `code`/`traceId` — mirrors the SDK. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  code: string;
  traceId?: string;
  /**
   * Field failures, one `FieldError` each. A few codes carry an object instead,
   * documented with the code (`step_up_required`, `gone`, realtime `denied`).
   */
  errors?: FieldError[] | Record<string, unknown>;
}

/**
 * One failure in a request (ADR 0072). `pointer` is an RFC 6901 JSON Pointer
 * into the request body: `/title`, `/records/3/title`, or `""` for the body
 * as a whole. `code` is set where a stable one exists.
 */
export interface FieldError {
  pointer: string;
  detail: string;
  code?: string;
}

/** The RFC 6901 pointer of `path`: `['records', 3, 'a/b']` → `/records/3/a~1b`. */
export function jsonPointer(path: readonly PropertyKey[]): string {
  return path.map((s) => `/${String(s).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/** A `FieldError` at `path` (field names, row indexes) of the request body. */
export function fieldError(
  path: readonly PropertyKey[],
  detail: string,
  code?: string,
): FieldError {
  return code
    ? { pointer: jsonPointer(path), detail, code }
    : { pointer: jsonPointer(path), detail };
}

/** `errors` moved under `path`: a row's field failures inside a batch body. */
export function underPointer(path: readonly PropertyKey[], errors: FieldError[]): FieldError[] {
  const at = jsonPointer(path);
  return errors.map((e) => ({ ...e, pointer: at + e.pointer }));
}

/** `field: detail` lines, for a log or an exception message. */
export function fieldErrorText(errors: FieldError[]): string {
  return errors
    .map((e) => (e.pointer ? `${e.pointer.slice(1)}: ${e.detail}` : e.detail))
    .join('; ');
}

/**
 * Any `errors` value as the envelope sends it: an array becomes `FieldError[]`
 * (a zod issue by its `path`, a bare string at the body as a whole); an object
 * that is not an array passes as it is. The one place the shape is enforced.
 */
export function toFieldErrors(raw: unknown): FieldError[] | Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return [{ pointer: '', detail: raw }];
  if (!Array.isArray(raw))
    return typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  return raw.flatMap((x): FieldError[] => {
    if (typeof x === 'string') return [{ pointer: '', detail: x }];
    const o = (x ?? {}) as Record<string, unknown>;
    if (typeof o.pointer === 'string' && typeof o.detail === 'string') {
      const e: FieldError = { pointer: o.pointer, detail: o.detail };
      return [typeof o.code === 'string' ? { ...e, code: o.code } : e];
    }
    const detail = [o.message, o.detail, o.error].find((v) => typeof v === 'string') as
      | string
      | undefined;
    const path = Array.isArray(o.path) ? (o.path as PropertyKey[]) : [];
    const code = typeof o.code === 'string' ? o.code : undefined;
    // zod: an unknown key is reported on its parent; point at the key itself.
    if (code === 'unrecognized_keys' && Array.isArray(o.keys)) {
      return o.keys.map((k) => fieldError([...path, String(k)], 'unknown field', 'unknown_field'));
    }
    return [fieldError(path, detail ?? JSON.stringify(x), code)];
  });
}

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

const DEFAULT_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  410: 'gone',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'validation_failed',
  429: 'rate_limited',
  500: 'internal_error',
  501: 'not_implemented',
  502: 'bad_gateway',
  503: 'unavailable',
  504: 'gateway_timeout',
};

const statusTitle = (s: number): string =>
  STATUS_TITLES[s] ?? (s >= 500 ? 'Server Error' : 'Request Error');
const defaultCode = (s: number): string =>
  DEFAULT_CODES[s] ?? (s >= 500 ? 'internal_error' : 'request_error');

/**
 * An HTTPException carrying a stable `code` (+ optional structured `errors`).
 * Thrown by routes via `problem()`; `problemOnError` renders it to the envelope.
 */
export class ProblemException extends HTTPException {
  readonly code: string;
  readonly problemDetail?: string;
  readonly errors?: FieldError[] | Record<string, unknown>;
  /** Seconds a client should wait before retrying; sent as `Retry-After`. */
  retryAfter?: number;
  constructor(
    code: string,
    status: number,
    detail?: string,
    errors?: FieldError[] | Record<string, unknown>,
  ) {
    // Store the human detail as the HTTPException message (used if it escapes).
    super(status as ConstructorParameters<typeof HTTPException>[0], { message: detail ?? code });
    this.code = code;
    this.problemDetail = detail;
    this.errors = errors;
  }
}

/**
 * Build a thrown error carrying a stable code. Usage in a route:
 *   `throw problem('tenant.membership_required', 403, 'You are not a member…')`
 */
export function problem(
  code: string,
  status: number,
  detail?: string,
  errors?: FieldError[] | Record<string, unknown>,
): ProblemException {
  return new ProblemException(code, status, detail, errors);
}

function toResponse(p: ProblemDetails, retryAfter?: number): Response {
  const headers: Record<string, string> = { 'content-type': PROBLEM_CONTENT_TYPE };
  if (retryAfter !== undefined) headers['retry-after'] = String(retryAfter);
  return new Response(JSON.stringify(p), { status: p.status, headers });
}

/**
 * The columns a refusal by the column write guard (migration 072) names, or
 * null when `err` is something else. Matched on SQLSTATE and the guard's own
 * wording, not 42501 alone: that one also means a missing GRANT, a server fault.
 */
export function columnGuardRefusal(err: unknown): string[] | null {
  if (sqlState(err) !== '42501') return null;
  const m = /^column-level permission denies writing (.+) on \S+$/.exec(
    String((err as { message?: unknown } | null)?.message ?? ''),
  );
  return m?.[1] ? m[1].split(', ') : null;
}

/**
 * Why the request's own body made a handler throw, or null when the fault is
 * ours. A handler that reads `c.req.json()` throws a SyntaxError on a body that
 * is not JSON and a TypeError on the literal `null`, as our own bugs do too, so
 * the body is read again rather than the error trusted. Hono keeps its text.
 */
async function badBody(err: Error, c: Context): Promise<string | null> {
  if (!(err instanceof SyntaxError || err instanceof TypeError)) return null;
  const text = await c.req.text().catch(() => null);
  if (text === null || !c.req.header('content-type')?.includes('json')) return null;
  try {
    return JSON.parse(text) === null ? 'The request body must be a JSON object.' : null;
  } catch {
    return 'The request body is not valid JSON.';
  }
}

/** Hono `app.onError` handler — renders thrown errors as problem+json. */
export async function problemOnError(err: Error, c: Context): Promise<Response> {
  const instance = c.req.path;
  const traceId = requestId(c);

  if (err instanceof ProblemException) {
    return toResponse(
      {
        type: 'about:blank',
        title: statusTitle(err.status),
        status: err.status,
        code: err.code,
        detail: err.problemDetail,
        instance,
        traceId,
        errors: toFieldErrors(err.errors),
      },
      err.retryAfter,
    );
  }

  if (err instanceof HTTPException) {
    // A thrown HTTPException that carries its own response is answered with it,
    // as Hono's default handler does. It is how a handler that already wrote
    // refuses with a specific status and body AND rolls the request back (the
    // tenant middleware commits a request whose handler returned, any status).
    if (err.res) return err.getResponse();
    return toResponse({
      type: 'about:blank',
      title: statusTitle(err.status),
      status: err.status,
      code: defaultCode(err.status),
      // HTTPException messages are developer-set and safe to surface.
      detail: err.message || undefined,
      instance,
      traceId,
    });
  }

  // Postgres 22P02 (invalid_text_representation) — a malformed value reached the
  // query, almost always a bad path/query param cast to uuid/int/enum. That is a
  // client error, not a server fault, so render 400 instead of a scary 500. Core
  // data routes catch this earlier; this covers extension routes that query the
  // DB directly with an unvalidated `:id`.
  const state = sqlState(err);
  // 22007/22008/22015 say the same of a date, a time or an interval, 22026 of a
  // bit string.
  if (/^(22P02|22007|22008|22015|22026)$/.test(state)) {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(400),
      status: 400,
      code: 'invalid_parameter',
      detail: 'A request parameter has an invalid format.',
      instance,
      traceId,
    });
  }

  // A NUL character, which no Postgres text holds (22021), nor its jsonb (22P05).
  if (state === '22021' || state === '22P05') {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(400),
      status: 400,
      code: 'invalid_parameter',
      detail: 'A value contains a character that cannot be stored.',
      instance,
      traceId,
    });
  }

  // Postgres 22001 (string_data_right_truncation: a value longer than a
  // `char(n)`/`varchar(n)`) and 22003 (numeric_value_out_of_range: an integer
  // past `bigint`, a decimal past its precision). The value the client sent
  // does not fit the column: 422, not a 500.
  if (state === '22001' || state === '22003') {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(422),
      status: 422,
      code: state === '22001' ? 'value_too_long' : 'value_out_of_range',
      detail:
        state === '22001'
          ? 'A value is longer than its field allows.'
          : 'A number is outside the range its field allows.',
      instance,
      traceId,
    });
  }

  // 42P01 (undefined_table) on a collection's own table: `POST /api/collections`
  // answers 202 and a job makes the table a moment later. Logged, because a job
  // that failed for good looks the same from here.
  if (state === '42P01' && /"(?:\w+\.)?zvd_\w+"/.test(err.message)) {
    console.warn(`[collections] no table yet: ${err.message}`);
    return toResponse(
      {
        type: 'about:blank',
        title: statusTitle(503),
        status: 503,
        code: 'collection_not_ready',
        detail: 'The collection has no table yet. If it was just created, try again in a moment.',
        instance,
        traceId,
      },
      1,
    );
  }

  // A write the database refused column by column — an extension's `ctx.db`,
  // any path past the data API's own filter. The caller's fault, not ours.
  const guarded = columnGuardRefusal(err);
  if (guarded) {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(403),
      status: 403,
      code: 'column_write_denied',
      detail: `Fields are read-only for your role: ${guarded.join(', ')}`,
      instance,
      traceId,
    });
  }

  // A row the collection policy refuses (`zv_coll_*` WITH CHECK): a role
  // without the write grant, through an extension's `ctx.db`. Matched on the
  // wording as well, since a bare 42501 is also a missing GRANT — ours.
  if (
    state === '42501' &&
    /^new row violates row-level security policy/.test(
      String((err as { message?: unknown } | null)?.message ?? ''),
    )
  ) {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(403),
      status: 403,
      code: 'forbidden',
      detail: 'Your role may not write this row.',
      instance,
      traceId,
    });
  }

  // 55P03 (lock_not_available): a lock_timeout gave up on a table another
  // transaction holds — a schema change queued behind an index build, say.
  // Nothing is wrong with the request; the same one succeeds once the lock is free.
  if (state === '55P03') {
    return toResponse(
      {
        type: 'about:blank',
        title: statusTitle(503),
        status: 503,
        code: 'lock_timeout',
        detail: 'The resource is busy with another change; retry shortly.',
        instance,
        traceId,
      },
      5,
    );
  }

  // 57014 (query_canceled): the statement was stopped while it ran — a database
  // `statement_timeout` an operator set, or an operator's `pg_cancel_backend`.
  // Nothing is wrong with the request. A route with a ceiling of its own
  // (`statement-ceiling.ts`) answers its timeout itself. Logged: the operator
  // who did not stop it has a setting to look at.
  if (state === '57014') {
    console.warn(`[db] a statement was cancelled (${c.req.method} ${instance}): ${err.message}`);
    return toResponse(
      {
        type: 'about:blank',
        title: statusTitle(503),
        status: 503,
        code: 'query_canceled',
        detail: 'The database stopped this request before it finished; retry shortly.',
        instance,
        traceId,
      },
      5,
    );
  }

  // 40P01 (deadlock_detected): two requests waited for each other and PostgreSQL
  // ended this one. The data API answers it itself, with the same code.
  if (state === '40P01') {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(409),
      status: 409,
      code: 'write_conflict',
      detail: 'Another request was changing the same records or settings; try again.',
      instance,
      traceId,
    });
  }

  const refused = await badBody(err, c);
  if (refused) {
    return toResponse({
      type: 'about:blank',
      title: statusTitle(400),
      status: 400,
      code: 'invalid_body',
      detail: refused,
      instance,
      traceId,
    });
  }

  // Unknown error — never leak internals; log server-side, return generic 500.
  console.error(
    `[problem] unhandled error on ${c.req.method} ${instance} (trace ${traceId}):`,
    err,
  );
  return toResponse({
    type: 'about:blank',
    title: statusTitle(500),
    status: 500,
    code: 'internal_error',
    detail: 'An unexpected error occurred.',
    instance,
    traceId,
  });
}

/** Hono `app.notFound` handler — envelope for unmatched routes. */
export function problemNotFound(c: Context): Response {
  return toResponse({
    type: 'about:blank',
    title: statusTitle(404),
    status: 404,
    code: 'not_found',
    detail: `No route for ${c.req.method} ${c.req.path}.`,
    instance: c.req.path,
    traceId: requestId(c),
  });
}

/**
 * The issues of a serialized ZodError. zod 4 keeps `issues` off the JSON: a
 * zValidator body carries only `name` and `message`, the issues as a JSON
 * string, so every refused body answered a bare `bad_request` with no reason.
 */
function zodIssuesOf(error: object): unknown {
  const e = error as { issues?: unknown; name?: unknown; message?: unknown };
  if (e.issues !== undefined) return e.issues;
  if (e.name !== 'ZodError' || typeof e.message !== 'string') return undefined;
  try {
    const issues: unknown = JSON.parse(e.message);
    return Array.isArray(issues) ? issues : undefined;
  } catch {
    return undefined;
  }
}

/** Map a legacy/plain error body to a ProblemDetails for the given status. */
function normalizeBody(status: number, raw: string, c: Context): ProblemDetails {
  let parsed: Record<string, unknown> | null = null;
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  // `{ error: what, detail: why }` says both: the reason alone was dropped, and
  // "This rule cannot be enforced" told an administrator nothing to change.
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  const what = text(parsed?.error);
  const why = text(parsed?.detail);
  const detail =
    (what && why && what !== why && `${what}: ${why}`) ||
    what ||
    (typeof parsed?.message === 'string' && parsed.message) ||
    (typeof parsed?.detail === 'string' && parsed.detail) ||
    (!parsed && raw ? raw.slice(0, 500) : '') ||
    undefined;
  // zValidator emits { success:false, error: ZodError } — surface its issues.
  const zodIssues =
    parsed?.error && typeof parsed.error === 'object' ? zodIssuesOf(parsed.error) : undefined;
  const code =
    (typeof parsed?.code === 'string' && parsed.code) ||
    (zodIssues ? 'validation_failed' : defaultCode(status));

  return {
    type: 'about:blank',
    title: statusTitle(status),
    status,
    code,
    detail,
    instance: c.req.path,
    traceId: requestId(c),
    // `{ error: slug, message: text }` puts the slug in `detail`, so the text
    // travels in `errors`. `issues`: a route that answered a zod refusal itself.
    errors: toFieldErrors(
      zodIssues ??
        parsed?.errors ??
        parsed?.issues ??
        (typeof parsed?.message === 'string' && parsed.message !== detail
          ? [parsed.message]
          : undefined),
    ),
  };
}

/**
 * Scoped middleware: after the handler runs, if the response is a non-2xx that
 * is NOT already problem+json, rewrap it into the envelope. Mount on `/api/*`
 * and `/ext/*` so the whole JSON API surface is uniform. Thrown errors bypass
 * this (they hit `problemOnError`); this only upgrades RETURNED responses.
 */
export function problemNormalizer(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const status = c.res.status;
    if (status < 400) return;
    // A health 503 is the report, not an error: its body names the subsystem
    // that failed. Rewrapped, `/api/health/deep` told an operator only
    // "Service Unavailable". A 401/403 from the same routes is still wrapped.
    if (status === 503 && /^\/api\/health(\/|$)/.test(c.req.path)) return;
    const ct = c.res.headers.get('content-type') ?? '';
    if (ct.includes('application/problem+json')) return; // already an envelope
    // Written for whoever opened the link in their mail (lib/address-proof.ts).
    if (c.req.path === '/api/auth/verify-email' && ct.startsWith('text/html')) return;

    const raw = await c.res
      .clone()
      .text()
      .catch(() => '');
    const problemBody = normalizeBody(status, raw, c);

    // Preserve meaningful headers (rate-limit, www-authenticate, traceparent).
    const headers = new Headers(c.res.headers);
    headers.set('content-type', PROBLEM_CONTENT_TYPE);
    headers.delete('content-length'); // body size changed
    c.res = new Response(JSON.stringify(problemBody), { status, headers });
  };
}
