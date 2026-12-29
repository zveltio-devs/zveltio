/**
 * Extension manifest schema, types, and studio-page embedding.
 *
 * Extracted from `extension-loader.ts` (H-04 split). Owns the single source of
 * truth for what an extension's `manifest.json` may contain (`ManifestSchema`
 * Zod validator), the derived `ExtensionManifest` type, the `ManifestMeta`
 * shape cached for the Studio `/api/extensions` endpoint, and `embedPageSchemas`
 * (reads + inlines declarative studio-page JSON schemas at load time).
 *
 * Kept as a standalone module so the per-phase load helpers can import the
 * manifest type without a circular import back into the loader. The loader
 * re-exports these names so existing import sites keep working.
 */

import { join } from 'path';
import { z } from 'zod';
import { CAPABILITIES, isKnownCapability } from './capabilities.js';
import { manifestFile } from './extension-paths.js';
import { parseEgress, SLOT_NAME_RE } from '../edge-functions/egress.js';
import { nextCronRun } from '../flows/index.js';
import viewSchemaJson from '@zveltio/sdk/view/schema.json' with { type: 'json' };

/** Request headers that carry the caller's credentials; never handed to a worker unasked. */
export const CREDENTIAL_HEADERS = [
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
] as const;

/** An action's or a job's `input` must compile, or the manifest is refused. */
function inputSchemaIssue(
  ctx: z.RefinementCtx,
  path: (string | number)[],
  what: string,
  input: Record<string, unknown>,
): void {
  try {
    z.fromJSONSchema(input as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `${what}: input is not a usable JSON Schema (${(err as Error).message})`,
    });
  }
}

/** ADR 0039: one route, `/` or literal and `:param` segments — no `*`, no family. */
export const ROUTE_PATH = /^\/$|^(\/([A-Za-z0-9._~-]+|:[A-Za-z_][A-Za-z0-9_]*))+$/;

/**
 * The sub-paths reachable without a session: `publicRoutes` (deprecated by ADR
 * 0039) and the declared `routes` whose access is `public`. What the `/ext/*`
 * gate opens, and what `fromPublicRoutes` may name.
 */
export function publicRoutePaths(
  m: {
    publicRoutes?: readonly string[];
    routes?: readonly { path: string; access: string }[];
  } | null,
): string[] {
  const declared = (m?.routes ?? []).filter((r) => r.access === 'public').map((r) => r.path);
  return [...new Set([...(m?.publicRoutes ?? []), ...declared])];
}

export const ManifestSchema = z
  .object({
    name: z.string().min(1),
    version: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .default('1.0.0'),
    category: z.string().default('custom'),
    /**
     * How far it is, in the publisher's word (ADR 0100); without it, `preview`.
     * `ready`: a person did the whole job it describes in its screens, and an
     * update keeps the data. `proven`: an organization runs that work on it.
     * Shown in the Marketplace; it confers nothing.
     */
    maturity: z.enum(['preview', 'ready', 'proven']).optional(),
    zveltioMinVersion: z.string().optional(),
    zveltioMaxVersion: z.string().nullable().optional(),
    dependencies: z
      .array(
        z.object({
          name: z.string(),
          minVersion: z.string().optional(),
        }),
      )
      .default([]),
    /**
     * Extensions this one integrates with when they are there. Not installed is
     * not a load error — their services read as absent (`null`). Installed, they
     * load first, and their services are callable as a `dependencies` entry's are.
     */
    optionalDependencies: z
      .array(
        z.object({
          name: z.string(),
          minVersion: z.string().optional(),
        }),
      )
      .default([]),
    /** npm packages auto-installed when extension is activated (e.g. node-saml, ldapts) */
    peerDependencies: z.record(z.string(), z.string()).optional(),
    /** PostgreSQL extensions required in the database (e.g. postgis, pg_trgm) */
    requires: z
      .object({
        postgres_extensions: z.array(z.string()).optional(),
      })
      .optional(),
    /**
     * Declared capabilities — the contract in lib/extensions/capabilities.ts.
     *
     * Validated rather than free-form, because a typo used to be indistinguishable
     * from a deliberate declaration: the field accepted any string and only
     * `db:admin` was ever read, so `"db-admin"` or `"secrets "` would silently
     * grant nothing and fail at runtime somewhere unrelated. An unknown value now
     * fails the manifest.
     *
     * These are what the administrator is shown at install time, and what review
     * actually reviews — auditing a permission set scales, auditing code does not.
     */
    permissions: z
      .array(z.string())
      .default([])
      .superRefine((perms, ctx) => {
        for (const p of perms) {
          if (!isKnownCapability(p)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                `Unknown capability "${p}". Known: ${CAPABILITIES.join(', ')}, ` +
                `or net:<host> (e.g. net:api.stripe.com).`,
            });
          }
        }
      }),
    /**
     * Optional pin on the capability contract version. An extension built
     * against a contract this engine no longer speaks refuses to load rather
     * than losing a capability silently.
     */
    capabilityContract: z.number().int().positive().optional(),
    /**
     * Routes that are intentionally reachable WITHOUT a session — declared
     * relative to the extension's mount (`/ext/<name>`). Everything else under
     * `/ext/<name>/*` is fail-closed: the engine's `extensionAuthGate`
     * (middleware/extension-auth-gate.ts) rejects an anonymous request with 401
     * before it ever reaches the handler. So an extension that forgets to guard
     * a route is safe-by-omission (401) instead of exposed-by-omission.
     *
     * Patterns are matched against the sub-path after the mount. `*` matches any
     * run of characters (across `/`), so:
     *   "/webhook/twilio"  → exactly that one route
     *   "/public/*"        → every path under /public/
     *   "/cms/*"           → the public CMS renderer
     * A route that is public-ENTRY but authorizes internally (e.g. a GraphQL
     * endpoint that allows some queries anonymously) is declared here too — the
     * gate only enforces authentication, never authorization.
     *
     * Deprecated by ADR 0039: declare the route in `routes` with `access:
     * "public"`. Still read, and removed in extension-api v2.
     *
     * NOTE: only covers routes under `/ext/<name>`. Extensions that mount on the
     * global app via `ctx.registerPublicRoute` (CDN links, user-deployed
     * webhooks) sit outside this gate by design — see the developer guide.
     */
    publicRoutes: z.array(z.string()).default([]),
    /**
     * ADR 0039: the routes the engine serves under `/ext/<name>`, each answered
     * by the plain function the module exports as `routes[handler]`
     * (`(request, { params, host }) => Response`). `access: "public"` is reached
     * without a session, as a `publicRoutes` entry is (which this replaces);
     * `"caller"` is authenticated as every other extension route. `path` names
     * one route: literal and `:param` segments, no `*`.
     *
     * `forwardCredentials` (public routes only): the caller credential headers
     * a worker-isolated extension receives on this method and path. The host
     * strips `CREDENTIAL_HEADERS` from every request it hands a worker, since an
     * untrusted extension that saw the caller's cookie or key could replay it as
     * them; a route that authenticates on its own (an IdP's bearer token) names
     * the header it needs, and the operator approves it (consent.ts).
     */
    routes: z
      .array(
        z
          .object({
            method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
            path: z.string().regex(ROUTE_PATH),
            access: z.enum(['public', 'caller']),
            handler: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
            forwardCredentials: z.array(z.enum(CREDENTIAL_HEADERS)).optional(),
          })
          .strict(),
      )
      .default([]),
    /**
     * ADR 0039 decision 8: the ways to sign in this extension offers. Each names
     * the declared `public` route that starts it: a `credentials` provider's is a
     * `POST` taking `{ "username", "password" }` as JSON, a `redirect` provider's
     * a `GET` the browser is sent to. `GET /api/sign-in/providers` lists them
     * where the extension is on, so any front end draws its sign-in page from
     * the list. The route signs the person in with `host.identity.signIn`.
     */
    signInProviders: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
            label: z.string().min(1).max(100),
            kind: z.enum(['credentials', 'redirect']),
            route: z.string().regex(ROUTE_PATH),
          })
          .strict(),
      )
      .default([]),
    /**
     * Routes an API key may call, besides a session: `"<METHOD> <pattern>"`,
     * patterns as in `publicRoutes` (`"POST /invoices"`, `"GET /invoices/*"`).
     * The key must hold `{ collection: '$ext:<name>', actions: [...] }` with the
     * method's action — GET read, POST create, PUT/PATCH update, DELETE delete.
     * Undeclared routes answer a key 403 EXT_SESSION_REQUIRED. A handler on a
     * declared route reads the caller from `c.get('user')`: `auth.api.getSession`
     * is null for a key.
     */
    apiKeyRoutes: z.array(z.string().regex(/^(GET|POST|PUT|PATCH|DELETE) \S+$/)).default([]),
    /**
     * Refused (extension-api v2 entry 7): keyed by a path, an approved header
     * reached every method on it. It is `routes[].forwardCredentials` now.
     */
    forwardCredentials: z
      .never({
        error: 'forwardCredentials moved onto the declared route: routes[].forwardCredentials',
      })
      .optional(),
    /**
     * Routes this extension mounts on the GLOBAL app via
     * `ctx.registerPublicRoute`, outside `/ext/<name>` and therefore outside
     * the auth gate.
     *
     * Declarative only — the engine does not gate on it, because these routes
     * exist precisely to be reached by callers with no session: an IdP posting
     * SCIM with a bearer token, a search engine fetching /sitemap.xml, a share
     * link. Each authenticates in its own way, which is the extension's job.
     *
     * It is here so the surface is VISIBLE. An audit asked why `/scim/v2/*`
     * was undeclared and read its absence as an oversight; it was documented
     * design, but the manifest still gave an operator no way to see that
     * installing an extension opens a path at the root of their instance. Four
     * extensions do this today. A reviewer reading a manifest should not have
     * to grep the source to find out.
     */
    globalRoutes: z.array(z.string()).default([]),
    /**
     * The paths are chosen by the operator after install, so no list can exist.
     *
     * `developer/edge-functions` is the case: an operator writes a function and
     * gives it a path, and the extension calls `registerPublicRoute` with a
     * value read from a table. It cannot enumerate what it has not been told
     * yet, and the honest statement is not an empty array — that would read as
     * "this extension opens nothing" — but "this extension opens routes whose
     * paths live in data".
     *
     * A boolean rather than a sentinel string in `globalRoutes`, because the
     * sentinel was tried and it broke the extension: the manifest stopped
     * matching this schema, the engine refused to load it with a 422, and the
     * CI gate that should have caught it never ran the extension's manifest
     * through here at all.
     */
    globalRoutesDynamic: z.boolean().default(false),
    /**
     * Message-key namespaces this extension owns, e.g. `["invoicing",
     * "finance.invoice"]`.
     *
     * DECLARED, never derived from the directory path. Deriving it was tried
     * on 2026-08-10 and reverted before commit: the rule "every key starts
     * with the extension path" would have flagged 106 correct keys at
     * `finance/invoicing`, which owns `invoicing.*` — the two do not
     * correspond.
     *
     * A LIST, and of variable depth, because a single exclusive top-level
     * prefix does not describe reality either: `finance.*` is written by six
     * extensions (accounting, banking, expenses, invoicing, quotes,
     * subscriptions) and `content.*` by six more. Measured over the 56
     * shipping catalogues, 43 extensions need one namespace and 13 need two;
     * at the depth each actually claims, no two extensions overlap.
     *
     * Why it must be declared at all: catalogues now travel to the host
     * (`GET /api/extensions?messages=<locale>`), and a host merges them with
     * last-one-wins. Disjointness is what makes that merge safe, and it holds
     * today by discipline alone — 0 collisions across 2309 keys. This field is
     * what lets a gate keep it true, and lets a third-party host attribute a
     * key to the extension responsible for it.
     *
     * `common.*` is NOT declarable here: it is the host's shared vocabulary
     * (interface verbs), which every extension may reference and none owns.
     */
    i18nPrefixes: z.array(z.string().regex(/^[a-z][a-zA-Z0-9-]*(\.[a-zA-Z0-9_-]+)*$/)).default([]),
    /**
     * Refused (extension-api v2 entry 3), never stripped: dropping
     * `sensitiveResources` in silence would open what its author kept closed.
     */
    resources: z
      .never({
        error:
          'resources was removed: declare the collections in "collections" and gate each action on one of them',
      })
      .optional(),
    sensitiveResources: z
      .never({
        error:
          'sensitiveResources was removed: put "defaultGrants": false in the collection\'s file, schema/collections/<name>.json',
      })
      .optional(),
    /**
     * Synchronous business logic the engine serves at `POST /ext/<name>/actions/<action>`
     * (RFC v3 "Actions"): the caller must hold `permission` on one of the
     * extension's own `collections`, the body must match `input` (JSON Schema), and
     * the implementation reaches only the collections in `reads` and `writes`,
     * inside the request transaction.
     * `"*"` in either list reaches any collection, only as the caller (ADR 0047):
     * the data API with the caller's grants, row and column rules, never as the
     * system; consented as `collections:any:read` / `collections:any:write`.
     * First-party only: `enforcePublisherTier` refuses it from any other
     * extension at load (ADR 0053 d5).
     */
    actions: z
      .array(
        z.object({
          name: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
          permission: z.object({
            resource: z.string().min(1),
            action: z.string().min(1).default('execute'),
          }),
          input: z.record(z.string(), z.unknown()),
          reads: z.array(z.string()).default([]),
          writes: z.array(z.string()).default([]),
          /** The `jobs` this action may enqueue (`ActionHost.enqueue`). */
          enqueues: z.array(z.string()).default([]),
          /**
           * The actions of other extensions this one may run (`ActionHost.actions.run`),
           * as `<extension>.<action>`; each extension must be in `dependencies` or
           * `optionalDependencies` (ADR 0014) — an absent optional one answers 404.
           */
          calls: z.array(z.string()).default([]),
        }),
      )
      .default([]),
    /**
     * Asynchronous work (RFC v3 "Jobs"): an action enqueues one in its request
     * transaction, and the engine runs it after that commits, out of any request,
     * in the enqueuing tenant. `input` is a JSON Schema checked at enqueue; the
     * implementation reaches only the collections in `reads` and `writes`, never
     * `"*"`: a job acts as the extension, with no caller to bound it (ADR 0047).
     * `retry.limit` failed runs are retried, with exponential `backoff` by default.
     */
    jobs: z
      .array(
        z.object({
          name: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
          input: z.record(z.string(), z.unknown()),
          reads: z.array(z.string()).default([]),
          writes: z.array(z.string()).default([]),
          /**
           * `publicRoutes` entries (each one route, no `*`) whose handler may enqueue this job with
           * `ctx.internals.enqueue` (ADR 0018): a signed inbound webhook stores
           * the event and leaves the writes to the job.
           */
          fromPublicRoutes: z.array(z.string()).default([]),
          /**
           * The jobs of this extension the job may queue with `host.enqueue`
           * (ADR 0107), each run as whoever enqueued this one. No job may reach
           * itself through them, so what one enqueue starts always ends.
           */
          enqueues: z.array(z.string()).default([]),
          retry: z
            .object({
              limit: z.number().int().min(0).max(10).default(2),
              backoff: z.boolean().default(true),
            })
            .default({ limit: 2, backoff: true }),
          /**
           * Authorities the job may fetch (ADR 0022 decision 5), each exact as
           * an edge function's (`api.x.com`, `api.x.com:8443`; no wildcard; IDN
           * in `xn--`). A job that declares any runs in the job runner, and
           * each one reaches the network only once an administrator approves
           * it as the capability `egress:<authority>`.
           */
          egress: z.array(z.string()).default([]),
          /**
           * Slots for hosts the operator chooses (ADR 0026 decision 2): an AI
           * provider's base URL, a tenant's REST API. The manifest names the
           * slot; an operator binds its authorities as `egress:<slot>=…`, and
           * until then the slot reaches nothing. A job that declares any runs
           * in the job runner. Read the binding with `host.egress.slot(name)`.
           *
           * `{ name, kind: "tcp" }` declares a TCP slot (ADR 0026 amendment):
           * each bound authority carries a port, and the job opens a relayed
           * stream with `host.egress.connect(name, …)`; it never holds a socket.
           * A bare name is `kind: "http"`.
           */
          egressSlots: z
            .array(
              z.union([
                z.string().regex(SLOT_NAME_RE, 'a slot name is [a-z][a-z0-9_]*'),
                z
                  .object({
                    name: z.string().regex(SLOT_NAME_RE, 'a slot name is [a-z][a-z0-9_]*'),
                    kind: z.enum(['http', 'tcp']).default('http'),
                  })
                  .strict(),
              ]),
            )
            .default([]),
          /**
           * Ceilings of a run in the job runner (ADR 0022 decision 5); an inline
           * run ignores them. Without egress the run holds one transaction, so
           * its time limit is the database's idle-in-transaction limit, 60 s;
           * with egress each host call has its own, and the limit is 900 s.
           */
          memoryMb: z.number().int().min(32).max(512).default(128),
          timeoutSeconds: z.number().int().min(1).max(900).default(60),
          /**
           * A clock that enqueues the job (ADR 0048 decision 1): a five-field
           * cron expression (minute hour day-of-month month day-of-week), in
           * UTC. At each occurrence the engine enqueues the job once in every
           * active tenant where the extension is active, with input `{}`, no
           * caller and no author (ADR 0040). After downtime it runs once to
           * catch up, not once per missed occurrence.
           */
          schedule: z.string().optional(),
          /**
           * The job sends mail (`host.mail.send`, ADR 0092), which needs the
           * `mail:send` capability. A sent message cannot be rolled back, so
           * each host call has its own transaction, as with egress.
           */
          mail: z.boolean().default(false),
          /**
           * One of this extension's own collections, in the job's `reads`,
           * beside `schedule` (ADR 0093): each occurrence enqueues the job once
           * per person who created a row of it in the tenant and may still act
           * there, with that person as its author. Such a run reaches only that
           * person's rows of the collection.
           */
          scheduleFor: z.string().optional(),
        }),
      )
      .default([]),
    /**
     * The collections this extension declares (ADR 0012): each has
     * `schema/collections/<name>.json` in the package, in the schema-as-code
     * collection format. The engine creates them, and records itself as their
     * owner, when a god enables the extension; never at install.
     */
    collections: z
      .array(
        z
          .string()
          .max(63)
          .regex(/^[a-z][a-z0-9_]*$/),
      )
      .default([]),
    contributes: z
      .object({
        engine: z.boolean().default(true),
        studio: z.boolean().default(false),
        client: z.boolean().default(false),
        fieldTypes: z.array(z.string()).default([]),
        stepTypes: z.array(z.string()).default([]),
        collections: z.array(z.string()).default([]),
        /** Named Studio composition slots this extension registers via contribute.ts. */
        slots: z.array(z.string()).default([]),
      })
      .optional(),
    /**
     * Resource quotas. Extensions exceeding any limit fail install with
     * EXT_QUOTA_EXCEEDED. Defaults are generous enough for current extensions;
     * publishers wanting a smaller footprint can tighten them per-extension.
     */
    quotas: z
      .object({
        bundleSizeKbMax: z.number().int().positive().default(50_000),
        nodeModulesSizeMbMax: z.number().int().positive().default(200),
        migrationsMax: z.number().int().positive().default(100),
      })
      .optional(),
    /**
     * Extension runtime. `"js"` is the only one: an ESM module, run inline or
     * in the extension runner. `"wasm"` is refused — the in-process WASM host
     * it selected was removed (rfc-extension-runner.md, Alternatives
     * considered), and while it existed a `runtime: "wasm"` manifest with
     * `engine.isolation: "worker"` passed the publisher-tier gate and then
     * ran in the engine process.
     */
    runtime: z.literal('js').default('js').optional(),
    /**
     * v2 engine block. When present with `bundled: true`, the loader
     * imports `engine.entry` (a pre-built `.js` artifact) directly
     * without checking for the CORE_NPM_PACKAGES on disk — the bundle
     * has them inlined.
     */
    engine: z
      .object({
        entry: z.string(),
        format: z.literal('esm').default('esm'),
        target: z.enum(['bun', 'node', '*']).default('bun'),
        bundled: z.boolean(),
        bundlePeers: z.boolean().default(false),
      })
      // `engine.isolation` was removed (v2 entry 14): the engine decides where an
      // extension runs. Packs published before that still carry it; it is kept
      // untouched and read by nothing.
      .passthrough()
      .optional(),
    integrity: z
      .object({
        // Absent from a Studio-only extension, which has no bundle.
        engineSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        // ADR 0012: the declared schema files, checked at load (`readDeclaredCollections`).
        schemaSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        // ADR 0022: `engine/jobs.js`, the job bundle the job runner runs, checked at load.
        jobsSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        // archiveSha256 is computed by the registry on upload. The pack
        // command writes an empty string as a placeholder (registry fills
        // it in later); accept either missing/empty OR a valid hash.
        archiveSha256: z.union([z.literal(''), z.string().regex(/^[a-f0-9]{64}$/)]).optional(),
      })
      .optional(),
  })
  .passthrough()
  .superRefine((m, ctx) => {
    if (new Set(m.collections).size !== m.collections.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['collections'],
        message: 'a collection is declared twice',
      });
    }
    const names = new Set<string>();
    m.actions.forEach((a, i) => {
      if (names.has(a.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['actions', i, 'name'],
          message: `action "${a.name}" is declared twice`,
        });
      }
      names.add(a.name);
      // v2 entry 4: reading or writing a collection is not owning it, and the
      // default `execute` goes to the owner's alone (`materializeDefaultGrants`).
      if (!m.collections.includes(a.permission.resource)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['actions', i, 'permission', 'resource'],
          message: `action "${a.name}" is gated on "${a.permission.resource}", which is not one of the extension's collections`,
        });
      }
      inputSchemaIssue(ctx, ['actions', i, 'input'], `action "${a.name}"`, a.input);
      for (const job of a.enqueues) {
        if (!m.jobs.some((j) => j.name === job)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['actions', i, 'enqueues'],
            message: `action "${a.name}" enqueues "${job}", which is not in jobs`,
          });
        }
      }
      for (const call of a.calls) {
        const dot = call.lastIndexOf('.');
        const ext = call.slice(0, dot);
        if (dot < 1 || !/^[a-z][a-zA-Z0-9]*$/.test(call.slice(dot + 1))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['actions', i, 'calls'],
            message: `action "${a.name}" calls "${call}", which is not "<extension>.<action>"`,
          });
        } else if (![...m.dependencies, ...m.optionalDependencies].some((d) => d.name === ext)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['actions', i, 'calls'],
            message: `action "${a.name}" calls "${call}", but "${ext}" is not in dependencies or optionalDependencies`,
          });
        }
      }
    });
    const publicPaths = publicRoutePaths(m);
    const seenRoutes = new Set<string>();
    m.routes.forEach((r, i) => {
      const issue = seenRoutes.has(`${r.method} ${r.path}`)
        ? `route ${r.method} ${r.path} is declared twice`
        : r.path === '/actions' || r.path.startsWith('/actions/')
          ? `route ${r.path}: /actions is the engine's (POST /actions/<action>)`
          : null;
      if (issue) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['routes', i], message: issue });
      if (r.forwardCredentials && r.access !== 'public') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['routes', i, 'forwardCredentials'],
          message: `route ${r.method} ${r.path}: forwardCredentials is for a public route; a caller route's credentials stay with the engine`,
        });
      }
      seenRoutes.add(`${r.method} ${r.path}`);
    });
    const providerIds = new Set<string>();
    m.signInProviders.forEach((p, i) => {
      const method = p.kind === 'credentials' ? 'POST' : 'GET';
      const issue = providerIds.has(p.id)
        ? `sign-in provider "${p.id}" is declared twice`
        : m.routes.some(
              (r) => r.method === method && r.path === p.route && r.access === 'public',
            ) && !p.route.includes(':')
          ? null
          : `sign-in provider "${p.id}" (${p.kind}) starts at ${method} ${p.route}, which is not a declared public route without parameters`;
      if (issue) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signInProviders', i], message: issue });
      }
      providerIds.add(p.id);
    });
    const jobNames = new Set<string>();
    const slotKinds = new Map<string, string>();
    m.jobs.forEach((j, i) => {
      if (jobNames.has(j.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobs', i, 'name'],
          message: `job "${j.name}" is declared twice`,
        });
      }
      jobNames.add(j.name);
      for (const kind of ['reads', 'writes'] as const) {
        if (j[kind].includes('*')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, kind],
            message: `job "${j.name}" lists "*" in ${kind}: only an action reaches any collection, as its caller (ADR 0047); a job lists each one`,
          });
        }
      }
      inputSchemaIssue(ctx, ['jobs', i, 'input'], `job "${j.name}"`, j.input);
      try {
        parseEgress(j.egress);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobs', i, 'egress'],
          message: `job "${j.name}": ${(err as Error).message}`,
        });
      }
      const slotNames = j.egressSlots.map((s) => (typeof s === 'string' ? s : s.name));
      if (new Set(slotNames).size !== slotNames.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobs', i, 'egressSlots'],
          message: `job "${j.name}": an egress slot is declared twice`,
        });
      }
      // One binding per slot name serves every job: its kind is one too.
      for (const s of j.egressSlots) {
        const [name, kind] = typeof s === 'string' ? [s, 'http'] : [s.name, s.kind];
        const seen = slotKinds.get(name);
        if (seen !== undefined && seen !== kind) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, 'egressSlots'],
            message: `job "${j.name}": slot "${name}" is declared both "${seen}" and "${kind}"`,
          });
        }
        slotKinds.set(name, kind);
      }
      if (j.schedule !== undefined) {
        // The clock enqueues it with input `{}`, as the extension, in every tenant.
        let acceptsEmpty = true;
        try {
          const schema = z.fromJSONSchema(j.input as Parameters<typeof z.fromJSONSchema>[0]);
          acceptsEmpty = schema.safeParse({}).success;
        } catch {
          // Reported by inputSchemaIssue above.
        }
        // Null too for one that never fires (`0 0 30 2 *`).
        const issue = !nextCronRun(j.schedule)
          ? `schedule "${j.schedule}" is not a five-field cron expression that fires (minute hour day-of-month month day-of-week; *, n, a-b, a,b and /step; in UTC)`
          : !m.permissions.includes('data:system')
            ? 'a scheduled job runs with no caller, which needs the data:system capability'
            : !acceptsEmpty
              ? 'a scheduled job is enqueued with input {}, which its input schema must accept'
              : null;
        if (issue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, 'schedule'],
            message: `job "${j.name}": ${issue}`,
          });
        }
      }
      if (j.scheduleFor !== undefined) {
        const why = !j.schedule
          ? 'needs a schedule'
          : !m.collections.includes(j.scheduleFor)
            ? `names "${j.scheduleFor}", which is not one of the extension's collections`
            : !j.reads.includes(j.scheduleFor)
              ? `names "${j.scheduleFor}", which the job does not list in reads`
              : null;
        if (why) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, 'scheduleFor'],
            message: `job "${j.name}": scheduleFor ${why}`,
          });
        }
      }
      for (const job of j.enqueues) {
        if (!m.jobs.some((x) => x.name === job)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, 'enqueues'],
            message: `job "${j.name}" enqueues "${job}", which is not in jobs`,
          });
        }
      }
      if (enqueuesItself(m.jobs, j.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobs', i, 'enqueues'],
          message: `job "${j.name}" enqueues itself, directly or through another job`,
        });
      }
      if (j.mail && !m.permissions.includes('mail:send')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobs', i, 'mail'],
          message: `job "${j.name}": a job that sends mail needs the mail:send capability`,
        });
      }
      if (j.egress.length === 0 && j.egressSlots.length === 0 && !j.mail && j.timeoutSeconds > 60) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['jobs', i, 'timeoutSeconds'],
          message: `job "${j.name}": timeoutSeconds above 60 needs egress or mail (the run holds one transaction)`,
        });
      }
      for (const route of j.fromPublicRoutes) {
        // One route, not a family: a `*` would let every public handler under it queue the job.
        if (route.includes('*')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, 'fromPublicRoutes'],
            message: `job "${j.name}" names "${route}" in fromPublicRoutes; name one route, without "*"`,
          });
        } else if (!publicPaths.includes(route)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['jobs', i, 'fromPublicRoutes'],
            message: `job "${j.name}" names "${route}" in fromPublicRoutes, which is not a publicRoutes entry`,
          });
        }
      }
    });
    // `studio` is passthrough; only `surface`, new in v1, is checked here, and
    // only when a page sets it, so no manifest that loaded before stops loading.
    // A Console page lives under /admin, an App page under /app/<this extension>
    // (ADR 0006): an App page elsewhere would mount in another extension's space.
    const pages = (m as { studio?: { pages?: unknown } }).studio?.pages;
    if (!Array.isArray(pages)) return;
    pages.forEach(
      (p: { path?: unknown; surface?: unknown; home?: unknown; schema?: unknown }, i) => {
        // Drawn on the App's home, where no address gives a `:name` its value.
        const plain = typeof p?.path === 'string' && !p.path.includes(':');
        if (p?.home !== undefined && p.home !== false && !(p.home === true && p.schema && plain)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['studio', 'pages', i, 'home'],
            message: '`home` is true on a page with a `schema` and no `:name` in its path',
          });
        }
        if (p?.surface === undefined) return;
        const path = typeof p.path === 'string' ? p.path : '';
        const ok =
          p.surface === 'console'
            ? path.startsWith('/admin/')
            : p.surface === 'app'
              ? path === `/app/${m.name}` || path.startsWith(`/app/${m.name}/`)
              : false;
        if (ok) return;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['studio', 'pages', i, 'surface'],
          message:
            p.surface === 'console' || p.surface === 'app'
              ? `page "${path}" is marked ${p.surface}, so its path must start with ${p.surface === 'console' ? '/admin/' : `/app/${m.name}`}`
              : `surface must be "console" or "app"`,
        });
      },
    );
  });

export interface ManifestMeta {
  displayName?: string;
  description?: string;
  category?: string;
  contributes?: { engine?: boolean; studio?: boolean; client?: boolean };
  /** Message-key namespaces this extension owns — see `ManifestSchema.i18nPrefixes`.
   *  Carried to the host so it can attribute a key to its owner. */
  i18nPrefixes?: string[];
  /** The collections it declares (ADR 0012): a declarative page may name their data API. */
  collections?: string[];
  /** Present only when the caller asked for a locale (`?messages=<locale>`):
   *  this extension's own catalogue, flat `key → text`. The host merges the
   *  per-extension catalogues itself; the engine never unions them. */
  messages?: Record<string, string>;
  studio?: {
    navGroup?: string;
    pages?: Array<{
      path: string;
      label: string;
      icon?: string;
      /** Declarative page: a relative path under studio/ to a JSON schema
       * (in the manifest), replaced at load time by the parsed schema object
       * + `render: 'schema'` so the Studio renders it without per-host build. */
      schema?: unknown;
      render?: 'schema';
      /** Where the page mounts (ADR 0006): `console` (the default) under
       * /admin, `app` under /app/<extension>. Hosts show only their own. */
      surface?: 'console' | 'app';
      /** The App also draws this view on its home, for whoever can read what it shows. */
      home?: boolean;
    }>;
  };
}

/**
 * Full parsed manifest type.
 *
 * Derived from the runtime Zod validator (`ManifestSchema`) rather than
 * `json-schema-to-ts` over `docs/manifest-v2.schema.json` (which H-04 proposed):
 * `z.infer` guarantees the type is exactly what `ManifestSchema.parse()` accepts
 * and returns at runtime — a stronger single-source guarantee than a mirror
 * JSON schema that nothing enforces. The `.passthrough()` fields the loader
 * reads but the strict object doesn't enumerate (`displayName`, `description`,
 * `studio`) are added explicitly so callers get real types, not `unknown`.
 */
export type ExtensionManifest = z.infer<typeof ManifestSchema> & {
  displayName?: string;
  description?: string;
  studio?: ManifestMeta['studio'];
};

/** `zveltio.view/2` (ADR 0042), compiled on first use from the JSON Schema the SDK publishes. */
let viewV2: z.ZodType | undefined;

type Issue = { code: string; path: PropertyKey[]; message: string; errors?: Issue[][] };

/** A failed union reports its closest branch (the fewest issues), at full depth. */
function flatIssues(issues: Issue[], base: PropertyKey[] = []): Issue[] {
  return issues.flatMap((i) =>
    i.code === 'invalid_union' && i.errors?.length
      ? flatIssues(
          i.errors.reduce((a, b) => (b.length < a.length ? b : a)),
          [...base, ...i.path],
        )
      : [{ ...i, path: [...base, ...i.path] }],
  );
}

/**
 * Why a page's schema is refused, or `null`: it must be a `zveltio.view/2` document.
 * The CLI runs the same schema at `extension validate` and `pack`; names
 * (collections, actions, panes, message keys) are checked there and by the
 * gates at run time, not here: the engine does not load the SDK's code.
 *
 * `jsonSchema` is for tests. A schema that does not compile refuses the page
 * with that reason; it never fails the extension's load.
 */
export function viewRefusal(schema: unknown, jsonSchema: unknown = viewSchemaJson): string | null {
  if ((schema as { spec?: unknown }).spec !== 'zveltio.view/2')
    return '/spec: is not "zveltio.view/2", the only format a page is drawn from';
  let validator: z.ZodType;
  try {
    const compile = () => z.fromJSONSchema(jsonSchema as Parameters<typeof z.fromJSONSchema>[0]);
    if (jsonSchema === viewSchemaJson) {
      viewV2 ??= compile();
      validator = viewV2;
    } else {
      validator = compile();
    }
  } catch (e) {
    return `the view/2 schema did not compile (${(e as Error).message})`;
  }
  const r = validator.safeParse(schema);
  if (r.success) return null;
  return flatIssues(r.error.issues as unknown as Issue[])
    .slice(0, 3)
    .map((i) => `/${i.path.map(String).join('/')}: ${i.message}`)
    .join('; ');
}

/**
 * For each manifest studio page that names a JSON schema file, read + parse it
 * and inline the parsed object (so /api/extensions delivers it with no extra
 * round-trip and no per-host build). Read once at load; failures degrade
 * gracefully: a file that does not load, or is no valid `view/2`,
 * leaves the page without a schema, so nothing invalid is served.
 */
export async function embedPageSchemas(
  extDir: string,
  studio: ManifestMeta['studio'],
): Promise<ManifestMeta['studio']> {
  if (!studio?.pages?.length) return studio;
  const pages = await Promise.all(
    studio.pages.map(async (p) => {
      let schema = p.schema;
      if (typeof schema === 'string') {
        let file: string;
        try {
          file = manifestFile(extDir, 'studio', schema);
        } catch (e) {
          console.warn(`⚠️  Extension page "${p.path}" not served: ${(e as Error).message}`);
          return { ...p, schema: undefined };
        }
        try {
          schema = JSON.parse(await Bun.file(file).text()) as unknown;
        } catch (e) {
          console.warn(`⚠️  Extension schema "${p.schema}" failed to load: ${(e as Error).message}`);
          return p;
        }
      }
      if (schema === undefined || schema === null || typeof schema !== 'object') return p;
      const refused = viewRefusal(schema);
      if (refused !== null) {
        console.warn(`⚠️  Extension page "${p.path}" is not a valid view/2, not served: ${refused}`);
        return { ...p, schema: undefined };
      }
      return { ...p, schema, render: 'schema' as const };
    }),
  );
  return { ...studio, pages };
}

/**
 * A locale name that is safe to put in a filesystem path.
 *
 * The locale reaches this module from a query string
 * (`GET /api/extensions?messages=<locale>`), and it is concatenated into a
 * path under the extension directory. Anything but this shape — `..`, a
 * slash, a NUL — is refused before it can be joined, so the parameter cannot
 * address a file outside `<extDir>/studio/messages/`.
 */
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;

export function isSupportedLocaleName(locale: string): boolean {
  return LOCALE_RE.test(locale);
}

/**
 * Read one extension's own message catalogue for one locale.
 *
 * Deliberately per-extension and unmerged. The engine ships an extension's
 * catalogue the way it ships its page schema — as an opaque artefact belonging
 * to that extension — and never unions the catalogues into a single answer.
 * Merging would make the engine the owner of a global namespace, which is the
 * thing deleted on 2026-08-10 when `routes/translations.ts` (366 lines, 15
 * routes) came out: the engine knows HOW it accepts an extension, never WHAT a
 * particular extension says. The host merges, because the host owns
 * `common.*` and decides precedence.
 *
 * Only the keys under a prefix it declared (`i18nPrefixes`), and none of the
 * host's shared words: a front end puts all catalogues in one table, before its
 * own words, so a key of another owner changed that text on every extension's
 * screen. The gate that refuses such a key reads only first-party extensions.
 *
 * Returns undefined when the extension ships no catalogue for that locale —
 * which is normal (an extension may translate only some of the nine) and must
 * not be reported as an error.
 */
export async function loadExtensionMessages(
  extDir: string,
  locale: string,
  prefixes: readonly string[] = [],
): Promise<Record<string, string> | undefined> {
  if (!isSupportedLocaleName(locale)) return undefined;
  const path = join(extDir, 'studio', 'messages', `${locale}.json`);
  try {
    const parsed = JSON.parse(await Bun.file(path).text()) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      // `$schema` is an editor affordance in the source file, not a message.
      if (k === '$schema') continue;
      if (/^(common|ext)\./.test(k)) continue;
      // An extension packed before prefixes were asked for declares none.
      if (prefixes.length > 0 && !prefixes.some((p) => k === p || k.startsWith(`${p}.`))) continue;
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    // Missing file is the common case; a malformed one is the extension's bug
    // and must not take the whole /api/extensions response down with it.
    return undefined;
  }
}

/** Whether the job `name` can queue itself through the jobs' `enqueues` (ADR 0107), as `validate` reads it. */
function enqueuesItself(
  jobs: readonly { name: string; enqueues: string[] }[],
  name: string,
): boolean {
  const next = (of: string) => jobs.find((j) => j.name === of)?.enqueues ?? [];
  const seen = new Set<string>();
  const todo = [...next(name)];
  for (let job = todo.pop(); job !== undefined; job = todo.pop()) {
    if (job === name) return true;
    if (!seen.has(job)) {
      seen.add(job);
      todo.push(...next(job));
    }
  }
  return false;
}
