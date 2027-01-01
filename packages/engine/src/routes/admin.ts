import { type Context, Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import {
  checkPermission,
  getCurrentDomainOrNull,
  getEnforcer,
  isGodUser,
  isTenantAdmin,
  requireInstanceAdmin,
} from '../lib/tenancy/index.js';
import { invalidateColumnPermCache } from '../lib/tenancy/index.js';
import { getCurrentDomain } from '../lib/tenancy/index.js';
import { DEFAULT_TENANT_ID, revalidatePrincipalsEverywhere } from '../lib/tenancy/index.js';
import {
  apiKeyUsable,
  authenticate,
  fieldTypeRegistry,
  memberKeyScopeRefusal,
} from '../lib/data/index.js';
import { DDLManager } from '../lib/data/index.js';
import { getCache } from '../lib/runtime/index.js';
import { auditLog } from '../lib/audit.js';
import { currentApiKeyHashVersion, generateApiKey, hashApiKey } from '../lib/security/index.js';
import { toJsonb } from '../lib/jsonb.js';
import type { RequestUser } from './data.js';
import { invalidateRateLimitCache } from '../middleware/rate-limit.js';
import { registerSystemRoutes } from './admin/system-routes.js';
import { registerPermissionRoutes } from './admin/permission-routes.js';
import { registerConfigRoutes } from './admin/config-routes.js';
import { registerStorageAdminRoutes } from './admin/storage-routes.js';
import {
  guardAdmin,
  guardSession,
  keepOnlyIfSignedIn,
  type SessionSource,
} from '../lib/admin-guard.js';
import { requireStepUp } from '../lib/step-up.js';
import { asEngineRole } from '../lib/role-window.js';
import { paging } from '../lib/utils.js';

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function adminRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  registerSystemRoutes(app, db);
  registerPermissionRoutes(app, db);
  registerConfigRoutes(app, db);
  registerStorageAdminRoutes(app, db);
  return app;
}

/** JSONB arrives as a string from this driver; hand callers the array. */
function parseScopes(raw: unknown): Array<{ collection: string; actions: string[] }> {
  if (Array.isArray(raw)) return raw as Array<{ collection: string; actions: string[] }>;
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? (parsed as Array<{ collection: string; actions: string[] }>)
      : [];
  } catch {
    return [];
  }
}

/**
 * Mint a key for `issuer` in the acting tenant. The raw key is in the answer
 * once and never again; the hash never is.
 */
async function mintApiKey(
  c: Context,
  auth: SessionSource,
  db: Database,
  issuer: string,
  fields: {
    name: string;
    scopes: Array<{ collection: string; actions: string[] }>;
    rate_limit: number | null;
    expires_at: Date | null;
    rls_bypass: boolean;
    member_issued: boolean;
  },
) {
  const rawKey = generateApiKey();
  // `hashApiKey`, not a copy of it. Both routes that MINT a key had this
  // fourteen-line HMAC written out by hand, while `validateApiKey()` — the
  // only code that ever checks one — calls the helper. They agree today by
  // coincidence, and the helper's own docstring says what that costs: change
  // the hash there and every key minted here becomes unverifiable, silently.
  const keyHash = await hashApiKey(rawKey);
  const apiKey = await db
    .insertInto('zv_api_keys')
    .values({
      ...fields,
      key_hash: keyHash,
      key_hash_version: currentApiKeyHashVersion(),
      key_prefix: rawKey.substring(0, 12),
      // `::text::jsonb`, not `JSON.stringify` alone — see lib/jsonb.ts.
      // Bound as a plain string this landed as a jsonb STRING, so
      // `scopes @> '[...]'` matched nothing and `scopes ? 'x'` was false.
      scopes: toJsonb(fields.scopes),
      created_by: issuer,
      is_active: true,
      request_count: 0,
      tenant_id: getCurrentDomain(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await keepOnlyIfSignedIn(c, auth, db, () =>
    db.updateTable('zv_api_keys').set({ is_active: false }).where('id', '=', apiKey.id).execute(),
  );
  // Not `...apiKey`: `returningAll()` hands back `key_hash`, a credential-adjacent
  // value nobody needs that would then sit in devtools, network captures and
  // client-side error reports. It is an HMAC keyed with the server secret, so not
  // brute-forceable without it — the case for dropping it is that nothing needs it.
  const { key_hash: _discardedHash, ...safe } = apiKey;
  return { ...safe, key: rawKey };
}

/**
 * Standalone API-key routes mounted at /api/api-keys.
 * Mirrors the /api-keys sub-routes inside adminRoutes but at a top-level path
 * so that the SDK and tests can call POST /api/api-keys directly.
 */

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function apiKeysRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // GET /self — the presenting key's own record, so a program can learn what it
  // holds; `GET /api/me` is the person's profile. Registered before the admin
  // guard below, which refuses every key. Never the hash. A session is refused
  // with 403, not 401 — the SDK signs a session out on a 401 (see
  // `refuseWithoutSession`); nobody, or a key `authenticate` refuses, gets 401.
  app.get('/self', async (c) => {
    const principal = await authenticate(c, auth, db);
    if (!principal) return c.json({ error: 'Unauthorized' }, 401);
    if (principal.authType !== 'api_key') return c.json({ error: 'API key required' }, 403);
    const key = await db
      .selectFrom('zv_api_keys')
      .select(['id', 'name', 'key_prefix', 'scopes', 'tenant_id', 'expires_at', 'rls_bypass'])
      .where('id', '=', principal.user.id.replace(/^apikey:/, ''))
      .executeTakeFirst();
    // Revoked between `authenticate` and here.
    if (!key) return c.json({ error: 'Unauthorized' }, 401);
    return c.json({ ...key, scopes: parseScopes(key.scopes) });
  });

  // The administrator of the request's tenant (ADR 0046): every handler below
  // reads, mints and revokes in the request's tenant only, so a tenant admin
  // reaches neither another tenant's keys nor the root tenant's (instance) keys.
  // No resolved tenant is not the root one: there, only the instance gate.
  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, (uid) =>
      getCurrentDomainOrNull() === null ? requireInstanceAdmin(uid) : isTenantAdmin(uid),
    );
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // GET / — List API keys
  app.get('/', async (c) => {
    const { page = '1', limit = '50' } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 200);
    const keys = await db
      .selectFrom('zv_api_keys')
      .select([
        'id',
        'name',
        'key_prefix',
        'scopes',
        'rate_limit',
        'expires_at',
        'last_used_at',
        'created_at',
        // Surfaced so an operator can SEE which keys ignore row-level policies.
        // It defaulted to on for every key and was invisible — a policy that
        // reads "users see only their own records" quietly did not apply to
        // integrations, and nothing in the UI said so.
        'rls_bypass',
        // Same argument as `rls_bypass` directly above: a key bound to the root
        // tenant is exempted from tenant scoping on purpose — that exemption is
        // what keeps single-tenant installs and pre-tenancy keys working — and
        // the listing did not say which keys had it.
        //
        // The normal way to create a key produces exactly those: an
        // administrator not standing in a tenant context. Measured, a key made
        // that way reads `alpha` AND `beta`, while a key created under
        // `x-tenant-slug: alpha` reads alpha and gets nothing from beta. The
        // binding works; nobody could see it.
        'tenant_id',
        // Issued by its owner at /api/me/api-keys rather than by an administrator.
        'member_issued',
      ])
      // Whether the key authenticates, by the door's own rule: a key whose
      // creator was deleted, barred or left the tenant read `is_active: true`.
      .select((eb) => apiKeyUsable(eb).as('is_active'))
      .where('tenant_id', '=', getCurrentDomain())
      .orderBy('created_at', 'desc')
      .limit(parsedLimit)
      .offset(offset)
      .execute();
    // The Studio pages by this. Without it the page count was the length of the
    // page just fetched, so a tenant with more keys than one page never saw a
    // second one.
    const counted = await db
      .selectFrom('zv_api_keys')
      .select((eb) => eb.fn.count('id').as('count'))
      .where('tenant_id', '=', getCurrentDomain())
      .executeTakeFirst();
    // A boolean rather than leaving an operator to recognise a UUID. This is
    // the fact they need — "this key is not confined to one tenant" — and
    // asking them to memorise the root tenant's id to learn it is the kind of
    // small hostility that adds up.
    return c.json({
      api_keys: keys.map((k) => ({
        ...k,
        // `scopes` is JSONB and this driver hands it back as a STRING, not a
        // parsed array. Callers then run `.map` on it and get "e.map is not a
        // function" — which is exactly what the Studio did the moment a key
        // existed. Parsed once here rather than in every caller; an array passes
        // through untouched, and an unparseable value becomes an empty scope
        // list rather than an exception, because one malformed row must not take
        // the whole listing down with it.
        scopes: parseScopes(k.scopes),
        is_instance_wide: k.tenant_id === DEFAULT_TENANT_ID,
      })),
      total: Number(counted?.count ?? 0),
    });
  });

  // POST / — Create API key
  app.post(
    '/',
    zValidator(
      'json',
      z.object({
        name: z.string().min(1),
        scopes: z
          .array(
            z.object({
              collection: z.string(),
              actions: z.array(z.string()),
            }),
          )
          .default([]),
        // The key's own limit, requests per hour; null = none. Counted next to
        // the tier's and god's `apikey:<id>` override, so it only tightens.
        rate_limit: z.number().int().min(1).max(1_000_000).nullable().default(null),
        expires_at: z.string().optional(),
        /**
         * Exempt this key from row-level security.
         *
         * This defaulted to TRUE, so the ordinary way of creating an API key —
         * a name and some scopes — produced a credential that row policies did
         * not apply to. The reason given was that it matched the behaviour keys
         * already had, which is a fair thing to preserve for keys that already
         * existed and a poor thing to hand to every new one: the person
         * clicking "create key" is not told they are opting out of the
         * collection's row policies, and nothing in the UI says so afterwards.
         *
         * Defaults to false now. The cost is real and worth stating: a key
         * against a collection whose policies are identity-based (`user_id`,
         * `owner`) matches no rows, because a machine credential has no
         * identity for the policy to compare against — so such a key returns an
         * empty list rather than an error. Set `rls_bypass: true` explicitly
         * for those, which is the case the flag exists for.
         */
        rls_bypass: z.boolean().default(false),
      }),
    ),
    async (c) => {
      const user = c.get('user') as RequestUser;
      const { name, scopes, rate_limit, expires_at, rls_bypass } = c.req.valid('json');

      const minted = await mintApiKey(c, auth, db, user.id, {
        name,
        scopes,
        rate_limit,
        rls_bypass,
        expires_at: expires_at ? new Date(expires_at) : null,
        member_issued: false,
      });

      await auditLog(db, {
        type: 'api_key.created',
        userId: user.id,
        resourceId: minted.id,
        resourceType: 'api_key',
        metadata: { name, scopes },
      });
      return c.json(minted);
    },
  );

  // DELETE /:id — Revoke API key
  app.delete('/:id', async (c) => {
    const keyId = c.req.param('id');
    // What the UPDATE actually matched decides the answer.
    //
    // This returned `{ success: true }` unconditionally. An id that does not
    // exist, or one belonging to another firm — the tenant predicate below is
    // deliberate and stays — answered "done" while the key stayed live. On a
    // REVOCATION that is the dangerous direction to be wrong in: an
    // administrator who believes a leaked credential is dead stops looking for
    // it. Measured before the change: revoking a random UUID answered 200.
    //
    // The audit entry moved below the check for the same reason. A trail of
    // revocations that did not happen is worse than a gap, because it is read as
    // evidence.
    const revoked = await db
      .updateTable('zv_api_keys')
      .set({ is_active: false })
      .where('id', '=', keyId)
      .where('tenant_id', '=', getCurrentDomain())
      .executeTakeFirst();

    if (!revoked.numUpdatedRows) {
      return c.json({ error: 'API key not found' }, 404);
    }
    // Sockets the key opened stay open until swept — see `stillAuthenticated`.
    revalidatePrincipalsEverywhere();

    const user = c.get('user') as RequestUser;
    await auditLog(db, {
      type: 'api_key.revoked',
      userId: user?.id,
      resourceId: keyId,
      resourceType: 'api_key',
    });
    return c.json({ success: true });
  });

  // Per-key limits are rate-limit configuration: god only, like
  // /api/admin/rate-limits (owner decision 2026-10-05).
  app.use('/:id/rate-limit', async (c, next) => {
    const user = c.get('user') as RequestUser;
    if (!(await isGodUser(user.id))) return c.json({ error: 'Forbidden' }, 403);
    await next();
  });

  // PUT /:id/rate-limit — Set per-key rate limit override
  app.put(
    '/:id/rate-limit',
    zValidator(
      'json',
      z.object({
        window_ms: z.number().int().min(1000).max(3_600_000),
        max_requests: z.number().int().min(1).max(100_000),
      }),
    ),
    async (c) => {
      const { id } = c.req.param();
      const { window_ms, max_requests } = c.req.valid('json');

      // Verify API key exists
      const key = await db
        .selectFrom('zv_api_keys')
        .select(['id', 'member_issued'])
        .where('id', '=', id)
        .where('tenant_id', '=', getCurrentDomain())
        .executeTakeFirst();
      if (!key) return c.json({ error: 'API key not found' }, 404);
      // A member's key spends its member's bucket (`rateLimitCaller`), so an
      // `apikey:<id>` override would never be read: refused, not stored as a
      // limit that looks applied (ADR 0010 amendment 4).
      if (key.member_issued) {
        return c.json(
          {
            error: "A member's key spends its member's rate limit; it takes no per-key override",
            code: 'member_api_key_rate_limit',
          },
          409,
        );
      }

      const keyPrefix = `apikey:${id}`;
      // Instance-wide, so the request role reads it and the engine's own writes
      // it (`ensureRlsEnforcementRole`); the key check above scopes the row.
      await asEngineRole(db, () =>
        db
          .insertInto('zv_rate_limit_configs')
          .values({
            key_prefix: keyPrefix,
            window_ms,
            max_requests,
            description: `Per-key override for ${id}`,
          })
          // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
          .onConflict((oc: any) =>
            oc
              .column('key_prefix')
              .doUpdateSet({ window_ms, max_requests, updated_at: new Date() }),
          )
          .execute(),
      );

      invalidateRateLimitCache(keyPrefix);

      const user = c.get('user') as RequestUser;
      await auditLog(db, {
        type: 'api_key.rate_limit_set',
        userId: user?.id,
        resourceId: id,
        resourceType: 'api_key',
        metadata: { window_ms, max_requests },
      });
      return c.json({ success: true, key_prefix: keyPrefix, window_ms, max_requests });
    },
  );

  // DELETE /:id/rate-limit — Remove per-key rate limit override (falls back to tier default)
  app.delete('/:id/rate-limit', async (c) => {
    // zv_rate_limit_configs is instance-wide: without this, a tenant admin
    // removed another tenant's key override by id. Same check as PUT.
    const key = await db
      .selectFrom('zv_api_keys')
      .select('id')
      .where('id', '=', c.req.param('id'))
      .where('tenant_id', '=', getCurrentDomain())
      .executeTakeFirst();
    if (!key) return c.json({ error: 'API key not found' }, 404);
    const keyPrefix = `apikey:${key.id}`;
    await asEngineRole(db, () =>
      db.deleteFrom('zv_rate_limit_configs').where('key_prefix', '=', keyPrefix).execute(),
    );
    invalidateRateLimitCache(keyPrefix);

    const user = c.get('user') as RequestUser;
    await auditLog(db, {
      type: 'api_key.rate_limit_removed',
      userId: user?.id,
      resourceId: c.req.param('id'),
      resourceType: 'api_key',
    });
    return c.json({ success: true });
  });

  return app;
}

/** `zv_settings` key: members may issue their own keys at /api/me/api-keys. Off unless set. */
const MEMBER_API_KEYS_SETTING = 'member_api_keys';
/** Active keys one member may hold in one tenant. */
const MEMBER_KEY_CAP = 10;
const MEMBER_KEY_MAX_MS = 365 * 24 * 3_600_000;

async function memberApiKeysEnabled(db: Database): Promise<boolean> {
  const row = await db
    .selectFrom('zv_settings')
    .select('value')
    .where('key', '=', MEMBER_API_KEYS_SETTING)
    .executeTakeFirst();
  return row?.value === true || row?.value === 'true';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A member's own keys, mounted at /api/me/api-keys (ADR 0010): `created_by` is
 * the caller, issued in the acting tenant. Not configuration, so neither the
 * config window nor the console host applies; a key never exceeds its issuer
 * (`validateApiKey`), so it grants nothing the member lacks.
 */
export function memberApiKeysRoutes(db: Database, auth: SessionSource): Hono {
  const app = new Hono();

  // A session, never a key: a key does not mint, list or revoke keys.
  app.use('*', async (c, next) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    // Off stops issuing only: a member can still list and revoke what they hold.
    if (c.req.method === 'POST' && !(await memberApiKeysEnabled(db))) {
      return c.json(
        { error: 'Members cannot issue API keys on this instance', code: 'member_api_keys_off' },
        403,
      );
    }
    c.set('user', session.user);
    await next();
  });

  app.get('/', async (c) => {
    const { page = '1', limit = '50' } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 200);
    const keys = await db
      .selectFrom('zv_api_keys')
      .select([
        'id',
        'name',
        'key_prefix',
        'scopes',
        'expires_at',
        'last_used_at',
        'created_at',
        'rls_bypass',
        'tenant_id',
      ])
      .select((eb) => apiKeyUsable(eb).as('is_active'))
      .where('created_by', '=', c.get('user').id)
      .where('tenant_id', '=', getCurrentDomain())
      .orderBy('created_at', 'desc')
      .limit(parsedLimit)
      .offset(offset)
      .execute();
    return c.json({ api_keys: keys.map((k) => ({ ...k, scopes: parseScopes(k.scopes) })) });
  });

  app.post(
    '/',
    zValidator(
      'json',
      z.object({
        name: z.string().min(1).max(200),
        // Explicit: a key with no scope is a key nobody thought about.
        scopes: z
          .array(
            z.object({
              collection: z.string().min(1),
              actions: z.array(z.string().min(1)).min(1),
            }),
          )
          .min(1),
        expires_at: z.string(),
        rls_bypass: z.boolean().default(false),
      }),
    ),
    async (c) => {
      const userId = c.get('user').id;
      const { name, scopes, expires_at, rls_bypass } = c.req.valid('json');

      const expires = new Date(expires_at);
      const ms = expires.getTime() - Date.now();
      if (Number.isNaN(ms) || ms <= 0 || ms > MEMBER_KEY_MAX_MS) {
        return c.json({ error: 'expires_at must be in the future and at most one year out' }, 400);
      }
      const refused = memberKeyScopeRefusal(scopes);
      if (refused) return c.json({ error: refused }, 400);
      // Re-checked at every use too (`validateApiKey`); refused here so a member
      // is not handed an exemption that silently does nothing.
      if (rls_bypass && !(await checkPermission(userId, 'data', 'view_all'))) {
        return c.json({ error: 'rls_bypass needs data:view_all' }, 403);
      }

      // The cap is counted in the request transaction under a per-member lock,
      // so concurrent creates queue here instead of all reading nine.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`zveltio:member-api-keys:${userId}`}))`.execute(
        db,
      );
      const held = await db
        .selectFrom('zv_api_keys')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('created_by', '=', userId)
        .where('tenant_id', '=', getCurrentDomain())
        .where('member_issued', '=', true)
        .where('is_active', '=', true)
        .where('expires_at', '>', new Date())
        .executeTakeFirstOrThrow();
      if (Number(held.n) >= MEMBER_KEY_CAP) {
        return c.json(
          {
            error: `At most ${MEMBER_KEY_CAP} active keys; revoke one first`,
            code: 'api_key_limit',
          },
          409,
        );
      }

      // Last before the write: a refusal above must not spend the token.
      const stepUp = await requireStepUp(c, 'api_key.create');
      if (stepUp instanceof Response) return stepUp;

      const minted = await mintApiKey(c, auth, db, userId, {
        name,
        scopes,
        rate_limit: null,
        rls_bypass,
        expires_at: expires,
        member_issued: true,
      });
      await auditLog(db, {
        type: 'api_key.created',
        userId,
        resourceId: minted.id,
        resourceType: 'api_key',
        metadata: { name, scopes, member_issued: true, tenant_id: minted.tenant_id },
      });
      return c.json(minted);
    },
  );

  app.delete('/:id', async (c) => {
    const userId = c.get('user').id;
    const keyId = c.req.param('id');
    // Not a uuid is not a key; asked anyway it aborts the request transaction (22P02).
    if (!UUID_RE.test(keyId)) return c.json({ error: 'API key not found' }, 404);
    const revoked = await db
      .updateTable('zv_api_keys')
      .set({ is_active: false })
      .where('id', '=', keyId)
      .where('created_by', '=', userId)
      .where('tenant_id', '=', getCurrentDomain())
      .where('is_active', '=', true)
      .executeTakeFirst();
    // Another member's key, an unknown one and one already revoked look the same.
    if (!revoked.numUpdatedRows) return c.json({ error: 'API key not found' }, 404);
    revalidatePrincipalsEverywhere();
    await auditLog(db, {
      type: 'api_key.revoked',
      userId,
      resourceId: keyId,
      resourceType: 'api_key',
      metadata: { tenant_id: getCurrentDomain() },
    });
    return c.json({ success: true });
  });

  return app;
}
