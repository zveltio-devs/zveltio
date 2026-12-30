import { Hono } from 'hono';
import { sql } from 'kysely';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';

// Extend Hono's ContextVariableMap so c.set/c.get('adminUser') pass type-checking.
declare module 'hono' {
  interface ContextVariableMap {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    adminUser: any;
  }
}
import type { Database } from '../db/index.js';
import { sqlState } from '../db/bun-sql-quirks.js';
import {
  checkPermission,
  getEnforcer,
  getUserRoles,
  grantMemberRole,
  invalidateAllPermissionCaches,
  invalidateUserPermCache,
  isApiKeySubject,
  isDefaultGrant,
  requireInstanceAdmin,
  revokeDefaultGrant,
} from '../lib/tenancy/index.js';
import { auditLog } from '../lib/audit.js';
import { modeValue } from '../lib/operational-modes.js';
import { asEngineRole } from '../lib/role-window.js';
import {
  type ClearedFactors,
  clearUserFactors,
  forgetDevices,
  revokeUserSessions,
} from '../lib/users.js';
import { storedEmail } from '../lib/auth-email.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { clientIpForAudit } from '../lib/security/index.js';
import { guardAdmin } from '../lib/admin-guard.js';

/** Casbin holds nothing for a key (`checkPermission`); its grant is its scopes. */
const KEY_SUBJECT = {
  error: 'An API key is not a Casbin subject: its access is its scopes AND its issuer’s',
};

/**
 * The settings key recording that a recovery token has been spent.
 *
 * `RECOVERY_TOKEN` is an environment variable, so the endpoint cannot unset it
 * after use — the process would have to rewrite its own configuration. What it
 * can do is remember the hash of the token it honoured, and refuse that exact
 * value from then on. The operator rotates the variable to get another use,
 * which is the property "one-time" is actually reaching for: a token that
 * leaked out of a deployment manifest or a shell history cannot be replayed.
 */
const RECOVERY_USED_KEY = 'security.recovery_token_used';

/** SHA-256 of the token, so a database reader cannot replay what they find. */
async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Compare in constant time.
 *
 * `a !== b` returns as soon as two bytes differ, which leaks the length of the
 * matching prefix. Over a network that is a hard signal to exploit, but this
 * particular secret grants the god role and the fix costs one function call.
 */
function secretsMatch(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i]! ^ bb[i]!;
  return diff === 0;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function permissionsRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // POST /bootstrap — Emergency endpoint: promote a user to god role.
  // Requires RECOVERY_TOKEN env var (min 32 chars). Disabled when not set.
  // Usage: curl -X POST /api/permissions/bootstrap \
  //   -H "Authorization: Bearer <RECOVERY_TOKEN>" \
  //   -d '{"email":"admin@example.com"}'
  // Add "clear_factors": true to also remove that account's passkeys and TOTP.
  //
  // Rate limited here rather than in routes/index.ts so the guard travels with
  // the route: this is the one endpoint on the instance that hands out the god
  // role without a session, and a limiter mounted somewhere else is a limiter
  // that a later refactor can leave behind.
  app.use(
    '/bootstrap',
    rateLimit({
      // Its own bucket. A limiter shared with other pre-auth surfaces means an
      // unrelated burst elsewhere locks recovery out — and recovery is what an
      // operator reaches for when everything else has already gone wrong.
      keyPrefix: 'recovery-bootstrap',
      max: 5,
      windowMs: 15 * 60_000,
      message: 'Too many recovery attempts. Wait 15 minutes.',
    }),
  );

  app.post('/bootstrap', async (c) => {
    // The same identification the limiter does, including the TRUSTED_PROXY
    // handling that decides whether a forwarded header may be believed at all.
    // It used to be "best-effort attribution" reading the header directly, which
    // on the one endpoint whose refusals ARE the attack meant the attacker wrote
    // the address in their own record.
    const ip = clientIpForAudit(c);

    /** Every refusal is logged. A failed attempt here is the attack, not noise. */
    const refuse = async (reason: string, status: 401 | 403 | 404 | 409, detail?: string) => {
      await auditLog(db, {
        type: 'permission.granted',
        resourceType: 'recovery_bootstrap',
        metadata: { outcome: 'refused', reason, ip },
      }).catch((err: Error) => {
        console.error('[permissions] audit write failed on recovery refusal:', err.message);
      });
      return c.json({ error: detail ?? reason }, status);
    };

    const recoveryToken = modeValue('RECOVERY_TOKEN');
    if (!recoveryToken || recoveryToken.length < 32) {
      return refuse(
        'recovery_disabled',
        403,
        'Recovery mode is not enabled. Set RECOVERY_TOKEN (min 32 chars) to use this endpoint.',
      );
    }
    const provided = c.req.header('Authorization')?.replace('Bearer ', '');
    if (!provided || !secretsMatch(provided, recoveryToken)) {
      return refuse('invalid_token', 401, 'Invalid recovery token');
    }

    // Spent tokens stay spent. Checked after the token matches, so an attacker
    // cannot learn from the response whether a recovery has ever been performed.
    const fingerprint = await tokenFingerprint(recoveryToken);
    const spent = await db
      .selectFrom('zv_settings')
      .select(['value'])
      .where('key', '=', RECOVERY_USED_KEY)
      .executeTakeFirst();
    const spentFingerprints = Array.isArray(spent?.value) ? (spent.value as string[]) : [];
    if (spentFingerprints.includes(fingerprint)) {
      return refuse(
        'token_already_used',
        409,
        'This recovery token has already been used. Rotate RECOVERY_TOKEN to perform another recovery.',
      );
    }
    const body = await c.req.json().catch(() => ({}));
    const email = body?.email;
    if (!email || typeof email !== 'string') {
      return c.json({ error: 'email is required' }, 400);
    }
    // A god who lost every passkey and TOTP device can no longer step up
    // (lib/step-up.ts), so cannot change an extension. Recovery may clear them;
    // the god then enrolls again, the first factor behind the password.
    const clearFactors = body?.clear_factors === true;
    // The grant, the spending of the token, and the record of both.
    //
    // The note below says a failed token-spend must not be swallowed, because a
    // token that silently stays live is the finding this endpoint exists to
    // close. Without a transaction that is still exactly what happens: the
    // promotion to `god` is already committed, the spend fails, and the
    // recovery token remains usable by whoever holds it — on the single most
    // privileged action the instance can perform.
    //
    // `refuse(...)` for an unknown email is safe to return from inside: it runs
    // before any write in this transaction.
    const grantAndSpend = () =>
      db.transaction().execute(async (trx) => {
        const account = await storedEmail(trx, email);
        // Recovery TRANSFERS the role; it does not add a second holder.
        //
        // There is exactly one god on an instance, and since migration 008 the
        // database refuses a second — so without this the recovery flow, which
        // exists for the case where nobody can get in, would itself be refused
        // by the invariant it is trying to restore. Standing the previous holder
        // down is what recovery means: whoever holds a valid, unspent, rotated
        // token takes the role over, and the audit row below records it.
        // The ids are RETURNED because their caches have to be cleared too.
        //
        // Without that, a demoted god keeps full power for as long as the cache
        // says so — up to five minutes in Valkey, five seconds in process. The
        // whole point of recovery is that the previous holder has lost control;
        // leaving their `god:<id> = true` behind hands it back for the window.
        // `asEngineRole` is a no-op here: /bootstrap is in tenantMiddleware's
        // skip list, so `trx` is a pool transaction on the engine's login. It
        // stays so the writes keep that role if the route ever moves behind it.
        const { demoted, granted } = await asEngineRole(trx, async () => ({
          demoted: await trx
            .updateTable('user')
            .set({ role: 'member' })
            .where('role', '=', 'god')
            .where('email', '!=', account)
            .returning(['id'])
            .execute(),
          granted: await trx
            .updateTable('user')
            // Their address counts as confirmed (ADR 0087, amendment 2026-12-29).
            .set({ role: 'god', emailVerified: true })
            .where('email', '=', account)
            .returning(['id', 'email', 'role'])
            .executeTakeFirst(),
        }));
        if (!granted) return null;

        let clearedFactors: ClearedFactors | undefined;
        if (clearFactors) {
          clearedFactors = await clearUserFactors(trx, granted.id);
          // Factors are cleared because a device was lost or stolen; a session
          // still open on it would keep the god role this recovery hands back.
          // Inside the transaction, so a failed revocation undoes the recovery.
          await revokeUserSessions(trx, granted.id);
          await auditLog(trx, {
            type: 'auth.factor_changed',
            userId: granted.id,
            resourceId: granted.id,
            resourceType: 'auth_factor',
            metadata: {
              change: 'recovery.cleared',
              confirmed_by: 'recovery_token',
              ...clearedFactors,
              sessions_revoked: true,
              ip,
            },
          });
        }

        // Spend the token before reporting success. If this write fails the grant
        // has already happened, so it must not be swallowed: a token that silently
        // stays live is the finding this is here to close.
        // `::text::jsonb`, for the reason spelled out in lib/audit.ts: a bare
        // `::jsonb` on an already-jsonb parameter stores the array as a jsonb
        // STRING, and `Array.isArray()` on the way back is then false — which would
        // silently make the token reusable, i.e. exactly the finding this closes.
        const spentJson = JSON.stringify([...spentFingerprints, fingerprint]);
        await sql`
      INSERT INTO zv_settings (key, value, description)
      VALUES (
        ${RECOVERY_USED_KEY},
        ${spentJson}::text::jsonb,
        'SHA-256 of every RECOVERY_TOKEN that has been used. Rotate to re-enable.'
      )
      ON CONFLICT (key) DO UPDATE SET value = ${spentJson}::text::jsonb, updated_at = NOW()
    `.execute(trx);

        // The grant itself. This endpoint promoted a user to god and wrote nothing
        // anywhere — the single most privileged action the instance can perform was
        // the one action with no record of who did it or when.
        // No `.catch` here any more. Inside a transaction a swallowed statement
        // error contains nothing — Postgres refuses everything after it — and a
        // `god` grant with no audit row is precisely the gap the comment above
        // describes as the finding this endpoint closes.
        await auditLog(trx, {
          type: 'permission.granted',
          userId: granted.id,
          resourceId: granted.id,
          resourceType: 'recovery_bootstrap',
          metadata: {
            outcome: 'granted',
            role: 'god',
            ip,
            ...(clearedFactors ? { cleared_factors: clearedFactors } : {}),
          },
        });
        return { granted, demotedIds: demoted.map((d) => d.id) };
      });
    const outcome = await grantAndSpend();
    const result = outcome?.granted ?? null;
    if (!result) return refuse('user_not_found', 404, `No user found with email: ${email}`);

    // `invalidateUserPermCache`, not `invalidateGodCache`: only the former
    // sweeps sockets and reaches the other instances; with the latter no
    // replica heard of the change at all. Both run after `grantAndSpend` has
    // committed — this route opens its own pool transaction, not a request one.
    // The demoted holders first: leaving their cached `god = true` behind hands
    // the role back for the length of the TTL, which is the opposite of what a
    // recovery is for.
    for (const id of outcome?.demotedIds ?? []) {
      // A demoted god is a member, and `member` lives in Casbin only.
      await grantMemberRole(id).catch((err: Error) => {
        console.error('[permissions] member grant failed for a demoted god:', err.message);
      });
      await invalidateUserPermCache(id).catch((err: Error) => {
        console.error('[permissions] cache invalidation failed for a demoted god:', err.message);
      });
    }
    await invalidateUserPermCache(result.id).catch((err: Error) => {
      // Cache invalidation failure on a privilege grant is HIGH-IMPACT:
      // the new god role won't be visible until the cache TTL expires.
      // Logging is the minimum — operator may need to bounce the cache.
      console.error('[permissions] cache invalidation failed after role grant:', err.message);
    });
    // Again after the commit: the sockets the in-transaction revocation asked to
    // re-check could still see the uncommitted sessions, and a sign-in that
    // landed in between would otherwise keep its session.
    if (clearFactors) {
      await revokeUserSessions(db, result.id).catch((err: Error) => {
        console.error('[permissions] post-commit session revocation failed:', err.message);
      });
      await forgetDevices(db, result.id).catch((err: Error) => {
        console.error('[permissions] post-commit removal of push devices failed:', err.message);
      });
    }
    return c.json({
      success: true,
      user: { id: result.id, email: result.email, role: result.role },
    });
  });

  // Order carries meaning: Hono applies a middleware only to routes registered
  // AFTER it, so /bootstrap above stays reachable without a session (it is the
  // recovery path when no admin can sign in). Moving this gate above it, or
  // registering a route above it, changes who can call that route.
  // Store admin user in context so handlers can access it for audit logging.
  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;
    c.set('adminUser', user);
    await next();
  });

  // GET / — List all policies
  app.get('/', async (c) => {
    const policies = await db
      .selectFrom('zvd_permissions')
      .selectAll()
      .orderBy('ptype')
      .orderBy('v0')
      .execute();
    return c.json({ policies });
  });

  // GET /roles/:userId — Get roles for a user
  app.get('/roles/:userId', async (c) => {
    const roles = await getUserRoles(c.req.param('userId'));
    return c.json({ roles });
  });

  // POST /roles — Assign role to user
  app.post(
    '/roles',
    zValidator(
      'json',
      z.object({
        userId: z.string(),
        role: z.string(),
      }),
    ),
    async (c) => {
      const { userId, role } = c.req.valid('json');
      // `god` is an instance attribute in `"user".role`, not a Casbin role: a
      // `g` row would outlive the column (a `god` row kept every `p god` grant
      // after a demotion, while the bypass itself was gone). `member` is a
      // Casbin role like any other.
      if (role === 'god') {
        return c.json({ error: `"${role}" is set by PATCH /api/users/:id, not as a role` }, 422);
      }
      if (isApiKeySubject(userId)) return c.json(KEY_SUBJECT, 422);
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const admin = c.get('adminUser') as any;
      const e = await getEnforcer();
      await e.addRoleForUser(userId, role, '*');
      await invalidateUserPermCache(userId);
      // F2 FIX: Audit trail for role assignment.
      auditLog(db, {
        type: 'user.role_changed',
        tenantId: null,
        userId: admin?.id,
        resourceId: userId,
        resourceType: 'user',
        metadata: { action: 'role_assigned', role },
      }).catch((err: Error) => {
        // Permission/role audit must survive — if it fails, the auditor
        // loses traceability for a privilege change. Log loudly.
        console.error('[permissions] audit log failed:', err.message);
      });
      return c.json({ success: true, userId, role });
    },
  );

  // DELETE /roles — Remove role from user
  app.delete(
    '/roles',
    zValidator(
      'json',
      z.object({
        userId: z.string(),
        role: z.string(),
      }),
    ),
    async (c) => {
      const { userId, role } = c.req.valid('json');
      // Every account holds `member` (a trigger writes it, migration 059). Taking
      // it away does not narrow anyone: rules keyed on `member` RESTRICT members,
      // and an account without the row is out from under all of them.
      if (role === 'member') {
        return c.json({ error: '"member" is every account\'s baseline role and stays' }, 422);
      }
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const admin = c.get('adminUser') as any;
      const e = await getEnforcer();
      await e.deleteRoleForUser(userId, role, '*');
      await invalidateUserPermCache(userId);
      // F2 FIX: Audit trail for role removal.
      auditLog(db, {
        type: 'user.role_changed',
        tenantId: null,
        userId: admin?.id,
        resourceId: userId,
        resourceType: 'user',
        metadata: { action: 'role_removed', role },
      }).catch((err: Error) => {
        // Permission/role audit must survive — if it fails, the auditor
        // loses traceability for a privilege change. Log loudly.
        console.error('[permissions] audit log failed:', err.message);
      });
      return c.json({ success: true });
    },
  );

  /**
   * Runs a rule write; a 422 when the database refuses it because `resource`
   * names no object (migration 116), which the global handler would answer 500.
   * The write is on the pool, not the request transaction, so nothing aborts.
   */
  const noSuchObject = async (resource: string, write: () => Promise<unknown>) => {
    try {
      await write();
      return null;
    } catch (err) {
      if (sqlState(err) !== '23503') throw err;
      return Response.json(
        {
          error: `${resource} is not *, an engine object, a registered extension or an existing collection`,
        },
        { status: 422 },
      );
    }
  };

  // POST /policies — Add a policy
  app.post(
    '/policies',
    zValidator(
      'json',
      z.object({
        subject: z.string(),
        resource: z.string(),
        action: z.string(),
      }),
    ),
    async (c) => {
      const { subject, resource, action } = c.req.valid('json');
      if (isApiKeySubject(subject)) return c.json(KEY_SUBJECT, 422);
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const admin = c.get('adminUser') as any;
      const e = await getEnforcer();
      const refused = await noSuchObject(resource, () =>
        e.addPolicy(subject, '*', resource, action),
      );
      if (refused) return refused;
      await invalidateAllPermissionCaches();
      // F2 FIX: Audit trail for policy creation.
      auditLog(db, {
        type: 'permission.granted',
        tenantId: null,
        userId: admin?.id,
        resourceType: 'policy',
        metadata: { subject, resource, effect: action },
      }).catch((err: Error) => {
        // Permission/role audit must survive — if it fails, the auditor
        // loses traceability for a privilege change. Log loudly.
        console.error('[permissions] audit log failed:', err.message);
      });
      return c.json({ success: true });
    },
  );

  // DELETE /policies — Remove a policy
  app.delete(
    '/policies',
    zValidator(
      'json',
      z.object({
        subject: z.string(),
        resource: z.string(),
        action: z.string(),
      }),
    ),
    async (c) => {
      const { subject, resource, action } = c.req.valid('json');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const admin = c.get('adminUser') as any;
      // A default grant absent here (not written yet) is still revoked, as a
      // schema apply revokes it: removing no rule records nothing.
      if (isDefaultGrant(subject, resource, action)) {
        const refused = await noSuchObject(resource, () =>
          revokeDefaultGrant(subject, resource, action),
        );
        if (refused) return refused;
      } else {
        await (await getEnforcer()).removePolicy(subject, '*', resource, action);
      }
      await invalidateAllPermissionCaches();
      // F2 FIX: Audit trail for policy removal.
      auditLog(db, {
        type: 'permission.revoked',
        tenantId: null,
        userId: admin?.id,
        resourceType: 'policy',
        metadata: { subject, resource, effect: action },
      }).catch((err: Error) => {
        // Permission/role audit must survive — if it fails, the auditor
        // loses traceability for a privilege change. Log loudly.
        console.error('[permissions] audit log failed:', err.message);
      });
      return c.json({ success: true });
    },
  );

  // POST /cache/invalidate — Manual cache invalidation
  app.post('/cache/invalidate', async (c) => {
    await invalidateAllPermissionCaches({ shared: true });
    return c.json({ success: true, message: 'Permission cache invalidated' });
  });

  return app;
}
