/**
 * In-process app harness (Phase C).
 *
 * Boots the REAL Hono app inside the current test process and returns it so
 * tests can drive routes with `app.request('/api/...')`. Because the handlers,
 * write-pipeline, and middleware then execute in-process, `bun test --coverage`
 * counts them — unlike the integration suite, which spawns a separate engine
 * (`bun src/index.ts`) and hits it over HTTP, invisible to coverage.
 *
 * Needs a real, migrated Postgres. Point it at one via TEST_DATABASE_URL,
 * never DATABASE_URL alone: the harness migrates the database it is given,
 * makes god users in it and drops tables, and a developer's DATABASE_URL names
 * their own database (a unit run with it set migrated that). Unset,
 * `harnessAvailable()` is false and harness tests skip — so a plain `bun test`
 * over the whole tree still passes locally; CI runs these under a Postgres
 * service.
 *
 * The per-file skip is honest; the LANE's summary was not. `bun test
 * src/tests/harness` exited 0 having run nothing at all, which is the shape this
 * repository has already been bitten by twice. `harness/requires-database.test.ts`
 * now fails the lane when it has no database, unless ZVELTIO_ALLOW_MISSING_DB=1
 * says the skipping is deliberate.
 *
 *   const { app, db } = await getTestApp();
 *   const cookie = await createGodSession(app, db);
 *   const res = await app.request('/api/collections', { headers: { cookie } });
 */

import type { Hono } from 'hono';
import type { Answers } from './answer-shapes.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { invalidateActivationCache } from '../lib/extensions/index.js';
import {
  DEFAULT_RUN_AS_ROLE,
  DEFAULT_TENANT_ID,
  getEnforcer,
  grantMemberRole,
  invalidateGodCache,
  invalidateUserPermCache,
  publishEveryTenant,
  reconcileSatelliteTreeRead,
} from '../lib/tenancy/index.js';

const TEST_DB_URL = process.env.TEST_DATABASE_URL;
// At load, not in getTestApp: a test that calls realtimeBus() in a describe
// body (collection time, before any beforeAll) fixes the process-wide bus then.
// Without DATABASE_URL it was the no-op bus for every later file (LV-11 failed
// whenever casbin-policy-reconcile ran before it).
if (TEST_DB_URL) {
  process.env.DATABASE_URL = TEST_DB_URL;
  // Don't let a stray VALKEY_URL make the realtime bus try to connect.
  delete process.env.VALKEY_URL;
}

/** True when a test database is configured; harness tests should skip otherwise. */
export function harnessAvailable(): boolean {
  return Boolean(TEST_DB_URL);
}

let _cached: { app: Hono; db: Database } | null = null;

/**
 * Boot (once per process) the real app against the test database and return it.
 * Idempotent — repeated calls reuse the same app + db.
 */
export async function getTestApp(): Promise<{ app: Hono; db: Database }> {
  if (_cached) return _cached;
  if (!TEST_DB_URL) {
    throw new Error(
      'app-harness: no TEST_DATABASE_URL set. Guard the test with harnessAvailable().',
    );
  }

  // DATABASE_URL is set at load (above); the secrets are required by auth +
  // field crypto. Defaults are deterministic and test-only.
  process.env.NODE_ENV = 'test';
  process.env.BETTER_AUTH_SECRET ??= 'test-secret-minimum-32-characters-long-xx';
  process.env.FIELD_ENCRYPTION_KEY ??= '0'.repeat(64);
  // The harness is what multiplies pools: 255 test files, each booting an engine
  // with its own pool, against ONE Postgres. That — not any real deployment —
  // is what exhausted connections when the shipped default was raised once
  // before, so the small number belongs here, where the multiplicity is.
  //
  // 10, which is exactly what the harness inherited before the product default
  // moved — so raising that default changes nothing here. 5 was tried and made
  // the suite several times slower.
  //
  // `??=`, so CI's workflow-level `DB_POOL_MAX` wins: there the harness is not
  // the only engine running against that Postgres, and the integration job adds
  // one more outside this file entirely. That is how 25 first reached CI as
  // "sorry, too many clients already" — this default covered the harness and
  // nothing else.
  process.env.DB_POOL_MAX ??= '10';

  // Every test gets its own extensions directory, outside the repository.
  //
  // `resolveExtensionsBase()` falls back to `./extensions` under the working
  // directory, which is the repo root when tests run — so any test that installs
  // an extension writes a generated bundle into the tree and leaves it there.
  // `lint:ratchet` then scans that bundle and fails on warnings nobody wrote,
  // on a branch that changed no source. That cost twenty minutes today, on a
  // dependency-bump branch where the obvious suspect was the dependency bump.
  //
  // `marketplace.test.ts` already did this for itself. One test defending the
  // tree only defends it from that test; this is the boundary every test crosses.
  if (!process.env.EXTENSIONS_DIR) {
    process.env.EXTENSIONS_DIR = mkdtempSync(join(tmpdir(), 'zv-harness-ext-'));
  }

  const { initDatabase } = await import('../db/index.js');
  const db = await initDatabase();

  const { autoMigrate } = await import('../db/auto-migrate.js');
  await autoMigrate(db);

  const { _createAppForTests } = await import('../index.js');
  const app = await _createAppForTests(db);
  const { watchAnswers } = await import('./answer-watch.js');
  const { default: answers } = await import('../routes/api-answers.json');
  watchAnswers(app, answers as Answers);

  _cached = { app, db };
  return _cached;
}

/**
 * `getTestApp()` for a file of the integration lane, which drives a live engine
 * on the same database: the in-process app without its DDL worker.
 *
 * Booted, the app is a second engine that works this database's DDL queue for
 * the rest of the `bun test` process, and it took the live engine's
 * `create_collection` jobs. It then wrote the default grants into its own model
 * and announced them on its own bus (no `VALKEY_URL` here), which the live
 * engine does not hear until its reconcile tick, 30 to 60 s later. Meanwhile the
 * live engine read every record of that collection as a role without `read`:
 * `webhooks.integration.test.ts` saw its delivery job complete with no request
 * and no delivery row, intermittently in CI (DR-TASKS 2026-11-16).
 */
export async function getTestAppBesideLiveEngine(): Promise<{ app: Hono; db: Database }> {
  const booted = await getTestApp();
  const { stopDDLQueue } = await import('../lib/data/index.js');
  await stopDDLQueue();
  return booted;
}

/**
 * Run `fn` in a transaction as `tenantId`, the way the engine writes a firm's rows.
 *
 * The documented install runs the engine as a NOSUPERUSER NOBYPASSRLS owner
 * (`scripts/bootstrap-db-role.sh`), and FORCE RLS binds that connection too: on
 * the bare pool, with no tenant set, a policed table takes and shows no rows
 * (DR-03; the default tenant's with ZVELTIO_FAIL_CLOSED_TENANT=0). A fixture
 * written there is refused —
 * on a superuser it was silently accepted, which is how 300 harness tests came
 * to depend on a privilege production does not have (L32). Stays the owner.
 */
export function asTenant<T>(
  db: Database,
  tenantId: string,
  fn: (trx: Database) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('zveltio.current_tenant', ${tenantId}, true)`.execute(trx);
    return fn(trx);
  });
}

/**
 * One test statement as the default tenant: what a statement with no tenant
 * context reached before DR-03, and what it reaches nothing of now. For a test's
 * OWN fixtures, checks and cleanup on the bare pool; an engine path under test
 * never gets its tenant from here.
 */
export function asDefaultTenant<R>(
  db: Database,
  q: { execute(executor: Database): Promise<R> } | ((trx: Database) => Promise<R>),
): Promise<R> {
  return asTenant(db, DEFAULT_TENANT_ID, (trx) =>
    typeof q === 'function' ? q(trx) : q.execute(trx),
  );
}

/**
 * Run `fn` in a transaction that READS (and so deletes) every firm's rows, for a
 * test's own checks and cleanup — the reach `withEveryTenant` gives the engine's
 * background work, staying the owner. Writes still need `asTenant`, and so does
 * a row whose `tenant_id` has no `zv_tenants` row: every firm is the firms that
 * exist.
 */
export function asEveryTenant<T>(
  db: Database,
  fn: ((trx: Database) => Promise<T>) | { execute(executor: Database): Promise<T> },
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await publishEveryTenant(trx);
    return typeof fn === 'function' ? fn(trx) : fn.execute(trx);
  });
}

/**
 * The table owner on `zv_audit_log` unbound, as only DDL can make it: the
 * append-only trigger off and row-level security not forced, for a test's own
 * cleanup or tampering. Since migration 129 the owner may not UPDATE, DELETE or
 * TRUNCATE the trail (ADR 0060); switching that off is DDL, and the hash chain
 * shows what was done meanwhile (GET /api/admin/audit/verify). Every row is in
 * reach, a purged tenant's too.
 */
export function asAuditOwner<T>(
  db: Database,
  fn: ((trx: Database) => Promise<T>) | { execute(executor: Database): Promise<T> },
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`ALTER TABLE zv_audit_log DISABLE TRIGGER zv_audit_log_append_only`.execute(trx);
    await sql`ALTER TABLE zv_audit_log NO FORCE ROW LEVEL SECURITY`.execute(trx);
    const out = await (typeof fn === 'function' ? fn(trx) : fn.execute(trx));
    await sql`ALTER TABLE zv_audit_log FORCE ROW LEVEL SECURITY`.execute(trx);
    await sql`ALTER TABLE zv_audit_log ENABLE TRIGGER zv_audit_log_append_only`.execute(trx);
    return out;
  });
}

/**
 * Whether the harness connection is a superuser (every lane but the owner one).
 * A test that impersonates the documented owner role — creating one and taking
 * it on — only needs to on a superuser: on the owner lane it already IS that
 * role, and may not take on a role it created.
 */
export async function connectedAsSuperuser(db: Database): Promise<boolean> {
  const r = await sql<{ s: boolean }>`
    SELECT rolsuper AS s FROM pg_roles WHERE rolname = current_user`.execute(db);
  return r.rows[0]?.s === true;
}

let _superuserUrl: Promise<string | null> | undefined;

/**
 * A superuser connection string to the harness database, for test SETUP only a
 * superuser may do: CREATE DATABASE, a cluster role created or renamed, an
 * INVALID index forged in pg_index, triggers switched off. Never for the
 * engine's own path — that runs as whatever the harness connects as.
 *
 * TEST_SUPERUSER_DATABASE_URL when set (the owner lane sets it), else the
 * harness URL when that is a superuser (every other lane), else null: the
 * caller skips, naming the variable, rather than failing on a privilege the
 * documented install does not have.
 */
export function superuserUrl(): Promise<string | null> {
  _superuserUrl ??= (async () => {
    if (process.env.TEST_SUPERUSER_DATABASE_URL) return process.env.TEST_SUPERUSER_DATABASE_URL;
    if (!TEST_DB_URL) return null;
    const { createDb } = await import('../db/index.js');
    const probe = createDb(TEST_DB_URL);
    try {
      return (await connectedAsSuperuser(probe)) ? TEST_DB_URL : null;
    } finally {
      await probe.destroy();
    }
  })();
  return _superuserUrl;
}

/** The title of a describe `superuserUrl()` gates: a skip says what it needs. */
export const superuserTitle = (title: string, url: string | null): string =>
  url ? title : `${title} (needs a superuser: set TEST_SUPERUSER_DATABASE_URL)`;

/**
 * Create a fresh god user and return its signed session cookie by driving the
 * real auth routes THROUGH the in-process app (so auth handlers are covered
 * too). The user is promoted to `god` directly in the DB after sign-up.
 *
 * The session can change configuration: a soft passkey is enrolled and one
 * step-up opens its configuration window (lib/step-up.ts, five minutes from
 * here). `{ factor: false }` is a god with no factor and no window, for suites
 * about enrolling one.
 */
export async function createGodSession(
  app: Hono,
  db: Database,
  opts: { factor?: boolean; runAsRole?: boolean } = {},
): Promise<string> {
  const runAs = opts.runAsRole !== false;
  return opts.factor === false
    ? signUpGod(app, db, runAs)
    : (await godWithPasskey(app, db, runAs)).cookie;
}

/** A god whose session has a soft passkey and an open configuration window. */
async function godWithPasskey(app: Hono, db: Database, runAsRole = true) {
  const cookie = await signUpGod(app, db, runAsRole);
  return { cookie, ...(await openConfigWindow(app, cookie, 'Plum-4821-orchard')) };
}

/** Enroll a soft passkey as the session's first factor and step up once with it. */
async function openConfigWindow(app: Hono, cookie: string, password: string) {
  const { newSoftPasskey, registerSoftPasskey, passkeyStepUp } = await import('./step-up.js');
  const { passkeyRelyingParty } = await import('../lib/auth.js');
  const { origin } = passkeyRelyingParty();
  const req = (path: string, init?: RequestInit) => app.request(path, init);
  const pk = await newSoftPasskey();
  const reg = await registerSoftPasskey(req, cookie, pk, origin, { password });
  if (!reg.ok)
    throw new Error(`harness passkey enrollment failed: ${reg.status} ${await reg.text()}`);
  await passkeyStepUp(req, cookie, pk, 'config', origin);
  return { pk, req, origin, passkeyStepUp };
}

async function signUpGod(app: Hono, db: Database, runAsRole = true): Promise<string> {
  const email = `harness-god-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`;
  const password = 'Plum-4821-orchard';

  const signUp = await app.request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, name: 'Harness God' }),
  });
  if (!signUp.ok && signUp.status !== 200 && signUp.status !== 201) {
    throw new Error(`harness sign-up failed: ${signUp.status} ${await signUp.text()}`);
  }

  // One god at a time, because that is what the product says and what the
  // database now enforces (migration 008). Each suite makes its own god user,
  // so the previous one is stood down first — without this, the second suite in
  // a run is refused and 248 tests fail on an invariant they are not about.
  //
  // Demoting rather than reusing keeps every suite's session its own: they run
  // in one process against one database, and a shared cookie would couple them.
  const demoted = await sql<{ id: string }>`
    UPDATE "user" SET role = 'member' WHERE role = 'god' AND email <> ${email} RETURNING id
  `.execute(db);
  const granted = await sql<{ id: string }>`
    UPDATE "user" SET role = 'god' WHERE email = ${email} RETURNING id
  `.execute(db);

  // Clear the god caches, exactly as the product's own transfer route does.
  //
  // `isGodUser` answers from a 5-second in-process cache, so a role changed
  // behind its back is invisible for that long. The product never changes a role
  // behind its back — `routes/permissions.ts` returns the affected ids precisely
  // so it can invalidate them — but this helper writes the role in raw SQL, and
  // so used to leave the cache saying the opposite of the database.
  //
  // That is not a theoretical staleness. `POST /api/auth/sign-up/email` runs the
  // full middleware chain, and `tenantMembershipMiddleware` calls `isGodUser` on
  // the way through — caching FALSE for the brand-new account a line before this
  // promotes it. Every subsequent request in the suite was then refused 403 by a
  // membership check the real god is exempt from.
  //
  // It stayed hidden because that middleware returns early when the resolved
  // tenant is the default one, which is the only tenant a virgin database has.
  // So the suite passed on a fresh database and failed on any database with real
  // tenants in it — i.e. it was blind on precisely the multi-tenant path the
  // product is for. Measured on one 63-tenant database: 108 failures, all of
  // them this, none of them the code under test.
  // A demoted god is a member, which only Casbin says (`g <user> member *`).
  for (const row of demoted.rows) await grantMemberRole(row.id);
  // A god holds no role by being god, and a flow or webhook is saved as a role
  // its saver holds (ADR 0004): the default one, in every firm, so the suites
  // that save one without naming a role keep doing so. `runAsRole: false` for a
  // suite about what a god holds once Casbin alone answers (a demotion, an
  // outage): this role's grants would answer for it.
  const e = await getEnforcer();
  for (const row of runAsRole ? granted.rows : []) {
    await e.addRoleForUser(row.id, DEFAULT_RUN_AS_ROLE, '*');
    await invalidateUserPermCache(row.id);
  }
  for (const row of [...demoted.rows, ...granted.rows]) {
    await invalidateGodCache(row.id);
  }

  const signIn = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const setCookie = signIn.headers.get('set-cookie') ?? '';
  const cookie = setCookie
    .split(',')
    .map((c) => c.split(';')[0]!.trim())
    .filter(Boolean)
    .join('; ');
  if (!cookie) {
    throw new Error(`harness sign-in returned no cookie: ${signIn.status} ${await signIn.text()}`);
  }
  return cookie;
}

/**
 * A god session that can step up (lib/step-up.ts): a software passkey enrolled
 * the way the Studio does, behind the password. `stepUp(action)` is the header
 * one extension mutation needs; each call mints a fresh single-use token.
 *
 * `app` is the engine behind one door that does that for its caller: a request
 * carrying exactly this god's cookie to an extension mutation — or to any
 * configuration change once the session's window is near its end — gets a fresh
 * token on the way in, unless it brings its own, so suites about what a mutation DOES need not re-spell how it is
 * confirmed. `god-step-up.test.ts` is where the confirmation itself is tested.
 */
export async function createSteppedUpGod(
  app: Hono,
  db: Database,
): Promise<{ cookie: string; app: Hono; stepUp(action: string): Promise<Record<string, string>> }> {
  const { stepUpActionFor, windowOpen } = await import('./step-up.js');
  const { Hono: HonoApp } = await import('hono');
  const { cookie, pk, req, origin, passkeyStepUp } = await godWithPasskey(app, db);
  let windowAt = Date.now();
  const stepUp = async (action: string) => {
    const token = await passkeyStepUp(req, cookie, pk, action, origin);
    windowAt = Date.now();
    return { 'X-Zveltio-Step-Up': token };
  };
  const door = new HonoApp();
  door.all('*', async (c) => {
    const raw = c.req.raw;
    const action = stepUpActionFor(raw.method, new URL(raw.url).pathname);
    if (
      !action ||
      raw.headers.get('cookie') !== cookie ||
      raw.headers.has('X-Zveltio-Step-Up') ||
      (action === 'config' && windowOpen(windowAt))
    )
      return app.fetch(raw);
    const headers = new Headers(raw.headers);
    headers.set('X-Zveltio-Step-Up', (await stepUp(action))['X-Zveltio-Step-Up']);
    return app.fetch(new Request(raw, { headers }));
  });
  return { cookie, app: door, stepUp };
}

/**
 * A signed-in user who is NOT god, plus its id.
 *
 * Needed because `createGodSession` is the only session most harness suites
 * have, and god is exempt from access controls by design — so a suite that
 * drives a restriction through a god session cannot observe the restriction.
 * The column-permission suites did exactly that. They passed while
 * `getColumnAccess` masked god (a bug: the exemption named `admin`, and `god`
 * fell through to being masked), and began failing the moment the exemption
 * became a permission that god actually holds. The tests were green because of
 * the defect they were meant to catch.
 *
 * The user is a `member`: the CHECK constraint on `"user".role` permits only
 * `god` and `member`. It once offered `admin` and `manager` too, which the
 * constraint refuses — no suite used them, so nobody noticed.
 *
 * Returns the id as well as the cookie because column and row rules are keyed
 * by identity, and a test that plants a rule needs to name the subject.
 */
export async function createMemberSession(
  app: Hono,
  db: Database,
  opts: {
    role?: 'member';
    /**
     * Collections this user may act on, and how. Required for almost every
     * test: `checkAccess` resolves `checkPermission(user.id, collection,
     * action)` and the engine is deny-by-default, so a member with no policy is
     * refused 403 — which looks nothing like the masking a column test is
     * trying to observe, and is easy to misread as the restriction working.
     *
     * Granted per user rather than per role so a suite cannot leak authority
     * into another suite through a shared role name.
     */
    grants?: Array<{ collection: string; actions: string[] }>;
    /**
     * Enroll a soft passkey and open the session's configuration window
     * (lib/step-up.ts), for a member who will hold an admin role and change
     * configuration with it.
     */
    configWindow?: boolean;
  } = {},
): Promise<{
  cookie: string;
  userId: string;
  email: string;
  /** With `configWindow`: the header one step-up for `action` needs, fresh per call. */
  stepUp?: (action: string) => Promise<Record<string, string>>;
}> {
  const role = 'member';
  // Extension suites sign in again with this password, so it stays; the address
  // and the name must not contain its words, which the password policy refuses.
  const email = `hs-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`;
  const password = 'HarnessMember123!';

  const signUp = await app.request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, name: 'Suite account' }),
  });
  if (!signUp.ok && signUp.status !== 200 && signUp.status !== 201) {
    throw new Error(`harness sign-up failed: ${signUp.status} ${await signUp.text()}`);
  }

  // No god demotion here, deliberately: this helper must be usable alongside
  // `createGodSession` in the same suite, which is how a test shows that the
  // same rule binds one identity and not the other.
  const row = await sql<{ id: string }>`
    UPDATE "user" SET role = ${role} WHERE email = ${email} RETURNING id
  `.execute(db);
  const userId = row.rows[0]?.id;
  if (!userId) throw new Error(`harness could not find the ${role} it just created`);

  // Same reason as in `createGodSession`: the role is written in raw SQL behind
  // `isGodUser`'s in-process cache, which the sign-up request has already
  // populated for this account.
  await invalidateGodCache(userId);

  if (opts.grants?.length) {
    const enforcer = await getEnforcer();
    for (const grant of opts.grants) {
      for (const action of grant.actions) {
        await enforcer.addPolicy(userId, '*', grant.collection, action);
      }
    }
    // `checkPermission` memoises per user; the policies were just added behind
    // that memo.
    await invalidateUserPermCache(userId);
  }

  const signIn = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const cookie = (signIn.headers.get('set-cookie') ?? '')
    .split(',')
    .map((c) => c.split(';')[0]!.trim())
    .filter(Boolean)
    .join('; ');
  if (!cookie) {
    throw new Error(`harness sign-in returned no cookie: ${signIn.status} ${await signIn.text()}`);
  }
  if (!opts.configWindow) return { cookie, userId, email };
  // Where a suite sets a mail server, a first factor waits for it (ADR 0087).
  await sql`UPDATE "user" SET "emailVerified" = true WHERE id = ${userId}`.execute(db);
  const { pk, req, origin, passkeyStepUp } = await openConfigWindow(app, cookie, password);
  const stepUp = async (action: string) => ({
    'X-Zveltio-Step-Up': await passkeyStepUp(req, cookie, pk, action, origin),
  });
  return { cookie, userId, email, stepUp };
}

/**
 * A user to stand as `created_by` of an API key a test inserts by hand: a key
 * with no creator never authenticates (`usableApiKeys`). A key bound to an
 * ordinary tenant acts there on its creator's membership, so the creator is
 * enrolled in each of `tenantIds` that exists — the default tenant counts
 * everyone, and a tenant that does not exist cannot be joined.
 * An administrator — see `asKeyIssuer`.
 */
export async function createKeyCreator(db: Database, tenantIds: string[] = []): Promise<string> {
  const id = `harness-keycreator-${crypto.randomUUID()}`;
  await sql`INSERT INTO "user" (id, name, email)
            VALUES (${id}, 'Harness key creator', ${`${id}@test.local`})`.execute(db);
  await asKeyIssuer(id);
  for (const tenantId of tenantIds) {
    await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role)
              SELECT id, ${id}, 'member' FROM zv_tenants
              WHERE id = ${tenantId}::uuid AND id <> ${DEFAULT_TENANT_ID}::uuid
              ON CONFLICT DO NOTHING`.execute(db);
  }
  return id;
}

/**
 * Make `userId` an administrator (`admin`, which holds `('*','*')` everywhere),
 * as the people who mint keys are, and return it: a key never exceeds its
 * issuer (`keyIssuerAllows`), so a hand-inserted key's reach is then its scopes
 * alone. Not god, so the issuer's tenant membership still binds the key.
 */
export async function asKeyIssuer(userId: string): Promise<string> {
  await (await getEnforcer()).addRoleForUser(userId, 'admin', '*');
  await invalidateUserPermCache(userId);
  return userId;
}

/**
 * Insert `row` into `collection`'s table as the engine's own work — the
 * exemption with no actor, the one writer a row rule stands down for (ADR 0037,
 * tenant purge) — in the default tenant, and return its id. For a suite that
 * needs a row its rules let no caller write: a god's POST meets them too.
 */
export async function insertPastRowRules(
  db: Database,
  collection: string,
  row: Record<string, string>,
): Promise<string> {
  const cols = Object.keys(row);
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('zveltio.rls_bypass', 'on', true),
                     set_config('zveltio.actor', 'off', true),
                     set_config('zveltio.current_tenant', ${DEFAULT_TENANT_ID}, true)`.execute(trx);
    const r = await sql<{ id: string }>`
      INSERT INTO ${sql.table(`zvd_${collection}`)} (${sql.join(cols.map((c) => sql.ref(c)))})
      VALUES (${sql.join(cols.map((c) => row[c]))}) RETURNING id`.execute(trx);
    return r.rows[0]!.id;
  });
}

/**
 * Undo a collection a test created — the table AND the row that names it.
 *
 * Dropping only the table is what every test here did, and it is half the job:
 * `zvd_collections` keeps the row, so the collection still exists as far as the
 * engine is concerned. One leftover per test file is invisible; thirty runs of
 * the suite left 163 of them in a shared database, and a measurement taken there
 * reported authorization at 364 ms per decision when the real figure on a real
 * instance is 0,93 ms. That number reached two written reports before anyone
 * checked how many collections a real install has.
 *
 * So this is not tidiness. A test that leaves state behind is a test that can
 * make the next measurement lie.
 *
 * `CASCADE` because a collection under test may have grown indexes, triggers or
 * views; `IF EXISTS` because a test that already dropped the table should
 * still be able to drop the row.
 */
export async function dropTestCollection(db: Database, name: string): Promise<void> {
  const table = name.startsWith('zvd_') ? name : `zvd_${name}`;
  const bare = table.slice('zvd_'.length);
  // The interpolation below is quoted, so a name carrying a double quote would
  // break out of it. Collection names are SAFE_NAME everywhere else in the
  // engine; a test handing this anything else gets an error, not broken SQL.
  const SAFE_NAME = /^[a-z][a-z0-9_]*$/;
  if (!SAFE_NAME.test(bare)) throw new Error(`Invalid test collection name: "${name}"`);
  // Its m2m junctions and their relation rows, as a real drop's: `CASCADE`
  // removes the junction's foreign keys, not the junction. Left behind, a tree
  // source's junction keeps policies on `zveltio_tree_tenants()`, and a later
  // test rolling migrations back past that function fails on the dependency.
  const junctions = await sql<{ junction_table: string }>`
    SELECT DISTINCT junction_table FROM zvd_relations
    WHERE (source_collection = ${bare} OR target_collection = ${bare})
      AND junction_table LIKE 'zvd\\_jnc\\_%'`.execute(db);
  for (const { junction_table } of junctions.rows) {
    if (!/^zvd_jnc_[a-z0-9_]+$/.test(junction_table)) continue;
    await sql.raw(`DROP TABLE IF EXISTS "${junction_table}" CASCADE`).execute(db);
  }
  await sql`DELETE FROM zvd_relations
            WHERE source_collection = ${bare} OR target_collection = ${bare}`.execute(db);
  await sql.raw(`DROP TABLE IF EXISTS "${table}" CASCADE`).execute(db);
  await sql`DELETE FROM zvd_collections WHERE name = ${bare}`.execute(db);
  await sql`DELETE FROM zv_field_permits WHERE collection_name = ${bare}`.execute(db);
  // A tree collection's name leaves the satellites' tree read, as a real drop's does.
  await reconcileSatelliteTreeRead(db);
  // Its grants too (the boot reconcile writes defaults): left behind, a rerun's
  // create of the same name is refused for adopting them (A13).
  await sql`DELETE FROM zvd_permissions WHERE ptype = 'p' AND v2 = ${bare}`.execute(db);
  // And the default grants revoked on it: removing its rules through the
  // enforcer records each default as revoked, and those rows outlive the name.
  await sql`DELETE FROM zv_default_grant_revocations WHERE resource = ${bare}`.execute(db);
}

/**
 * Registers `names` in `zvd_collections`, without a table, so a test that is
 * about rules rather than data may write rules on them: the database refuses a
 * rule on an object that does not exist (migration 116). A name that is
 * already a collection is left as it is. `forgetRuleObjects` removes them.
 */
export async function ruleObjects(db: Database, ...names: string[]): Promise<void> {
  for (const name of names) {
    await sql`INSERT INTO zvd_collections (name, display_name, fields)
              VALUES (${name}, ${name}, '[]'::jsonb) ON CONFLICT (name) DO NOTHING`.execute(db);
  }
}

/** Undoes `ruleObjects`: the rows with no table, and every rule and revoked default on them. */
export async function forgetRuleObjects(db: Database, ...names: string[]): Promise<void> {
  if (names.length === 0) return;
  const tableless = (
    await sql<{ name: string }>`
      SELECT name FROM zvd_collections
       WHERE name IN (${sql.join(names)}) AND to_regclass(quote_ident('zvd_' || name)) IS NULL`.execute(
      db,
    )
  ).rows.map((r) => r.name);
  if (tableless.length === 0) return;
  await sql`DELETE FROM zvd_permissions WHERE ptype = 'p' AND v2 IN (${sql.join(tableless)})`.execute(
    db,
  );
  await sql`DELETE FROM zv_default_grant_revocations WHERE resource IN (${sql.join(tableless)})`.execute(
    db,
  );
  await sql`DELETE FROM zvd_collections WHERE name IN (${sql.join(tableless)})`.execute(db);
}

/**
 * The instance-wide registry row of an extension a test loads by hand
 * (`extensionLoader.loadExtension`), installed and enabled, as an enable leaves
 * it (an existing row is turned on). Without one the
 * extension is active for no firm and every route of it answers 404, worker or
 * inline, as in production. `forgetInstalled` removes it: a row with no
 * manifest left behind makes later default grants refuse.
 */
export async function markInstalled(db: Database, ...names: string[]): Promise<void> {
  for (const name of names) {
    await sql`INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled)
              VALUES (${name}, ${name}, NULL, true, true)
              ON CONFLICT (tenant_id, name) DO UPDATE SET is_installed = true, is_enabled = true`.execute(
      db,
    );
  }
  invalidateActivationCache();
}

/**
 * Set `names`' runtime setting (ADR 0062 d3) as an operator does: `{ alwaysOn:
 * true }` keeps a worker as every worker was before idle stop — started at load,
 * never stopped for idleness — for a test about something else.
 * `forgetRuntimeSettings` removes it, with the init stamp the load recorded.
 */
export async function setRuntimeSetting(
  db: Database,
  value: { alwaysOn?: boolean; idleTimeoutSeconds?: number },
  ...names: string[]
): Promise<void> {
  for (const name of names) {
    await sql`INSERT INTO zv_settings (key, value) VALUES (${`ext_runtime:${name}`}, ${JSON.stringify(value)}::text::jsonb)
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`.execute(db);
  }
}

export async function forgetRuntimeSettings(db: Database, ...names: string[]): Promise<void> {
  const keys = names.flatMap((n) => [`ext_runtime:${n}`, `ext_validated:${n}`]);
  await sql`DELETE FROM zv_settings WHERE key = ANY(${keys}::text[])`.execute(db);
}

/** Undoes `markInstalled`. */
export async function forgetInstalled(db: Database, ...names: string[]): Promise<void> {
  if (names.length === 0) return;
  await sql`DELETE FROM zv_extension_registry WHERE name IN (${sql.join(names)})`.execute(db);
  invalidateActivationCache();
}

/**
 * The socket data `/api/ws` hands to `websocketHandler.open`, from the real
 * upgrade through a stand-in `server` — so a probe socket carries the principal
 * the realtime sweep re-asks. `undefined` when the upgrade was refused.
 */
export async function wsUpgradeData(
  app: Hono,
  headers: Record<string, string>,
  query = '',
): Promise<Record<string, unknown> | undefined> {
  let data: Record<string, unknown> | undefined;
  const server = {
    upgrade: (_req: Request, opts: { data: Record<string, unknown> }) => {
      data = opts.data;
      return true;
    },
  };
  await app.request(`/api/ws${query}`, { headers }, { server });
  return data;
}

/**
 * An actor holding every collection grant — for tests whose subject is not
 * permissions (roles, triggers, DDL inside a request) but which run extension or
 * worker statements in a tenant transaction. Collection permissions (R1) give an
 * extension's statement nothing without an actor; a real request always has one.
 */
export const ALL_COLLECTIONS_ACTOR = {
  userId: '',
  email: '',
  role: '',
  roles: [] as string[],
  bypass: false,
  collectionGrants: '',
  collectionAll: true,
  anonymous: true,
};

/**
 * A sync cursor as the pull seals it (ADR 0021), from its clear form
 * `d<deletes-from us>:<updated_at us>:<id>`, so a suite can place a client at a
 * position; `openSyncCursor` reads one back. Same key and binding as the route.
 */
export async function syncCursor(collection: string, plain: string): Promise<string> {
  const [, del, us, id] = /^d(\d+):(\d+):(.+)$/s.exec(plain) ?? [];
  if (!del || !us || !id) throw new Error(`not a clear sync cursor: ${plain}`);
  const { sealToken } = await import('../lib/data/index.js');
  const { syncCursorAad } = await import('../routes/sync.js');
  return sealToken({ del, us, id }, syncCursorAad(collection));
}

export async function openSyncCursor(
  collection: string,
  token?: string,
): Promise<string | undefined> {
  if (!token) return undefined;
  const { openToken } = await import('../lib/data/index.js');
  const { syncCursorAad } = await import('../routes/sync.js');
  const p = openToken(token, syncCursorAad(collection)) as
    | { del: string; us: string; id: string }
    | undefined;
  return p ? `d${p.del}:${p.us}:${p.id}` : undefined;
}

/**
 * `POST /api/sync/pull`, until it answers for everything written before the call.
 *
 * A pull delivers what is older than the oldest transaction open in the database,
 * another test file's included, and nothing at all (a watermark of 0, #738) while
 * one is open that the engine's role cannot inspect (often on the non-superuser
 * lane). A page that is not full then lacks the rows a test has just written, which
 * a test reads as "caught up". A caught-up pull moves each cursor's deletes
 * position to its watermark, so one that is behind this call's start is asked again.
 * `sync-pull-watermark.test.ts` asserts the watermark itself and must not use this.
 */
export async function syncPull(
  app: Hono,
  cookie: string,
  body: { cursors?: Record<string, string> } & Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const { getDb } = await import('../db/index.js');
  const now = await sql<{ us: string }>`
    SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS us`.execute(getDb());
  const start = BigInt(now.rows[0]!.us);
  for (let attempt = 0; ; attempt++) {
    const res = await app.request('/api/sync/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
    const out = (await res.json()) as {
      changes?: unknown[];
      hasMore?: boolean;
      cursors?: Record<string, string>;
    };
    const done = { status: res.status, body: out };
    if (res.status !== 200 || out.hasMore || attempt === 20) return done;
    const seen = await Promise.all(
      Object.entries(out.cursors ?? {}).map(([name, token]) => openSyncCursor(name, token)),
    );
    const behind = seen.some((p) => BigInt(/^d(\d+):/.exec(p ?? '')?.[1] ?? 0) < start);
    if (!behind && (seen.length > 0 || out.changes?.length)) return done;
    await Bun.sleep(100);
  }
}

/**
 * Move god status to the account at `email` the only way the product allows —
 * recovery (`POST /api/permissions/bootstrap`) — which demotes the current god.
 * `PATCH /api/users/:id` refuses to change god status (#1161). Each call brings
 * a fresh `RECOVERY_TOKEN`, since a token is spent on use.
 */
export async function recoverGod(
  app: Hono,
  email: string,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const saved = process.env.RECOVERY_TOKEN;
  const token = `harness-recovery-${crypto.randomUUID()}`;
  process.env.RECOVERY_TOKEN = token;
  try {
    return await app.request('/api/permissions/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ email, ...extra }),
    });
  } finally {
    if (saved === undefined) delete process.env.RECOVERY_TOKEN;
    else process.env.RECOVERY_TOKEN = saved;
  }
}

/**
 * Plant a magic link for `email` as the plugin stores one, and return the URL
 * that verifies it. Since better-auth 1.7.7 (GHSA-965c-763c-88jm) the row is
 * keyed `magic-link:<hashed token>` (`storeToken: 'hashed'`, as `lib/auth.ts`
 * configures) and typed `{ type: 'magic-link', … }`, so an OAuth `state` row in
 * the same table cannot be spent as a sign-in link. A row in the old shape
 * verifies as `?error=INVALID_TOKEN`, whoever the user is.
 */
export async function plantMagicLink(
  ctx: {
    baseURL: string;
    internalAdapter: {
      createVerificationValue(v: {
        identifier: string;
        value: string;
        expiresAt: Date;
      }): Promise<unknown>;
    };
  },
  email: string,
): Promise<URL> {
  const token = crypto.randomUUID().replaceAll('-', '');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  await ctx.internalAdapter.createVerificationValue({
    identifier: `magic-link:${Buffer.from(digest).toString('base64url')}`,
    value: JSON.stringify({ type: 'magic-link', email }),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return new URL(`/api/auth/magic-link/verify?token=${token}`, ctx.baseURL);
}

/**
 * Run every webhook delivery job, as the worker would, until none is left
 * (ADR 0035). The harness starts pg-boss but no webhook worker. A retry is made
 * due at once rather than after its backoff, so a test waits on no clock.
 */
export async function drainWebhookJobs(db: Database): Promise<void> {
  const { _runWebhookJobs, WEBHOOK_QUEUE } = await import('../lib/webhooks.js');
  for (let i = 0; i < 10; i++) {
    await sql`UPDATE pgboss.job SET start_after = now()
               WHERE name = ${WEBHOOK_QUEUE} AND state = 'retry'`.execute(db);
    if ((await _runWebhookJobs()) === 0) return;
  }
}

/**
 * Run every data-triggered flow job, as the worker would, until none is left
 * (ADR 0035). `runOn` is the database the runs use; the engine's pool unless given.
 */
export async function drainFlowJobs(db: Database, runOn?: Database): Promise<void> {
  const { _runFlowJobs, FLOW_QUEUE } = await import('../lib/flows/index.js');
  for (let i = 0; i < 20; i++) {
    await sql`UPDATE pgboss.job SET start_after = now()
               WHERE name = ${FLOW_QUEUE} AND state = 'retry'`.execute(db);
    if ((await _runFlowJobs(runOn)) === 0) return;
  }
}

/**
 * Everything the catalog holds about `table`, as sorted `section|line` strings
 * (LV-12's check, ADR 0041): flags, owner, table and column grants, columns,
 * constraints both ways, indexes, triggers, policies, the views over it, every
 * dependency both ways, publications, statistics objects, rules, inheritance,
 * security labels, and whether the planner has statistics. Oids and attnums are
 * left out. Diff two snapshots to see what a schema change did to the table.
 */
export async function catalogState(db: Database, table: string): Promise<string[]> {
  const r = await sql<{ s: string; l: string }>`
    WITH c AS (SELECT * FROM pg_class WHERE oid = to_regclass(${table}::text))
    SELECT '01 class' AS s, format('owner=%s rls=%s force=%s replident=%s persistence=%s tablespace=%s options=%s comment=%s rowtype=%s',
             pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity, relreplident, relpersistence,
             reltablespace, reloptions, obj_description(oid, 'pg_class'), reltype::regtype) AS l FROM c
    UNION ALL
    SELECT '02 table acl', format('%s %s grantable=%s', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, a.privilege_type, a.is_grantable)
      FROM c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    UNION ALL
    SELECT '03 column', format('%s %s notnull=%s default=%s identity=%s generated=%s storage=%s compression=%s stattarget=%s options=%s collation=%s comment=%s',
             a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
             a.attidentity, a.attgenerated, a.attstorage, a.attcompression, a.attstattarget, a.attoptions,
             a.attcollation::regcollation, col_description(a.attrelid, a.attnum))
      FROM c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    UNION ALL
    SELECT '04 column acl', format('%s: %s %s grantable=%s', a.attname, CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable)
      FROM c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped, aclexplode(a.attacl) x
    UNION ALL
    SELECT '05 constraint', format('%s on %s: %s type=%s validated=%s enforced=%s comment=%s', k.conname, k.conrelid::regclass, pg_get_constraintdef(k.oid),
             k.contype, k.convalidated, k.conenforced, obj_description(k.oid, 'pg_constraint'))
      FROM c JOIN pg_constraint k ON k.conrelid = c.oid OR k.confrelid = c.oid
    UNION ALL
    SELECT '06 index', format('%s valid=%s ready=%s clustered=%s replident=%s options=%s tablespace=%s comment=%s', pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready,
             i.indisclustered, i.indisreplident, ic.reloptions, ic.reltablespace, obj_description(ic.oid, 'pg_class'))
      FROM c JOIN pg_index i ON i.indrelid = c.oid JOIN pg_class ic ON ic.oid = i.indexrelid
    UNION ALL
    SELECT '07 trigger', format('%s enabled=%s', pg_get_triggerdef(t.oid), t.tgenabled)
      FROM c JOIN pg_trigger t ON t.tgrelid = c.oid WHERE NOT t.tgisinternal
    UNION ALL
    SELECT '08 policy', format('%s %s for=%s to=%s using=%s check=%s', p.polname, CASE WHEN p.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
             p.polcmd, (SELECT array_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END ORDER BY 1) FROM unnest(p.polroles) r),
             pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
      FROM c JOIN pg_policy p ON p.polrelid = c.oid
    UNION ALL
    SELECT DISTINCT '09 view', format('%s owner=%s options=%s acl=%s def=%s', v.relname, pg_get_userbyid(v.relowner), v.reloptions,
             (SELECT array_agg((CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END) || ':' || x.privilege_type ORDER BY 1)
                FROM aclexplode(coalesce(v.relacl, acldefault('r', v.relowner))) x),
             regexp_replace(pg_get_viewdef(v.oid), '[[:space:]]+', ' ', 'g'))
      FROM c JOIN pg_depend d ON d.refobjid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.classid = 'pg_rewrite'::regclass
      JOIN pg_rewrite w ON w.oid = d.objid JOIN pg_class v ON v.oid = w.ev_class AND v.oid <> c.oid
    UNION ALL
    SELECT DISTINCT '10 dependent', format('%s deptype=%s', pg_describe_object(d.classid, d.objid, 0), d.deptype)
      FROM c JOIN pg_depend d ON d.refobjid = c.oid AND d.refclassid = 'pg_class'::regclass
      WHERE d.classid <> 'pg_rewrite'::regclass AND pg_describe_object(d.classid, d.objid, 0) !~ '^(toast table|type) '
    UNION ALL
    SELECT DISTINCT '11 depends on', format('%s deptype=%s', pg_describe_object(d.refclassid, d.refobjid, 0), d.deptype)
      FROM c JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass
    UNION ALL
    SELECT '12 publication', p.pubname::text FROM c JOIN pg_publication_rel r ON r.prrelid = c.oid JOIN pg_publication p ON p.oid = r.prpubid
    UNION ALL
    SELECT '13 ext statistics', format('%s %s', s.stxname, pg_get_statisticsobjdef(s.oid)) FROM c JOIN pg_statistic_ext s ON s.stxrelid = c.oid
    UNION ALL
    SELECT '14 rule', pg_get_ruledef(w.oid) FROM c JOIN pg_rewrite w ON w.ev_class = c.oid
    UNION ALL
    SELECT '15 inherits', format('%s -> %s', i.inhrelid::regclass, i.inhparent::regclass) FROM c JOIN pg_inherits i ON c.oid IN (i.inhrelid, i.inhparent)
    UNION ALL
    SELECT '16 security label', format('%s %s', l.provider, l.label) FROM c JOIN pg_seclabel l ON l.objoid = c.oid
    UNION ALL
    SELECT '17 planner stats', format('analyzed=%s columns_with_stats=%s reltuples_known=%s',
             (SELECT last_analyze IS NOT NULL OR last_autoanalyze IS NOT NULL FROM pg_stat_user_tables u WHERE u.relid = c.oid),
             -- pg_stats, not pg_statistic: only a superuser reads the latter.
             (SELECT count(*) FROM pg_stats st JOIN pg_namespace n ON n.nspname = st.schemaname
               WHERE n.oid = c.relnamespace AND st.tablename = c.relname), c.reltuples >= 0) FROM c
    ORDER BY 1, 2
  `.execute(db);
  if (r.rows.length === 0) throw new Error(`catalogState: no table ${table}`);
  return r.rows.map((x) => `${x.s}|${x.l}`);
}

/**
 * How a request that may answer 202 with a DDL job ended (DR-36): `completed`,
 * or `failed: <error>`, once the job settles; a request answered otherwise
 * gives its status (`'200'`, `'409'`). The response stays readable.
 */
export async function jobOutcome(app: Hono, res: Response, headers: HeadersInit): Promise<string> {
  if (res.status !== 202) return String(res.status);
  const { job_id } = (await res.clone().json()) as { job_id: string };
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await Bun.sleep(100)) {
    const job = (
      (await (await app.request(`/api/collections/jobs/${job_id}`, { headers })).json()) as {
        job: { status: string; error: string | null };
      }
    ).job;
    if (job.status === 'completed') return 'completed';
    if (job.status === 'failed') return `failed: ${job.error}`;
  }
  return `job ${job_id} still running after 60 s`;
}
