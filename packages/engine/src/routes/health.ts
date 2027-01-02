import { isProduction } from '../lib/operational-modes.js';
import { unlink, writeFile } from 'node:fs/promises';
import { requestSession } from '../middleware/session-prefetch.js';
import { refuseWithoutSession } from '../lib/admin-guard.js';
import { Hono } from 'hono';
import { sql } from 'kysely';
import type { Context } from 'hono';
import { type Database, getDb } from '../db/index.js';
import { advise } from '../lib/advisor.js';
import { ENGINE_VERSION, getVersionInfo } from '../version.js';
import {
  getLastAppliedMigration,
  getAppliedMigrations,
  migrationState,
} from '../db/migrations/index.js';
import { getCache, realtimeBus } from '../lib/runtime/index.js';
import { isDDLQueueStarted } from '../lib/data/index.js';
import { extensionLoader } from '../lib/extensions/index.js';
import { reconcileFailures, requireInstanceAdmin } from '../lib/tenancy/index.js';
import { storageConfig } from '../lib/storage/index.js';
import { emailCaseUniquenessProblem } from '../lib/identity.js';
import {
  type HealthCheck,
  getHealthCheck,
  listHealthChecks,
  runHealthCheck,
} from '../lib/health-registry.js';

interface CheckResult {
  ok: boolean;
  durationMs: number;
  error?: string;
}

async function timed(fn: () => Promise<void>): Promise<CheckResult> {
  const t0 = performance.now();
  try {
    await fn();
    return { ok: true, durationMs: performance.now() - t0 };
  } catch (err) {
    return {
      ok: false,
      durationMs: performance.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function healthRoutes(db: Database, auth?: any): Hono {
  const app = new Hono();

  // Auth guard for detail endpoints — `/` stays public (minimal response).
  // If `auth` wasn't passed (tests, some older call-sites), fall through so
  // behaviour matches the previous shape instead of 401-ing every request.
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  async function requireAuth(c: any): Promise<boolean> {
    if (!auth) return true;
    try {
      const session = await requestSession(c, auth);
      return !!session;
    } catch {
      return false;
    }
  }

  /** Instance admin, for the endpoints that describe the deployment itself. */
  async function requireAdmin(c: Context): Promise<boolean> {
    if (!auth) return true; // same test/older-call-site fallthrough as requireAuth
    try {
      const session = await requestSession(c, auth);
      if (!session?.user?.id) return false;
      return await requireInstanceAdmin(session.user.id);
    } catch {
      return false;
    }
  }

  // GET /api/health — public, no auth required.
  // Minimal response — never leak engine/schema/runtime info here. Details live
  // behind /version, which is authenticated. See security sprint notes.
  //
  // Exception: `demo_mode` is exposed publicly so the Studio can render a
  // demo banner + show the throwaway credentials on the login page. This
  // is intentional — there is no security value in hiding the fact that an
  // engine is in demo mode (the banner itself advertises it).
  app.get('/', async (c) => {
    let databaseOk = true;
    try {
      await db.selectFrom('user').select('id').limit(1).execute();
    } catch {
      databaseOk = false;
    }

    const demoMode = process.env.DEMO_MODE === 'true' || process.env.DEMO_MODE === '1';

    // Guardrail: an operator who left DEMO_MODE=true in a production
    // .env would otherwise publish disposable credentials to the world
    // via the unauthenticated /api/health endpoint. Production never
    // surfaces them (ADR 0058 d4 removed DEMO_MODE_ALLOW_IN_PROD). The
    // banner still shows ("demo_mode: true"), so the misconfiguration is
    // visible — we just don't hand out the passwords.
    const exposeCreds = demoMode && !isProduction();

    return c.json(
      {
        status: databaseOk ? 'ok' : 'degraded',
        timestamp: new Date().toISOString(),
        demo_mode: demoMode,
        demo_reset_cron: demoMode ? (process.env.DEMO_RESET_CRON ?? null) : undefined,
        demo_credentials: exposeCreds
          ? {
              email: process.env.DEMO_EMAIL ?? 'demo@zveltio.com',
              // We intentionally surface the password — demo accounts must be
              // disposable. Never run with this enabled on real data.
              password: process.env.DEMO_PASSWORD ?? 'try-it-out-4821',
            }
          : undefined,
      },
      databaseOk ? 200 : 503,
    );
  });

  // GET /api/health/version — detailed version info (auth-gated).
  app.get('/version', async (c) => {
    if (!(await requireAuth(c))) return refuseWithoutSession(c);
    // No `.catch(() => 0)`: an unreadable ledger is an error, not "schema v0".
    return c.json(getVersionInfo(await migrationState(db)));
  });

  // GET /api/health/migrations — migration status (auth-gated).
  app.get('/migrations', async (c) => {
    if (!(await requireAuth(c))) return refuseWithoutSession(c);
    const migrations = await getAppliedMigrations(db);
    return c.json({ migrations, total: migrations.length });
  });

  // GET /api/health/ready — kubernetes-style readiness probe. Public (k8s can't
  // auth). Runs ONLY the CRITICAL subsystems from the deep-health model (db,
  // migrations) — an optional dependency being down (Valkey, queue) leaves the
  // instance READY so the load balancer keeps routing while it degrades. Use
  // `/api/health/deep` for the full picture.
  app.get('/ready', async (c) => {
    const checks: Record<string, unknown> = {};
    let ok = true;
    for (const check of coreChecks().filter((ch) => ch.critical)) {
      const r = await runHealthCheck(check);
      checks[check.name] = r;
      if (!r.ok) ok = false;
    }
    return c.json({ status: ok ? 'ok' : 'unhealthy', checks }, ok ? 200 : 503);
  });

  // ── Deep-health subsystem model (H-1.4) ─────────────────────────────────
  // Every subsystem the engine depends on, each with a `critical` flag: a
  // failing critical check (db/migrations) means the engine can't serve; a
  // failing non-critical one means DEGRADED (a Valkey/queue/storage blip). Core
  // checks live here (they need `db`); extension-contributed checks
  // (`ctx.onHealthCheck`) come from the health-registry.
  function coreChecks(): HealthCheck[] {
    return [
      {
        name: 'database',
        critical: true,
        run: async () => {
          await db.selectFrom('user').select('id').limit(1).execute();
          return { ok: true };
        },
      },
      {
        name: 'migrations',
        critical: true,
        run: async () => {
          const last = await getLastAppliedMigration(db);
          return {
            ok: last >= 1,
            detail: { applied: last },
            error: last < 1 ? 'no migrations applied' : undefined,
          };
        },
      },
      {
        name: 'cache',
        critical: false,
        run: async () => {
          const cache = getCache();
          if (!cache) return { ok: true, detail: { configured: false } };
          const pong = await cache.ping();
          return {
            ok: pong === 'PONG',
            detail: { backend: 'valkey' },
            error: pong === 'PONG' ? undefined : `unexpected ping: ${pong}`,
          };
        },
      },
      {
        name: 'queue',
        critical: false,
        run: () => {
          const started = isDDLQueueStarted();
          return {
            ok: started,
            detail: { worker: 'pg-boss', started },
            error: started ? undefined : 'DDL queue worker not started',
          };
        },
      },
      {
        name: 'realtime',
        critical: false,
        run: () => {
          const bus = realtimeBus();
          const ok = bus.isHealthy();
          return {
            ok,
            detail: { backend: bus.backend, running: bus.isRunning },
            error: ok ? undefined : `${bus.backend} realtime bus not healthy`,
          };
        },
      },
      {
        // Sync pull delivers nothing while a prepared transaction exists (its
        // start cannot be dated, so the watermark is 0; routes/sync.ts). A
        // brief one is a client's two-phase commit; one left behind holds
        // every client's sync until it is committed or rolled back.
        name: 'sync',
        critical: false,
        run: async () => {
          const { rows } = await sql<{ gid: string; prepared: Date }>`
            SELECT gid, prepared FROM pg_prepared_xacts
             WHERE database = current_database()
               AND prepared < now() - interval '5 minutes'
             ORDER BY prepared LIMIT 1
          `.execute(db);
          const stale = rows[0];
          return {
            ok: !stale,
            error: stale
              ? `prepared transaction "${stale.gid}" open since ${new Date(stale.prepared).toISOString()} holds sync pull: COMMIT PREPARED or ROLLBACK PREPARED it`
              : undefined,
          };
        },
      },
      {
        // The boot reconcile re-applies tenant isolation to every collection
        // and extension table and goes on past a table it cannot; this is where
        // that shows. So does an extension refused for its table's policy.
        name: 'tenant_rls',
        critical: false,
        run: () => {
          const failed = reconcileFailures('tenant_rls', 'ext_tenant_rls').map(
            ({ table, error }) => ({ table, error }),
          );
          return {
            ok: failed.length === 0,
            detail: { failed },
            error: failed.length
              ? `tenant isolation could not be re-applied to ${failed.map((f) => f.table).join(', ')}; the previous policies stay in force`
              : undefined,
          };
        },
      },
      {
        // The same for the rules the boot puts in the database beside the
        // engine's own checks: row rules (policies), column write rules
        // (triggers), and column seals and masking views. The engine still
        // applies each rule; this is the second layer being absent.
        name: 'db_rules',
        critical: false,
        run: () => {
          const failed = reconcileFailures('row_rules', 'column_guards', 'column_seals');
          return {
            ok: failed.length === 0,
            detail: { failed },
            error: failed.length
              ? `database rules could not be re-applied: ${failed.map((f) => `${f.step} on ${f.table}`).join(', ')}; the engine still applies them`
              : undefined,
          };
        },
      },
      {
        name: 'storage',
        critical: false,
        run: async () => {
          // The storage the engine actually uses. This read STORAGE_DIR, which
          // nothing else reads, so a default install answered "not configured,
          // ok" while uploads to an unwritable directory failed.
          const cfg = storageConfig();
          if (cfg.driver === 'local') {
            const dir = cfg.localDir;
            const canary = `${dir}/.health-probe-${Date.now()}`;
            await writeFile(canary, 'ok');
            await unlink(canary);
            return { ok: true, detail: { backend: 'local', dir } };
          }
          const endpoint = cfg.s3.endpoint;
          if (endpoint) {
            const res = await fetch(endpoint, {
              method: 'HEAD',
              signal: AbortSignal.timeout(3000),
            });
            // Any HTTP reply (even 403) proves reachability; a network throw does not.
            return { ok: true, detail: { backend: 's3', endpoint, status: res.status } };
          }
          return { ok: true, detail: { configured: false } };
        },
      },
      {
        name: 'extensions',
        critical: false,
        run: async () => {
          const active = extensionLoader.getActive();
          const failed = [...extensionLoader.lastLoadError.entries()].map(([name, error]) => ({
            name,
            error,
          }));
          // And one disabled after repeated crashes (ADR 0056).
          const { getWorkerHostIfInitialized } = await import('../lib/worker-extension-host.js');
          for (const w of getWorkerHostIfInitialized()?.getHealth() ?? []) {
            if (w.disabledReason) failed.push({ name: w.name, error: w.disabledReason });
          }
          // Worker extensions are refused (not run weaker) where no runner can
          // exist: a non-root container without the runner socket (ADR 0062 F22).
          const { extensionTransport } = await import('../lib/worker-extension-transport.js');
          const { runnerMissing } = await import('../lib/ext-runner.js');
          const workersRefused =
            extensionTransport() === 'runner' ? (runnerMissing() ?? undefined) : undefined;
          return {
            ok: failed.length === 0, // refused workers are in `failed`; this is the standing reason
            detail: { active: active.length, failed, workersRefused },
          };
        },
      },
      {
        // What the Advisor calls critical and nobody accepted (ADR 0096). Its
        // warnings are not a degraded instance; Studio lists them.
        name: 'advisor',
        critical: false,
        run: async () => {
          const report = await advise(getDb());
          const open = report.findings.filter((f) => f.level === 'critical' && f.open > 0);
          return {
            ok: open.length === 0 && report.failed.length === 0,
            detail: { ranAt: report.ranAt, critical: open.map((f) => f.check) },
            error: open.length
              ? `see the Advisor in Studio: ${open.map((f) => f.check).join(', ')}`
              : report.failed.length
                ? `checks that could not run: ${report.failed.map((f) => f.check).join(', ')}`
                : undefined,
          };
        },
      },
      {
        // Migration 048 skips the index where accounts already share an address.
        name: 'email_uniqueness',
        critical: false,
        run: async () => {
          const problem = await emailCaseUniquenessProblem(db);
          return { ok: !problem, error: problem ?? undefined };
        },
      },
    ];
  }

  const allChecks = (): HealthCheck[] => [...coreChecks(), ...listHealthChecks()];

  // GET /api/health/deep — comprehensive diagnostic for operators.
  // 200 only when EVERY subsystem is healthy; 503 otherwise. `criticalOk` lets
  // a status page distinguish "degraded (optional dep down)" from "down".
  //
  // Instance admin, not merely authenticated. This enumerates every subsystem
  // an operator runs — database, cache, object storage, message bus, each
  // extension's own probe — with its failure text. Reading it tells you what
  // this deployment is built from and which parts are currently weak, which is
  // reconnaissance rather than something an ordinary member has any use for.
  app.get('/deep', async (c) => {
    if (!(await requireAuth(c))) return refuseWithoutSession(c);
    if (!(await requireAdmin(c))) return c.json({ error: 'Forbidden' }, 403);

    const checks: Record<string, unknown> = {};
    let allOk = true;
    let criticalOk = true;
    for (const check of allChecks()) {
      const r = await runHealthCheck(check);
      checks[check.name] = { critical: check.critical, ...r };
      if (!r.ok) {
        allOk = false;
        if (check.critical) criticalOk = false;
      }
    }
    return c.json(
      {
        status: allOk ? 'ok' : criticalOk ? 'degraded' : 'unhealthy',
        criticalOk,
        version: ENGINE_VERSION,
        timestamp: new Date().toISOString(),
        checks,
      },
      allOk ? 200 : 503,
    );
  });

  // GET /api/health/update-check — is there a newer release. Instance admin: who
  // updates is who needs it, and each call is a request of the server's to GitHub.
  app.get('/update-check', async (c) => {
    if (!(await requireAuth(c))) return refuseWithoutSession(c);
    if (!(await requireAdmin(c))) return c.json({ error: 'Forbidden' }, 403);
    try {
      // Use /releases (not /releases/latest) so pre-release channels (alpha/beta)
      // are included in the update check.
      const res = await fetch(
        'https://api.github.com/repos/zveltio-devs/zveltio/releases?per_page=1',
        {
          headers: { 'User-Agent': 'zveltio-engine' },
          signal: AbortSignal.timeout(5000),
        },
      );

      if (!res.ok) throw new Error('GitHub API unavailable');

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const releases = (await res.json()) as any[];
      const release = releases[0];
      const latestVersion = release?.tag_name?.replace('v', '') ?? ENGINE_VERSION;
      const hasUpdate = Bun.semver.order(latestVersion, ENGINE_VERSION) > 0;

      return c.json({
        current: ENGINE_VERSION,
        latest: latestVersion,
        has_update: hasUpdate,
        release_url: release.html_url,
        release_notes: release.body?.slice(0, 500) ?? '',
        published_at: release.published_at,
      });
    } catch {
      return c.json({
        current: ENGINE_VERSION,
        latest: null,
        has_update: false,
        error: 'Could not check for updates',
      });
    }
  });

  // GET /api/health/:subsystem — probe one subsystem (db, migrations, cache,
  // queue, realtime, storage, extensions, or any extension check). Registered
  // LAST so the static health routes above win over this param route.
  //
  // Instance admin, same as /deep: this is /deep's per-subsystem breakdown, and
  // an ordinary member requesting subsystems one at a time got the identical
  // reconnaissance /deep is gated to keep from them — storage backend/endpoint,
  // extension failure text, queue/cache backend names. Measured live: a freshly
  // signed-up non-admin member got 403 from /deep but 200 from /database,
  // /storage and /extensions individually before this gate was added.
  app.get('/:subsystem', async (c) => {
    if (!(await requireAuth(c))) return refuseWithoutSession(c);
    if (!(await requireAdmin(c))) return c.json({ error: 'Forbidden' }, 403);
    const name = c.req.param('subsystem');
    const check = allChecks().find((ch) => ch.name === name) ?? getHealthCheck(name);
    if (!check) return c.json({ error: `Unknown subsystem '${name}'` }, 404);
    const r = await runHealthCheck(check);
    return c.json({ subsystem: name, critical: check.critical, ...r }, r.ok ? 200 : 503);
  });

  return app;
}
