export { ActionRefusal, ACTION_REFUSAL, type RefusalStatus } from './action-refusal.js';
export { todayIn } from './dates.js';
export { RESERVED_PATH_SEGMENTS, isReservedPath } from './reserved-paths.js';

/**
 * The prefix of a field an operator adds to a collection an extension owns
 * (ADR 0012 amendment 2). Such a name is the operator's: an extension may not
 * declare one, and its load never drops or alters one.
 */
export const OPERATOR_FIELD_PREFIX = 'my_';
export {
  isStorableNumeric,
  NumericConversionError,
  roundMoney,
  sumNumeric,
  toNumber,
  toNumberOrNull,
  toNumberSafe,
} from './numeric.js';

/**
 * The extension API: what an extension's code exports, and the `host` its
 * actions, jobs and routes are called with. The engine and extension authors
 * compile against this one file. Collections, permissions, screens and
 * everything else an extension has are declared in its manifest.
 */

/** The query of `host.collections.list`: `GET /api/data/:collection`'s own parameters. */
export interface DataApiReadQuery {
  page?: number;
  limit?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  /** The route's `?filter=` JSON, as an object or already serialized. */
  filter?: Record<string, unknown> | string;
  search?: string;
  cursor?: string;
  count?: 'exact' | 'none';
  /** Comma-separated relation fields, or collections that point here; `rel.next` goes one level further. */
  expand?: string;
  /** Comma-separated fields to answer; `rel.field` narrows an expanded relation. */
  fields?: string;
}

/**
 * The filter operators the engine's query compiler understands — the vocabulary
 * `buildCondition` accepts.
 *
 * Declared here rather than in the engine because this is the file an extension
 * author compiles against, and the engine imports it back (as it already does
 * for `RlsFilter`). One list: a repeated one is how this codebase's dominant
 * defect shape starts.
 */
export type FilterOp =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'like'
  | 'ilike'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'in'
  | 'not_in'
  | 'null'
  | 'not_null'
  /** `location` only: `{ lat, lng, radius }`, radius in metres (ADR 0019). */
  | 'near'
  /** `location` only: `{ minLat, minLng, maxLat, maxLng }` (ADR 0019). */
  | 'within';

export interface RequestUser {
  id: string;
  name: string;
  role: string;
  /** Present only for API-key auth — collection/action scopes. */
  scopes?: unknown;
  /** Present for session auth. */
  email?: string;
  /** API-key auth only: this key is exempt from row-level security. */
  rlsBypass?: boolean;
  /** API-key auth only: the `user` row authorship is recorded against. */
  authorUserId?: string | null;
}

/**
 * The default export of an extension's engine entry: the code behind the
 * actions and routes its manifest declares. Jobs are not here: they run in the
 * engine's job runner, from `engine/jobs.ts`, which default-exports them by name
 * (`ExtensionJob`).
 *
 * @example
 *   const extension: ZveltioExtension = { actions: { markPaid }, routes: { stripeWebhook } };
 *   export default extension;
 */
export interface ZveltioExtension {
  /**
   * The implementations of the manifest's `actions`, by name — one each, and no
   * more: the engine refuses to load an extension whose two lists differ. The
   * engine serves each at `POST /ext/<name>/actions/<action>`: it checks the
   * declared permission, validates the body against the declared `input`, and
   * runs the function with that body inside the request's transaction. A throw
   * fails the request and rolls back everything the action wrote.
   */
  actions?: Record<string, ExtensionAction>;
  /**
   * The handlers of the manifest's `routes` (ADR 0039), by the name each route
   * gives as `handler` — every one named, and no more: the engine refuses to
   * load an extension whose two lists differ. The engine mounts each declared
   * route under `/ext/<name>` and owns its HTTP layer: authentication (`access`),
   * tenant, body limit, rate limit, path parameters. A path not declared does
   * not exist.
   */
  routes?: Record<string, RouteHandler>;
  /**
   * What an extension written for v1 also had. The engine takes these and reads
   * none: name and category are the manifest's, and a `register` that uses its
   * arguments refuses the load. They go when v1 does.
   */
  name?: string;
  category?: string;
  mountStrategy?: 'global' | 'subapp';
  register?: () => Promise<void>;
}

/**
 * A declared route's handler (ADR 0039): the web-standard `Request` in, a
 * `Response` out — no framework object crosses the contract. `request.url` is
 * the URL the caller sent. A throw answers 500 and rolls back what the request
 * wrote, as an uncaught error in any route.
 */
export type RouteHandler = (
  request: Request,
  ctx: RouteHandlerContext,
) => Response | Promise<Response>;

/** What a declared route's handler gets besides the request. */
export interface RouteHandlerContext {
  /** The `:param` segments of the declared path, by name. */
  params: Record<string, string>;
  /** What every extension route has (ADR 0039 decision 4): nothing more. */
  host: DeclaredRouteHost;
}

/**
 * `RouteHost` — the collections as the caller (ADR 0025), stored files as the
 * caller (ADR 0034) — plus `enqueue` (ADR 0018), bound to the request.
 */
export interface DeclaredRouteHost extends RouteHost {
  /**
   * `ctx.internals.enqueue` for this request: queue one of the extension's
   * jobs from a `public` route the job names in `fromPublicRoutes`. Needs
   * `data:system`. On a worker-isolated route from the engine after
   * 3.0.0-beta.134.
   */
  enqueue?: (job: string, input: unknown) => Promise<string>;
  /**
   * No-caller ingress (ADR 0062, amendment 2026-11-28): on a declared `public`
   * route, read the collections this extension declares as the extension
   * itself, an actor with no identity — a webhook reading its signing secret
   * (a `secret` field comes back in plaintext, ADR 0024). Read only: the route
   * writes nothing and enqueues a job that does. Another extension's collection,
   * a write, a `caller` route, or an extension without `data:system` is
   * refused. Every read is audited (`extension.route.read`, ids only). A row
   * rule on a caller value matches no row for it (ADR 0040). Engines after
   * 3.0.0-beta.134, inline and worker-isolated.
   */
  own?: OwnCollections;
  /**
   * Signing in (ADR 0039 decision 7) and directory provisioning (decision 9).
   * Signing in is callable only from a declared `public` route of an extension
   * holding `auth:session`; the directory from a declared route of an extension
   * holding `identity:provision` — a `public` one, or a `caller` one whose
   * caller's author administers the tenant (ADR 0045). Anywhere else each call
   * throws. Engines from 3.0.0-beta.113; the directory from 3.0.0-beta.114;
   * on a worker-isolated route, with the same checks, from the engine after
   * 3.0.0-beta.132.
   */
  identity?: RouteIdentity;
}

/**
 * The one way an extension signs a person in: it says who signed in at its
 * provider, and the engine does the rest. The engine finds or creates the
 * account by `email` under its linking rule, refuses a disabled account, opens
 * the session (ending the person's other sessions once the request commits),
 * writes the audit entry with the provider as actor, and hands back the
 * headers that carry the session. `provider` is one of the ids this extension
 * declares in the manifest's `signInProviders`.
 */
export interface RouteIdentity {
  /**
   * Resolves to the account and the headers to answer with: `Set-Cookie`, and
   * `set-auth-token` for a caller that sent no session cookie. A refusal throws
   * an error whose `code` is `account_disabled` (403), `account_exists` (403: an
   * account for that address exists and this tenant has no claim to it),
   * `not_a_member` (403: this tenant does not admit the person — a withdrawn
   * member, or outside the default tenant an account that is not its member) or
   * `invalid_input` (400), with `status` set; the engine has audited it.
   * Without an approved `auth:session` it throws `capability_required` (403).
   */
  signIn(input: SignInInput): Promise<SignInResult>;
  /**
   * Record a sign-in the provider refused (a wrong password, an assertion that
   * did not validate): the engine writes the failed sign-in's audit entry.
   * `identifier` is what the person gave (a user name), never a secret. The
   * trail keeps only a keyed hash of it (`identifier_hash`), the same for every
   * attempt with that identifier in the tenant, never the value (engines after
   * 3.0.0-beta.134; `reason` is kept as given, so name no person in it).
   */
  signInRefused(input: { provider: string; identifier: string; reason: string }): Promise<void>;
  /*
   * Directory provisioning (ADR 0039 decision 9): a foreign system that manages
   * people — an identity provider speaking SCIM — keeps the accounts it
   * provisioned. The provider is your extension; `subject` is its own id for
   * an account (opaque, at most 1024 characters). Callable from a declared
   * route of an extension holding `identity:provision` (without it, each call
   * throws `capability_required`, 403): a `public` route, which authenticates
   * its caller itself, or a `caller` route (ADR 0045), where the caller's author
   * — the signed-in person, or the person who issued the API key — must
   * administer the running tenant (`admin`), else each call throws
   * `admin_required` (403). An identity provider then authenticates with an
   * engine API key (`zvk_…`) holding `$ext:<your name>`, listed in the
   * manifest's `apiKeyRoutes`. The engine's rules:
   *
   * - you reach only the accounts YOU provisioned, in the tenant the request
   *   runs in — another provider's, another tenant's or an account you did not
   *   create is `no_such_user` (404);
   * - each call is a whole act in the request's transaction, and the engine
   *   writes its audit entry with your extension as the actor;
   * - an existing account is never claimed by naming its e-mail
   *   (`account_exists`, 409).
   *
   * A refusal throws an error whose `code` is one of `no_such_user` (404),
   * `account_exists` / `email_taken` (409), `invalid_input` (400),
   * `user_not_owned` (403: the account is no longer this tenant's alone — a
   * member elsewhere, an instance admin — so its profile is not yours to
   * change), `role_not_allowed` (403: it administers the tenant),
   * `not_in_force` (403: its membership here ended or has not started — it can
   * be read and removed, not changed) or `user_protected` (403), with `status`
   * set. Engines from 3.0.0-beta.114.
   */
  /**
   * Create a NEW account for `email`, make it a `member` of the running tenant
   * and link it to `subject`. `active: false` provisions it as `setActive(false)`
   * would leave it.
   */
  provision?(input: DirectoryProvisionInput): Promise<DirectoryAccount>;
  /** Rename or re-address; only the fields that differ are written. */
  update?(subject: string, patch: { email?: string; name?: string }): Promise<DirectoryAccount>;
  /**
   * `false`: on a single-tenant instance, block sign-in by every method and end
   * the sessions; on a multi-tenant one, end the membership here, and block
   * sign-in only when no tenant is left in force. `true` undoes what your
   * `false` did — never an administrator's block or end date.
   */
  setActive?(subject: string, active: boolean): Promise<DirectoryAccount>;
  /**
   * Remove the account from the running tenant, ending its sessions when no
   * tenant is left in force; the account itself goes when nothing else holds it.
   */
  remove?(subject: string): Promise<void>;
  /** Your accounts in the running tenant, by creation; `limit` 100 by default, at most 1000. */
  list?(query?: { email?: string; limit?: number; offset?: number }): Promise<DirectoryAccount[]>;
  /** One of your accounts, or `null`. */
  get?(subject: string): Promise<DirectoryAccount | null>;
}

export interface DirectoryProvisionInput {
  subject: string;
  email: string;
  name?: string;
  /** Defaults to `true`. */
  active?: boolean;
}

/** An account as `host.identity`'s directory operations return it. */
export interface DirectoryAccount {
  subject: string;
  /** The engine's user id. */
  id: string;
  email: string;
  name: string;
  /** Your last `setActive` AND a membership in force in the running tenant. */
  active: boolean;
  /** ISO-8601, microseconds. */
  createdAt: string;
  updatedAt: string;
}

export interface SignInInput {
  /** A `signInProviders` id of this extension. */
  provider: string;
  /**
   * The person's stable id at the provider (an LDAP DN, a SAML NameID). The
   * audit entry keeps only a keyed hash of it (`subject_hash`), never the value
   * (engines after 3.0.0-beta.134).
   */
  subject: string;
  email: string;
  name?: string;
}

export interface SignInResult {
  user: { id: string; email: string; name: string };
  headers: Headers;
}

/**
 * One action: business logic over the input the engine validated. Returns the
 * response's `result`; throws `ActionRefusal` to answer the caller with a 4xx.
 */
export type ExtensionAction = (input: unknown, host: ActionHost) => Promise<unknown>;

/**
 * How an action reaches data: the data API, as the caller, inside the request's
 * transaction — permissions, RLS, column rules, hooks and audit are the route's.
 * Only the collections the manifest declares for the action: `reads` for
 * `read`/`list`, `writes` for `insert`/`update`/`delete` (which also need
 * `data:write`). `"*"` in either list reaches any collection the caller may
 * read or write, still only as the caller (ADR 0047; consented at install as
 * `collections:any:read` / `collections:any:write`). A refused write throws
 * with the data API's status, and the request fails with it.
 */
export interface ActionHost {
  collections: HostCollections;
  /**
   * The IANA zone "today" means for the request's tenant: the tenant's own
   * setting, else the instance's, else `UTC`. Pair with `todayIn`.
   */
  timezone: string;
  /**
   * Queue one of the jobs this action's manifest entry lists in `enqueues`, with
   * an `input` its schema accepts — anything else throws. Written in the request
   * transaction: the job exists only if the request commits. Needs `data:system`.
   * Resolves to the job's id.
   *
   * `{ files: true }` hands this one job the stored files the user handed the
   * request in `$files` (ADR 0032): it throws when the request carried none, for
   * a second job of the same call, once the action used `host.files`, and in an
   * action run by another action. Only
   * `true`: no form of `enqueue` takes ids. The id it resolves to is also the id
   * of the file the job may `put`. Engines from 3.0.0-beta.109.
   */
  enqueue(job: string, input: unknown, options?: { files?: true }): Promise<string>;
  /**
   * Run an action of an extension this one depends on (ADR 0014). The calling
   * action's manifest entry lists it in `calls` as `<extension>.<action>`; the
   * engine checks the caller holds that action's permission, validates `input`
   * against its schema, and runs it in the same request transaction, its writes
   * carrying the called extension's name. Resolves to what the action returns; a
   * refusal it throws reaches the caller unchanged. An action run this way cannot
   * run another. Absent on engines before 3.0.0-beta.94.
   */
  actions?: {
    run(extension: string, action: string, input: unknown): Promise<unknown>;
  };
  /**
   * The stored files the caller handed this request in `$files` (ADR 0052), as
   * the caller, and nothing else; needs the `files` capability. The grant has
   * one consumer: an action that used `host.files` cannot also `enqueue(…,
   * { files: true })`, and one that did cannot use `host.files`. Every call
   * throws 403 `file_not_granted` when the request carried no `$files`, and in
   * an action run by another action. Absent on engines before 3.0.0-beta.123.
   */
  files?: ActionHostFiles;
  /**
   * The engine's PDF renderer (ADR 0062 step 5); needs the `documents`
   * capability. Resolves to the PDF's bytes and stores nothing: an action that
   * hands them to its caller puts them with `host.files.put` and returns
   * `{ file }` (ADR 0052). The renderer lays out the HTML's text; it fetches
   * nothing. Throws 403 `capability_required` without `documents`, 413 past
   * 5 MB of HTML, 400 on an option it does not know, 502 when the render fails.
   * Absent on engines before 3.0.0-beta.147.
   */
  pdf?: ActionHostPdf;
}

/** The PDF renderer an action reaches through `host.pdf`. */
export interface ActionHostPdf {
  render(html: string, options?: PdfRenderOptions): Promise<Uint8Array>;
}

/** Page settings of `host.pdf.render`; every field optional (A4, portrait, 60 pt; 12 pt on `80mm`). */
export interface PdfRenderOptions {
  /** `80mm`: a till printer's roll, one page as long as its text, always portrait. */
  pageSize?: 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal' | '80mm';
  orientation?: 'portrait' | 'landscape';
  /** Points, 0 to 200. */
  margin?: number;
}

/**
 * An action's stored files: those its request handed it in `$files`, through
 * `/api/storage`'s checks for the same caller, in the request transaction.
 */
export interface ActionHostFiles {
  /**
   * A file of `ActionFiles.read`, with its bytes. Any other id throws 403
   * `file_not_granted`; a handed file the caller can no longer read, 404.
   */
  read(id: string): Promise<HostFile & { bytes: Uint8Array }>;
  /**
   * Let everyone in the tenant read a file of `ActionFiles.read`, as `PATCH
   * /api/storage/:id` with `visibility: "tenant"` does for the same caller: its
   * uploader or a tenant admin, else 403. A record that owns the file then opens
   * it to whoever may read the record, a visitor included, from a field an
   * administrator opened (`GET /api/data/:collection/:id/files/:field`). In the request transaction. Resolves
   * to the file without its bytes: its name and size, which `read` gives only with them. Engines after
   * 3.0.0-beta.155.
   */
  share(id: string): Promise<HostFile>;
  /**
   * Store the one file of `ActionFiles.write`: under its name, private, the
   * caller's own upload, counted against their quota. `contentType` is used
   * only when neither the bytes nor the name say what the file is. Its bytes
   * follow the request transaction: a refused action leaves no file. Throws
   * 403 without a write grant, 413 past `maxBytes` or over quota, 409 for a
   * second put.
   *
   * `tenantId` (ADR 0075 decision 9), as `POST /api/storage/upload`'s
   * `tenant_id`: absent or the caller's own unit stores it there, as always;
   * another unit of the caller's write set (`write_scope: "subtree"`) stores it
   * in that unit, counted against its quota, so that unit's rows may own it; any
   * other unit, whoever asks, throws 403 `unit_not_writable` and stores nothing.
   * Engines from 3.0.0-beta.145.
   */
  put(bytes: Uint8Array, options?: { contentType?: string; tenantId?: string }): Promise<HostFile>;
}

/** The data API, through `ActionHost` or `JobHost`, for the collections the manifest declares. */
export interface HostCollections {
  /**
   * The record, or `null` when the caller cannot see one with this id. On a
   * collection this extension owns, its `secret` fields come decrypted (as in
   * `list`); no other read path serves them.
   */
  read<T extends { [K in keyof T]: unknown } = Record<string, unknown>>(
    collection: string,
    id: string,
  ): Promise<T | null>;
  /**
   * `GET /api/data/:collection`'s body: `{ records, … }`. `T` is the record as
   * the caller declares it (`zveltio extension types` writes one per
   * collection); nothing checks it when it runs.
   */
  list<T extends { [K in keyof T]: unknown } = Record<string, unknown>>(
    collection: string,
    query?: DataApiReadQuery,
  ): Promise<RecordList<T>>;
  insert(collection: string, data: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * With `expect`, the update happens only if the row's current value of each
   * listed field is one of the given values — checked on the row locked for the
   * write, so a concurrent update waits and is then tested against the new row.
   * Otherwise it throws with status 409, code `precondition_failed`. Each field
   * must be one the caller can read.
   */
  update(
    collection: string,
    id: string,
    data: Record<string, unknown>,
    options?: { expect?: UpdateExpect },
  ): Promise<Record<string, unknown>>;
  delete(collection: string, id: string): Promise<void>;
  /**
   * `GET /api/data`'s body as the caller: every collection they may read, each
   * with only the fields they may see (a field they read but cannot write is
   * `readonly`), from the same gates the data API runs. Only in an action whose
   * manifest lists `"*"` in `reads`, with the `collections:any:read` consent
   * (ADR 0047); anywhere else — another action, a job, a route — it throws.
   * Absent on engines before 3.0.0-beta.135.
   */
  catalog?(): Promise<{ collections: CatalogCollection[] }>;
}

/** What `HostCollections.list` answers: the page of records, and the rest of the route's body. */
export interface RecordList<T extends { [K in keyof T]: unknown } = Record<string, unknown>> {
  records: T[];
  [member: string]: unknown;
}

/** One collection of `HostCollections.catalog`, as `GET /api/data` describes it. */
export interface CatalogCollection {
  name: string;
  display_name: string | null;
  singular_name: string | null;
  icon: string | null;
  fields: CatalogField[];
}

/** One field of a `CatalogCollection`: one the caller may read. */
export interface CatalogField {
  name: string;
  type: string;
  label: string | null;
  description: string | null;
  required: boolean;
  options: unknown;
  readonly?: true;
}

/**
 * A precondition on an update: field name to the values it may currently hold.
 * Values compare as text (`String(value)`), `null` as SQL NULL.
 */
export type UpdateExpect = Record<string, readonly (string | number | boolean | null)[]>;

/** One job: work over the input the engine validated when it was enqueued. */
export type ExtensionJob = (input: unknown, host: JobHost) => Promise<void>;

/**
 * How a job reaches data. A job has no caller: it acts as the extension, with
 * exactly the job's declared `reads` (read) and `writes` (create, update,
 * delete) — the data API's checks, as for an API key holding those scopes — in
 * the tenant it was enqueued in, in a transaction of its own. Rows it writes are
 * authored by the user whose action enqueued it, or enqueued the job that did.
 *
 * A worker-isolated extension's jobs run in the engine's job runner (ADR 0022,
 * ADR 0062 d6): a fresh process per run that the kernel lets open no socket,
 * read no file and start no process. `engine/jobs.ts` default-exports them by
 * name and `zveltio extension pack` bundles it as `engine/jobs.js`. The host is
 * the same, each call a message to the engine; nothing else (network, the file
 * system, environment) is reachable. The manifest's `memoryMb` (default 128) and `timeoutSeconds`
 * (default 60; at most 60, or 900 with egress) bound each run there. A job that
 * declares `egress` runs there too, first-party or not.
 */
export interface JobHost {
  collections: HostCollections;
  /** As `ActionHost.timezone`, for the tenant that enqueued the job. */
  timezone: string;
  /**
   * `fetch`, performed by the engine (ADR 0022): only to the authorities the
   * manifest's `egress` lists AND an administrator approved as
   * `egress:<authority>`, on every redirect hop, never to a private address;
   * at most 50 requests a run, 1 MiB up and 5 MiB down each. Each collection
   * call of such a job is its own transaction, so it must retry safely:
   * `expect` on updates, idempotency keys toward the remote. Present in the
   * job runner only (engines from 3.0.0-beta.103).
   */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * The job's egress slots (ADR 0026): `slot(name)` answers the authorities an
   * operator bound to a slot the manifest's `egressSlots` declares, or `[]`
   * while it is unbound — the capability is then off. `fetch` reaches bound
   * authorities as it reaches consented ones; a private address only when the
   * operator marked the binding private, cloud metadata never. Read it each
   * run: an operator may rebind it at any time. Engines from 3.0.0-beta.104.
   *
   * `connect(slot, { host, port, tls })` opens a byte stream to a `host:port`
   * bound to a slot declared `{ name, kind: "tcp" }` (ADR 0026 amendment:
   * IMAP, SMTP). The engine holds the socket and verifies TLS against `host`:
   * `implicit` from the start, `starttls` once the job calls `startTls()`
   * (refused while the server's plaintext is unread), `none` never. `read`
   * answers up to `max` bytes (64 KiB at most), or null once the server
   * closed. A run opens at most 4 streams and moves at most 64 MiB; a stream
   * idle for 60 s is closed. Engines from 3.0.0-beta.109.
   */
  egress?: {
    slot: (name: string) => Promise<string[]>;
    connect?: (slot: string, options: JobTcpOptions) => Promise<JobTcpStream>;
  };
  /**
   * The stored files its user handed it (ADR 0032), and nothing else; needs the
   * `files` capability. A job handed none — enqueued without `files: true`, by
   * a public route, or by an action another action ran — has none.
   * Engines from 3.0.0-beta.109.
   */
  files?: HostFiles;
  /** As `ActionHost.pdf` (ADR 0092). */
  pdf: ActionHostPdf;
  /** For a job that declares `mail` (ADR 0092). */
  mail: JobMail;
  /**
   * Queue another job of this extension, one this job's manifest entry lists in
   * `enqueues`, with an `input` its schema accepts (ADR 0107); anything else
   * throws. It runs as whoever enqueued this job, with the same author, and
   * without this job's `$files`. Written in this job's transaction, so it exists
   * only if the job commits; a job with `egress` or `mail` has none, so there it
   * is queued at once and a retry queues it again: claim the record first.
   * Resolves to the queued job's id.
   */
  enqueue(job: string, input: unknown): Promise<string>;
}

/** The engine's own mail server, as a job reaches it through `host.mail`. */
export interface JobMail {
  /**
   * Send one plain-text message, from the sender the administrator set; nothing
   * is returned, the server has taken it. Needs `mail: true` on the job and the
   * `mail:send` capability. At most 50 a run. It cannot be undone and the job
   * may be retried, so claim the record with `expect` before sending and write
   * the outcome after. Throws 409 `mail_not_configured` while no server is set,
   * 502 `mail_failed` with the server's answer, 400 and 413 on a bad message.
   */
  send(message: JobMailMessage): Promise<void>;
}

/** What `JobMail.send` sends. */
export interface JobMailMessage {
  /** 1 to 10 bare addresses. */
  to: string[];
  subject: string;
  text: string;
  /** Where an answer goes, since the sender is the engine's. */
  replyTo?: string;
  /** At most 5, and 10 MiB together. */
  attachments?: { filename: string; contentType?: string; content: Uint8Array | string }[];
}

/**
 * `$files`, beside an action's input in `POST /ext/<ext>/actions/<action>`: the
 * stored files the caller hands the job the action enqueues with
 * `{ files: true }` (ADR 0032), or the action's own `host.files` (ADR 0052). The engine takes it out before the input schema
 * and checks it as the caller first: each `read` id one they may read
 * (`/api/storage/:id`, else 404), at most 32; `write.name` an upload type
 * `/api/storage/upload` accepts; `write.maxBytes` at most 32 MiB. A member key
 * also needs `$storage` `read` for `read`, `create` for `write`. Only an HTTP
 * call carries it: `host.actions.run` refuses it with 400.
 */
export interface ActionFiles {
  read?: string[];
  write?: { name: string; maxBytes: number };
}

/**
 * A job's stored files: those its user handed it, checked again as that user on
 * every call (a revoked key, a file trashed or made private since, reads as
 * `null`). A call moves at most 32 MiB and a run 64 MiB, `put` and `get`
 * together; a refusal throws with its status.
 */
export interface HostFiles {
  /**
   * A file of `ActionFiles.read`, with its bytes, or `null` when it is gone or
   * its user may no longer read it. Any other id throws 403 `file_not_granted`.
   */
  get(id: string): Promise<(HostFile & { bytes: Uint8Array }) | null>;
  /**
   * Store the one file of `ActionFiles.write`: under its name, private, recorded
   * as its user's own upload and counted against their quota; Studio serves it
   * at `/api/storage/<id>`. Its id is the job's id, and a retried job's put
   * answers the file an earlier attempt stored. Throws 403 without a write
   * grant, 413 past `maxBytes` or over quota, 409 for a second put.
   */
  put(bytes: Uint8Array): Promise<HostFile>;
  /**
   * Delete the tenant's stored files directly in one folder that are older than
   * `olderThanDays`, whoever uploaded them: what a retention rule does (ADR
   * 0089). Needs `files:expire`, which is not `files`; the job needs no user
   * and no `$files`, so a scheduled one has it. At most 500 a call, oldest
   * first: `more` says to call again. The bytes go once the transaction
   * commits. A record that shows a deleted file keeps its reference. Throws 404
   * `folder_not_found` when the tenant has no such folder.
   */
  expire(rule: ExpireRule): Promise<{ ids: string[]; more: boolean }>;
}

/** What `HostFiles.expire` deletes. */
export interface ExpireRule {
  /** The folder's path from the top, names joined by `/`. Its subfolders are not reached. */
  folder: string;
  /** Whole days since the file was stored, 1 to 36500. */
  olderThanDays: number;
  /** Only files whose name ends in it, without the dot, in any case (`pdf`). */
  extension?: string;
}

/** A stored file, as `HostFiles` describes it. */
export interface HostFile {
  id: string;
  /** The name it was stored under (`original_name`). */
  name: string;
  /** The content type the engine detected from its bytes. */
  contentType: string;
  size: number;
}

/** Where `host.egress.connect` opens a stream (ADR 0026 amendment). */
export interface JobTcpOptions {
  host: string;
  port: number;
  tls: 'implicit' | 'starttls' | 'none';
}

/** A relayed TCP stream; the engine holds the socket. */
export interface JobTcpStream {
  read(max?: number): Promise<Uint8Array | null>;
  write(data: Uint8Array | string): Promise<void>;
  startTls(): Promise<void>;
  close(): Promise<void>;
}

/** `host.own` on a declared `public` route: its own collections, read as the extension. */
export type OwnCollections = Pick<HostCollections, 'read' | 'list'>;

/**
 * How a route reaches data (ADR 0025): `ctx.host(c)`, `c` the route's request
 * context. The collections the manifest declares (`collections`) and those its
 * actions and jobs read or write — `read`/`list` on the readable ones,
 * `insert`/`update`/`delete` on the writable ones. As the request's caller,
 * through the data API: the signed-in user or API key, or on one of the
 * extension's `publicRoutes` the tenant's `public` role, which reads only
 * (ADR 0020). Writes as the caller need `data:write`, and carry no action mark.
 *
 * Inline only: inside `ctx.internals.asSystem(collections, fn)` (needs
 * `data:system`, audited), the collections it names act as the extension
 * instead, as a job does — a key holding just those collections, in the
 * request's transaction and tenant; the others stay the caller's. A
 * worker-isolated route has no `ctx.internals`, so it always acts as its caller.
 *
 * On a collection this extension owns, `read`/`list` add its `secret` fields
 * decrypted, whoever the principal is. Engines from 3.0.0-beta.103.
 */
export interface RouteHost {
  collections: HostCollections;
  /**
   * Stored files as the route's caller (ADR 0034); needs the `files`
   * capability. Engines from 3.0.0-beta.110; on a worker-isolated extension's
   * declared routes, the same, from the engine after 3.0.0-beta.147.
   */
  files?: CallerFiles;
}

/**
 * Stored files as the request's caller: what `/api/storage` would let the same
 * user or API key do (a key needs `$storage` `create` / `delete`), through the
 * same checks, in the request's transaction. A throw from the route rolls back
 * a `put` with its bytes; a `delete`'s bytes go only once the request commits.
 * On one of the extension's `publicRoutes` there is no caller, and every call
 * throws 403. A refusal throws with `/api/storage`'s status.
 */
export interface CallerFiles {
  /**
   * Store `bytes` as a new private file of the caller named `name` (any type;
   * served inline only when it is an inline type, ADR 0033), in `folderId` when
   * given (a folder of the request's tenant, else 404). Counted against the
   * caller's quota (413 over it, or past the `max_upload_size_mb` setting).
   * `tenantId`: the unit it is stored in, as `ActionHostFiles.put` takes it.
   */
  put(
    name: string,
    bytes: Uint8Array,
    options?: { folderId?: string; tenantId?: string },
  ): Promise<HostFile>;
  /**
   * Delete a file the caller uploaded, or any file of the tenant for a tenant
   * admin: 404 for a file they cannot read, 403 for one they can read but not
   * delete.
   */
  delete(id: string): Promise<void>;
}

// ─── Studio extension API (available via window.__zveltio in IIFE bundles) ───

export interface StudioExtensionAPI {
  registerRoute(route: StudioRoute): void;
  registerFieldType(ft: StudioFieldType): void;
  registerAssetPreview(handler: AssetPreviewHandler): void;
  /**
   * Register a component into a named slot in core Studio (S3-03).
   * Slot names are stable strings declared by core (e.g. `dashboard.widgets`,
   * `collections.list.toolbar`). See the developer guide for the full list.
   */
  registerSlot(name: string, contribution: SlotContribution): void;
  /**
   * Drupal-style `hook_form_alter` for Studio forms (S3-02). The hook
   * receives a `form` object with `addField`, `hideField`, `reorder`,
   * `addValidator`. Form IDs are stable strings (e.g. `core:user-edit`,
   * `collection:zvd_contacts:edit`).
   */
  registerFormAlter(formId: string, hook: FormAlterHook): void;
  engineUrl: string;
}

/** S3-03: a single slot contribution. */
export interface SlotContribution {
  /** Svelte component to render. */
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any;
  /**
   * Lower runs first. Default 100. Two contributions with the same
   * priority render in registration order.
   */
  priority?: number;
  /**
   * Optional predicate. If returns false, the contribution is skipped.
   * `ctx` carries whatever the slot host passes (typically `{ user }`).
   */
  visible?: (ctx: Record<string, unknown>) => boolean;
  /** Optional props passed to the component. */
  props?: Record<string, unknown>;
}

/** S3-02: signature of a form-alter hook. */
export type FormAlterHook = (form: FormAlterAPI, ctx: Record<string, unknown>) => void;

/** S3-02: the surface form-alter hooks operate on. */
export interface FormAlterAPI {
  addField(spec: { after?: string; before?: string; field: FormField }): void;
  hideField(name: string): void;
  reorder(order: string[]): void;
  addValidator(fieldName: string, validator: (value: unknown) => string | null): void;
  readonly fields: ReadonlyArray<FormField>;
}

/** S3-02: minimal form schema shape consumed by alters + renderers. */
export interface FormSchema {
  /** Stable form id; matched by `registerFormAlter`. */
  id: string;
  /** Fields in render order. */
  fields: FormField[];
  /** Free-form metadata renderers may inspect. */
  meta?: Record<string, unknown>;
}

/** S3-02: a single form field as seen by alters. */
export interface FormField {
  name: string;
  type: string;
  label?: string;
  required?: boolean;
  hidden?: boolean;
  options?: Array<string | { value: string; label: string }>;
  validators?: Array<(value: unknown) => string | null>;
  /** Anything else the renderer needs. Renderers + alters share this loosely. */
  [k: string]: unknown;
}

export interface StudioRoute {
  path: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any; // Svelte component
  /** Sidebar label. Optional — when omitted, the route exists for routing
   *  but doesn't surface in the nav (use together with `hidden` for purely
   *  programmatic child routes). */
  label?: string;
  icon?: string;
  /** Sidebar group key. Optional; extensions that don't care about
   *  grouping can leave it off. */
  category?: string;
  children?: StudioRoute[];
  /** Display under a custom heading instead of the default category. Used
   *  by extensions that want a localized group label (e.g. "Trasabilitate"). */
  parent?: string;
  /** Hide from the sidebar even when label is set. Useful for detail
   *  pages (`/items/:id`) that are reachable via in-app navigation. */
  hidden?: boolean;
}

export interface StudioFieldType {
  type: string;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  editor: () => Promise<{ default: any }>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  display: () => Promise<{ default: any }>;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  filter?: () => Promise<{ default: any }>;
}

export interface AssetPreviewHandler {
  match: (asset: { url: string; name?: string; mimeType?: string }) => boolean;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  component: any; // Svelte component
}
