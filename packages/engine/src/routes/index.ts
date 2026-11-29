import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { collectionsRoutes } from './collections.js';
import { dataRoutes } from './data.js';
import { authRoutes, invitationRoutes } from './auth.js';
import { registerStepUpRoutes } from './step-up.js';
import { registerCliSignInRoutes } from './cli-sign-in.js';
import { revokeAllUserSessions } from '../lib/auth.js';
import { usersRoutes } from './users.js';
import { permissionsRoutes } from './permissions.js';
import { rlsRoutes } from './rls.js';
import { rpcRoutes } from './rpc.js';
import { storageRoutes } from './storage.js';
import { filesRoutes } from './files.js';
import { webhooksRoutes } from './webhooks.js';
import { ssoProvidersRoutes } from './sso-providers.js';
import { noteAuthRequestIp } from '../lib/auth-sso.js';
import { clientIpForAudit } from '../lib/security/index.js';
import { isRegistrationEnabled, settingsRoutes } from './settings.js';
import { adminRoutes, apiKeysRoutes, memberApiKeysRoutes } from './admin.js';
import { actionsRoutes } from './actions.js';
import { wsRoutes } from './ws.js';
import { relationsRoutes } from './relations.js';
import { revisionsRoutes } from './revisions.js';
import { realtimeRoutes } from './realtime.js';
import { notificationsRoutes } from './notifications.js';
import { healthRoutes } from './health.js';
import { flowsRoutes } from './flows.js';
import { tenantsRoutes } from './tenants.js';
import { goneRoutes, removedRoutes } from './gone.js';
// graphql → removed from the 1.0 catalogue (ADR 0058 d8)
// drafts → extensions/content/drafts
// documents → extensions/content/documents
// media → extensions/content/media (410 shim below; do not remount a dual door)
// approvals → extensions/workflow/approvals (410 shim below)
import { syncRoutes } from './sync.js';
import { electricRoutes } from './electric.js';
import { openApiRoutes } from './openapi.js';
import { edgeFunctionAdminRoutes, edgeFunctionInvokeRoutes } from './edge-functions.js';
import { validationRoutes } from './validation.js';
// Promoted-to-core (was extensions/) — these power admin UI pages that should
// work out of the box on a fresh install instead of requiring marketplace install.
import { backupRoutes } from './backup.js';
import { savedQueriesRoutes } from './saved-queries.js';
import { erdLayoutRoutes } from './erd-layout.js';
import { initDDLQueue } from '../lib/data/index.js';
import {
  authRateLimit,
  publicFormRateLimit,
  scimRateLimit,
  shareLinkRateLimit,
  apiRateLimit,
  writeRateLimit,
  destructiveRateLimit,
  filesRateLimit,
  initRateLimitDb,
} from '../middleware/rate-limit.js';
import { slowQueryMiddleware } from '../middleware/slow-query.js';
import { godAuditMiddleware } from '../middleware/god-audit.js';
import { requestLogMiddleware } from '../middleware/request-log.js';
import { problem } from '../lib/problem.js';
import { tracingMiddleware } from '../middleware/tracing.js';
import { demoModeMiddleware } from '../middleware/demo-mode.js';
import { listSignInProviders, startScheduleTicks } from '../lib/extensions/index.js';
import { configStepUp } from '../middleware/config-step-up.js';

// ── Core routes (always registered) ─────────────────────────────────────────
// /api/flows         — automation flows (routes/flows.ts)
// /api/tenants       — multi-tenancy (routes/tenants.ts)
//
// ── Extension routes (registered by extension on load) ───────────────────────
// /api/mail             → extensions/communications/mail
// /api/cloud + /share   → extensions/storage/cloud
// /api/pages            → extensions/content/pages
// /api/document-templates → extensions/content/document-templates
// /api/documents        → extensions/content/documents
// /api/approvals        → extensions/workflow/approvals
// /api/drafts           → extensions/content/drafts
// /api/media            → extensions/content/media
// /api/graphql          → removed (ADR 0058 d8)
// /api/quality          → extensions/analytics/quality
// /api/saved-queries    → extensions/developer/saved-queries
// /api/export           → extensions/data/export
// /api/import           → extensions/data/import
//
// `/api/translations` is NOT in this list, and its absence is the point. The
// engine served fifteen translation routes here while `i18n/translations`
// served the same fifteen under `/ext/i18n/translations` — two live
// implementations over one set of tables, and the Studio called neither, since
// its own text is compiled in by paraglide.
//
// The comparison that settled it: not one route existed only in the engine.
// Deleting them loses nothing. And every other name in this list already
// answers 404 at `/api/<feature>` — `/api/quality` does, with its extension
// enabled — because extensions live under `/ext/<name>/`.
// Translations were the single exception, and only because this file kept
// serving them.
// ────────────────────────────────────────────────────────────────────────────

interface RoutesContext {
  db: Database;
  /**
   * The raw pool, for the few routes that must NOT run inside the request's
   * tenant transaction. Three kinds, and each has a reason rather than a
   * preference:
   *
   *  - it runs DDL or reads global metadata the request role may not touch;
   *  - it continues after the response (`backup`, flow execution), by which
   *    time the request transaction is committed and gone.
   *
   * Everything else takes `db` and shares the request's transaction, which is
   * what keeps one request to one pooled connection.
   */
  poolDb: Database;
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  auth: any;
}

// Guard: one-time services — safe to call registerCoreRoutes() multiple times (hot-reload)
let _coreServicesInitialized = false;

export async function registerCoreRoutes(app: Hono, ctx: RoutesContext): Promise<void> {
  const { db, auth, poolDb } = ctx;

  if (!_coreServicesInitialized) {
    _coreServicesInitialized = true;
    // Wire DB into rate limiter so configs from zv_rate_limit_configs override defaults
    initRateLimitDb(db);
    // Extension jobs' schedules tick on the job queue (ADR 0048 d1).
    startScheduleTicks();
    // Initialize DDL job queue (starts background polling — must run exactly once)
    await initDDLQueue(db);
  }

  // ── Distributed tracing — W3C traceparent on /api/* AND /ext/* so an
  // extension endpoint (SAML callback, mail download, …) appears under
  // the same trace as the rest of the request. Without /ext/* coverage
  // the spans for extension routes show up as orphans in Tempo / Jaeger.
  app.use('/api/*', tracingMiddleware());
  app.use('/ext/*', tracingMiddleware());

  // ── Demo-mode guard — no-op unless DEMO_MODE=true. Must run BEFORE
  // route handlers so we never reach a destructive endpoint even with a
  // god session. Mounted on /ext/* too, so an extension exposing a
  // destructive endpoint can't escape the demo-mode lockdown.
  app.use('/api/*', demoModeMiddleware());
  app.use('/ext/*', demoModeMiddleware());

  // ── Rate limiting ─────────────────────────────────────────────────────────
  //
  // Default-ON for every auth endpoint, with a short exemption list, rather than
  // naming the sensitive ones. Enumerating them left real holes: the limit was
  // mounted on `/api/auth/forgot-password` while better-auth's endpoint is
  // `/forget-password`, so password-reset email bombing was never limited at
  // all — and nothing covered `/reset-password`, `/magic-link/verify` or
  // `/two-factor/verify-totp`, where the secret is a six-digit code. With a
  // deny-by-default list, a new endpoint arrives limited instead of arriving
  // open.
  //
  // The exemptions are the reads the UI polls; rate-limiting those would break
  // the app rather than protect it.
  const AUTH_RATE_LIMIT_EXEMPT = new Set([
    '/api/auth/get-session',
    '/api/auth/list-sessions',
    '/api/auth/sign-out',
    '/api/auth/token',
    '/api/auth/jwks',
    '/api/auth/ok',
    '/api/auth/error',
    // The CLI polls every few seconds from the address the person approves from,
    // which drew the whole auth budget away from the approval. Its secret is a
    // 256-bit device code: the general API limit is enough.
    '/api/auth/cli/poll',
  ]);
  app.use('/api/auth/*', async (c, next) => {
    if (AUTH_RATE_LIMIT_EXEMPT.has(c.req.path)) return next();
    return authRateLimit(c, next);
  });
  // Self-registration gate — public sign-up is allowed only when
  // `registration_enabled` is on (default OFF: Zveltio is app/intranet-first,
  // not open-registration). Guards the PUBLIC HTTP sign-up only; admin
  // invitations create users in-process (auth.api.signUpEmail, see routes/auth.ts)
  // and bypass this middleware. The CLI create-god path does not: it signs up here.
  app.on(['POST'], '/api/auth/sign-up/*', async (c, next) => {
    if (!(await isRegistrationEnabled(db))) {
      return c.json(
        {
          type: 'about:blank',
          title: 'Forbidden',
          status: 403,
          code: 'registration_disabled',
          detail: 'Self-registration is disabled on this instance.',
        },
        403,
      );
    }
    return next();
  });
  // Turning 2FA on ends every OTHER session.
  //
  // Better-Auth leaves them alone, which is the wrong default for what the
  // action means: a user enables 2FA because they think someone may have their
  // password, and every session that password already opened stays open until
  // it expires. Hardening the account did nothing to the sessions the attacker
  // is sitting in.
  //
  // Disable is covered too, and for the same reason read backwards — if 2FA is
  // being turned off, whoever did it should be the only one still signed in.
  //
  // The current session is spared, so the tab the user did this in keeps
  // working. Runs AFTER the handler and only on success: revoking sessions
  // because someone submitted a wrong TOTP code would be a denial of service
  // anyone could trigger.
  app.on(
    ['POST'],
    ['/api/auth/two-factor/enable', '/api/auth/two-factor/disable'],
    async (c, next) => {
      const before = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
      await next();
      if (c.res.status >= 400) return;
      const userId = before?.user?.id;
      if (!userId) return;
      // Better Auth rotates the session on enable and disable: `before`'s token is
      // already gone, and the tab's session is the one the response sets.
      const rotated = c.res.headers
        .getSetCookie()
        .map((v) => v.split(';')[0])
        .join('; ');
      const after = rotated
        ? await auth.api.getSession({ headers: new Headers({ cookie: rotated }) }).catch(() => null)
        : null;
      const currentToken = ((after ?? before) as { session?: { token?: string } } | null)?.session
        ?.token;
      // `poolDb`, not `db`. The request runs as `zveltio_rls`, which has no
      // grants on `session` since migration 044 — see the third reason in the
      // `poolDb` doc-comment above, which describes this exact failure.
      await revokeAllUserSessions(poolDb, userId, currentToken).catch((err: Error) => {
        // Still caught, and this one is a real judgement rather than a swallow:
        // the 2FA change has already committed, so failing the response now would
        // tell the user their factor was not enabled when it was. The log is the
        // signal, and with the handle fixed this should no longer fire.
        console.error(`[auth] could not revoke other sessions for ${userId}:`, err.message);
      });
    },
  );
  // SSO extension login paths get the same auth rate limit (10/min/IP) —
  // without this LDAP / SAML callback endpoints are wide-open to
  // credential-stuffing and brute-force. Mounted with `app.use` so it
  // covers `/login`, `/callback`, `/test`, etc. under each provider.
  app.use('/ext/auth/ldap/login', authRateLimit);
  app.use('/ext/auth/ldap/test', authRateLimit);
  app.use('/ext/auth/saml/callback', authRateLimit);
  // Stripe / payment webhooks: rate-limited so that forged signatures
  // can't exhaust CPU on the HMAC verify (each verify is cheap, but a
  // sustained flood is still wasteful). Real Stripe webhooks come from
  // a small set of IPs and well below 10/min — anyone hitting this
  // limit is almost certainly probing.
  app.use('/ext/billing/webhook/*', authRateLimit);

  // Pre-auth and anonymous extension surfaces. Everything under /ext/* already
  // has extRateLimit, but that is 600/min — a denial-of-service ceiling, not a
  // guessing one. At 600 attempts a minute a four-digit share password falls in
  // under twenty minutes, and nothing about the traffic looks unusual.
  //
  // Mounted here rather than inside each extension on purpose: this limiter is
  // Valkey-backed, so the count is shared across replicas and survives a
  // restart, which a counter living inside an extension process cannot be. It
  // also means no extension needs a version bump to become defended.
  //
  // Public form submission — anonymous by declaration (`publicRoutes:
  // ["/public/*"]`). The extension carried its own in-memory limiter, which
  // reset on every deploy and counted separately on every replica.
  app.use('/ext/forms/public/*', publicFormRateLimit);
  // Share links. `/share/:token` takes a password, so it is a login form that
  // does not look like one.
  app.use('/ext/storage/cloud/share/*', shareLinkRateLimit);
  // SCIM. A bearer API key on every request (ADR 0045): without its own
  // budget an attacker tries keys at the /ext/* ceiling. Its declared routes
  // live under /ext/auth/scim/v2 since auth/scim 3.0.0 (ADR 0039); 2.x served
  // them at the root (/scim/v2), which the engine no longer serves.
  app.use('/ext/auth/scim/v2/*', scimRateLimit);
  // Write operations (POST/PUT/PATCH/DELETE) on data are stricter (60/min) than reads (200/min)
  app.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/api/data/*', writeRateLimit);
  app.on(['POST', 'PUT', 'PATCH', 'DELETE'], '/api/sync/*', writeRateLimit);

  // Destructive rate limit — DELETE on collections (schema) and data rows: 10/min
  app.on(['DELETE'], '/api/collections/*', destructiveRateLimit);
  app.on(['DELETE'], '/api/data/*', destructiveRateLimit);
  app.use('/api/*', apiRateLimit);

  // ── God-role audit trail — logs all actions by users with role='god' ──────
  app.use('/api/*', godAuditMiddleware(poolDb));

  // ── Request log — persists every /api/* call to zv_request_logs ──────────
  app.use('/api/*', requestLogMiddleware(poolDb));

  // ── Step-up on every configuration mutation (ADR 0006) — before the routes ─
  app.use('/api/*', configStepUp(auth));

  // ── Schema branches and their previews are gone (ADR 0049 slice 4) ────────
  // A preview token used to switch the data API onto a branch's schema. Ignored
  // now, it would send that client's reads and writes to the live tables, so a
  // request still carrying one is refused rather than served from `public`.
  const branchesGone =
    'Schema branches and their previews were removed (ADR 0049): change the schema with `zveltio schema apply`, from a schema file kept in git.';
  app.use('/api/data/*', async (c, next) => {
    if (c.req.header('x-preview-token')) throw problem('gone', 410, branchesGone);
    await next();
  });

  // Step-up tokens, and the gates on adding or removing a sign-in factor
  // (routes/step-up.ts). Before the Better Auth catch-all below.
  registerStepUpRoutes(app, poolDb);
  // The CLI's sign-in and step-up through the browser (routes/cli-sign-in.ts).
  registerCliSignInRoutes(app, poolDb);

  // Changing a password ends every other session, and the client does not get
  // a say.
  //
  // better-auth takes `revokeOtherSessions` from the request body, so whether a
  // password change logs the attacker out was a decision each caller made for
  // itself. The Studio's profile page sent neither the flag nor a value, which
  // means false: a user who changes their password *because* they think someone
  // is in their account kept that someone signed in. The reset flow already
  // disagreed — `revokeSessionsOnPasswordReset: true` is set in the auth config
  // — so the same intent, expressed two ways, produced two outcomes.
  //
  // Forced here rather than fixed in the Studio because the SDKs and any
  // operator's own client hit this endpoint too, and one of them will always be
  // the one nobody updated. Found by driving a live instance: the old cookie
  // still returned 200 after the password had changed.
  app.post('/api/auth/change-password', async (c, next) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      return next(); // Not JSON — let better-auth reject it in its own words.
    }
    if (body.revokeOtherSessions === true) return next();

    const forced = new Request(c.req.raw, {
      body: JSON.stringify({ ...body, revokeOtherSessions: true }),
    });
    try {
      return await auth.handler(forced);
    } catch (err) {
      console.error('[Auth Handler] Unhandled error:', err);
      return c.json({ error: 'Auth handler failed' }, 500);
    }
  });

  // Better-Auth handler — handles all /api/auth/** routes
  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    try {
      // Read by the SSO sign-in's audit rows (lib/auth-sso.ts).
      noteAuthRequestIp(c.req.raw, clientIpForAudit(c));
      return await auth.handler(c.req.raw);
    } catch (err) {
      console.error('[Auth Handler] Unhandled error:', err);
      return c.json({ error: 'Auth handler failed' }, 500);
    }
  });

  // Profile convenience routes
  // Erasing one's own account checks a password or a step-up: the per-IP auth
  // budget, as on the auth endpoints, so it is no unthrottled password oracle.
  app.on(['DELETE'], '/api/me', authRateLimit);
  app.route('/api/me', authRoutes(db, auth, poolDb));
  // A member's own keys (ADR 0010); off unless `member_api_keys` is set.
  app.route('/api/me/api-keys', memberApiKeysRoutes(db, auth));
  // The extension actions the caller may run (ADR 0029).
  app.route('/api/actions', actionsRoutes(db, auth));
  // The ways to sign in the extensions on in this tenant offer (ADR 0039): public,
  // a sign-in page is drawn before anyone is signed in.
  app.get('/api/sign-in/providers', async (c) =>
    c.json({ providers: await listSignInProviders(c, poolDb) }),
  );

  // Public invitation accept flow (no session required)
  app.route('/api/invitations', invitationRoutes(db, auth));

  // Collections schema management (admin)
  app.route('/api/collections', collectionsRoutes(db, auth));

  // Collection relations (admin)
  app.route('/api/relations', relationsRoutes(db, auth));

  // Slow query detection for data endpoints
  app.use('/api/data/*', slowQueryMiddleware(poolDb));

  // Generic data CRUD (session + API key)
  app.route('/api/data', dataRoutes(db, auth));

  // Users management (admin)
  // `poolDb` as a third argument: deleting a user revokes their sessions, and
  // `session` is off-limits to the request's `zveltio_rls` role.
  app.route('/api/users', usersRoutes(db, auth, poolDb));

  // Permissions / Casbin (admin)
  app.route('/api/permissions', permissionsRoutes(db, auth));

  // Row-Level Security policies (admin)
  app.route('/api/admin/rls', rlsRoutes(db, auth));

  // A tenant's SAML and OIDC sign-in providers (ADR 0064); 404 while SSO is off.
  app.route('/api/admin/sso-providers', ssoProvidersRoutes(db, auth));

  // RPC — whitelisted PostgreSQL function calls
  app.route('/api/rpc', rpcRoutes(db, auth));

  // File storage (authenticated)
  app.route('/api/storage', storageRoutes(db, auth));

  // Public file serving for the `local` storage driver (no-op for `s3`, whose
  // URLs point at the object store directly). Public + self-guarding: signed
  // URLs are HMAC-verified, unsigned access is public-by-unguessable-path.
  // Throttle public file serving per caller — per IP for anonymous requests (a
  // stripped/guessing scan of /files/* is capped; a media player's Range bursts
  // stay well under the limit). `index.ts` prefetches the caller only when the
  // request carries credentials.
  app.use('/files/*', filesRateLimit);
  app.route('/files', filesRoutes());

  // Webhooks (admin)
  app.route('/api/webhooks', webhooksRoutes(db, auth));

  // Settings (admin + public subset)
  app.route('/api/settings', settingsRoutes(db, auth));

  // Export — moved to extensions/data/export

  // Import CSV/JSON — moved to extensions/data/import

  // Health + version + migration status + update check (public)
  app.route('/api/health', healthRoutes(db, auth));

  // OpenAPI spec — always public, useful for SDK generation and docs
  app.route('/api/openapi.json', openApiRoutes());

  // Admin utilities: API keys, notifications, audit, types, onboarding
  app.route('/api/admin', adminRoutes(db, auth));

  // API keys direct endpoint (tests + SDK use /api/api-keys)
  app.route('/api/api-keys', apiKeysRoutes(db, auth));

  // Revisions + record comments (authenticated)
  app.route('/api/revisions', revisionsRoutes(db, auth));

  // i18n translations (core — always available)

  // In-app notifications + web push (authenticated)
  app.route('/api/notifications', notificationsRoutes(db, auth));

  // Real-time SSE stream (authenticated)
  app.route('/api/realtime', realtimeRoutes(db, auth));

  // Zones / Pages / Views — 3-layer portal architecture

  // Approval Workflows — owned by extensions/workflow/approvals.
  // 410 shim so callers don't silently hit a dead twin of the extension.
  app.route('/api/approvals', goneRoutes('/ext/workflow/approvals', 'Approvals'));

  // Data export/import — owned by extensions/data/* (Studio uses /ext/…).
  // 410 shims so callers don't silently hit a dead twin of the extension.
  app.route('/api/export', goneRoutes('/ext/data/export', 'Data export'));
  app.route('/api/import', goneRoutes('/ext/data/import', 'Data import'));

  // Extension marketplace — moved to extensionLoader.registerMarketplace() in bootstrap

  // API documentation portal — moved to extensions/developer/api-docs

  // Media library — files, folders and uploads are the engine's /api/storage;
  // content/media 2.0.0 adds tags, favorites and collections through the data API.
  app.route('/api/media', goneRoutes('/api/storage', 'Media library'));

  // Database backups — moved to extensions/operations/backup

  // GraphQL auto-generated API — removed from the 1.0 catalogue (ADR 0058 d8)

  // Content Draft/Publish Workflow — moved to extensions/content/drafts

  // GDPR Compliance — moved to extensions/compliance/gdpr

  // Saved Queries — promoted to core (used to live in extensions/developer/saved-queries)
  app.route('/api/saved-queries', savedQueriesRoutes(db, auth));

  // Data Validation Rules — administration (tenant admins); the engine evaluates
  // them on every write. The developer/validation extension that held it was retired.
  app.route('/api/validation', validationRoutes(db, auth));

  // Data Quality Dashboard — moved to extensions/analytics/quality

  // Insights ran caller-written SQL, which can rewrite the `zveltio.*` settings
  // RLS reads (ADR 0058 d1). Its tables stay one release (ADR 0051).
  const insightsGone =
    'Insights was removed (ADR 0051): it ran SQL written by the caller, which can rewrite the tenant settings row-level security reads (ADR 0058). Its tables are kept for one release; draw charts with a view/2 `chart` over /api/data/:collection/aggregate.';
  app.route('/api/insights', removedRoutes(insightsGone));

  // Briefing (receivables) — owned by extensions/crm (`GET /ext/crm/briefing`).
  // Transactions are no longer a core invariant; bare BaaS has nothing to chase.
  app.route('/api/briefing', goneRoutes('/ext/crm/briefing', 'Briefing'));

  // Database backups + PITR — promoted to core (was extensions/operations/backup)
  app.route('/api/backup', backupRoutes(poolDb, auth));

  // Schema branches were a second way to change the schema beside schema as code
  // (ADR 0049). `zv_schema_branches` and the branch schemas are kept one release.
  app.route('/api/schema/branches', removedRoutes(branchesGone));

  // The SQL editor ran the caller's SQL as the engine's role, past RLS (ADR 0049 slice 4, ADR 0058 d1).
  const sqlGone =
    'The SQL editor was removed (ADR 0049, ADR 0058): no SQL written by a caller runs in the engine. Run SQL with a database client and your own database credentials.';
  app.route('/api/admin/sql', removedRoutes(sqlGone));

  // Application templates — the templates/* official extensions, installed from
  // the catalog (ADR 0049); each declares its collections, the engine creates them.
  app.route('/api/templates', goneRoutes('/api/marketplace', 'Application templates'));

  // Per-user ERD positions for the schema-diagram view
  app.route('/api/erd/layout', erdLayoutRoutes(db, auth));

  // Documents Management — moved to extensions/content/documents

  // Automation flows (core)
  app.route('/api/flows', flowsRoutes(poolDb, auth));

  // Multi-tenancy management (core)
  // `poolDb`: deleting a purged tenant's users revokes sessions — see `usersRoutes`.
  app.route('/api/tenants', tenantsRoutes(db, auth, poolDb));

  // SDK Local-First Sync (push/pull batch operations).
  app.route('/api/sync', syncRoutes(db, auth));

  // Electric shapes through the engine's read gate (`electric` offline-sync
  // provider). 503 when ELECTRIC_URL + ELECTRIC_SECRET are unset.
  app.route('/api/electric', electricRoutes(db, auth));

  // BYOD Introspection — moved to extensions/developer/byod

  // Edge Functions — administration (tenant admins) + sandboxed execution at
  // /api/fn/:name. The engine owns the tables, the runner and both surfaces; the
  // developer/edge-functions extension that held the CRUD was retired.
  app.route('/api/edge-functions', edgeFunctionAdminRoutes(db, auth));
  app.route('/api/fn', edgeFunctionInvokeRoutes(db, auth));

  // Sitemap moved to extensions/content/pages.
  //
  // It listed `zv_pages`, a table this engine no longer creates: a sitemap of
  // CMS pages is a CMS concern, and an engine with no CMS installed has no
  // pages to list. The extension registers it as a public route at
  // `/sitemap.xml` — the path a crawler looks for, rather than under `/api`.

  // WebSocket info (actual upgrade in Bun.serve)
  app.route('', wsRoutes(db, auth));
}
