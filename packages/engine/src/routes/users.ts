import { type Context, Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import {
  getUserRoles,
  getEnforcer,
  grantMemberRole,
  invalidateUserPermCache,
  getCurrentDomain,
  isGodUser,
  onAfterCommit,
  requireInstanceAdmin,
} from '../lib/tenancy/index.js';
import { auditLog } from '../lib/audit.js';
import {
  banUser,
  deleteUser,
  ProtectedUserError,
  resetUserFactors,
  setUserActive,
} from '../lib/users.js';
import { importableHash, importUsers } from '../lib/identity.js';
import { writeRateLimit } from '../middleware/rate-limit.js';
import { asEngineRole } from '../lib/role-window.js';
import { sql } from 'kysely';
import { escapeLike, foldAccents, foldAccentsSql } from '../db/dynamic.js';
import { guardAdmin } from '../lib/admin-guard.js';
import { siteIdentity } from '../lib/site-identity.js';
import { mailFactorChange, mailInBackground, sendAccountMail } from '../lib/account-mail.js';
import { accountHolds, markConfirmed } from '../lib/address-proof.js';
import { MAIL_LANGUAGES } from '../lib/account-mail-texts.js';
import { isEmailConfigured } from '../lib/email.js';
import { clientIpForAudit, newInvitationToken } from '../lib/security/index.js';
import { requireStepUp } from '../lib/step-up.js';
import { paging } from '../lib/utils.js';

export function usersRoutes(
  db: Database,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  auth: any,
  /**
   * The raw pool, for revoking a user's sessions once the request's tenant
   * transaction has committed (`revokeThroughCommit`). Requests run as
   * `zveltio_rls`, which has had no grants on `session` since migration 044 —
   * reading a bearer token from a tenant-scoped request is what C-14 and C-10
   * did, and that stays closed. Session revocation is a platform operation.
   */
  poolDb: Database = db,
): Hono {
  const app = new Hono();

  // requireInstanceAdmin, NOT checkPermission(uid,'admin','*'): the tenant_admin
  // policy is ('*','*','*'), so obj='admin' matches and any delegated tenant
  // admin passed the weak check. From here they could PATCH their own row to
  // role='admin', which addRoleForUser grants in domain '*' — and the domain
  // matcher treats '*' as matching every domain, including the root tenant. That
  // is a complete escalation from tenant admin to instance owner: SQL editor,
  // Casbin policies, API keys, and deleting the god account.
  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // GET / — List all users
  app.get('/', async (c) => {
    const { page = '1', limit = '20', search } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 20, 200);

    // One filtered base for the page and its total: the count used to read the
    // whole table, so a search reported every user as a match and the pager
    // offered pages of nothing.
    let base = db.selectFrom('user');
    if (search) {
      // A name is found without its accents; an address is matched as it is.
      const byName = `%${escapeLike(foldAccents(search))}%`;
      const safeSearch = `%${escapeLike(search)}%`;
      base = base.where((eb) =>
        eb.or([
          eb('name', 'ilike', safeSearch),
          sql<boolean>`${sql.raw(foldAccentsSql('name'))} ILIKE ${byName}`,
          eb('email', 'ilike', safeSearch),
        ]),
      );
    }

    const [users, total] = await Promise.all([
      base.selectAll().orderBy('createdAt', 'desc').offset(offset).limit(parsedLimit).execute(),
      base.select((eb) => eb.fn.count('id').as('count')).executeTakeFirst(),
    ]);

    // Batch-fetch all roles in one Casbin call — avoids N+1 queries
    const e = await getEnforcer();
    const usersWithRoles = await Promise.all(
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      users.map(async (u: any) => {
        // getRolesForUser is a single Casbin in-memory lookup (no DB round-trip)
        // Casbin alone: `u.role` is the god attribute, not a role.
        const roles = await e.getRolesForUser(u.id).catch(() => [] as string[]);
        return { ...u, roles };
      }),
    );

    return c.json({
      users: usersWithRoles,
      pagination: {
        total: Number(total?.count ?? 0),
        page: parseInt(page),
        limit: parsedLimit,
      },
    });
  });

  // GET /:id — Get user by ID
  app.get('/:id', async (c) => {
    const user = await db
      .selectFrom('user')
      .selectAll()
      .where('id', '=', c.req.param('id'))
      .executeTakeFirst();

    if (!user) return c.json({ error: 'User not found' }, 404);

    const roles = await getUserRoles(user.id);
    return c.json({ user: { ...user, roles, holds: await accountHolds(user.id) } });
  });

  // PATCH /:id — Update user (name, image, role)
  app.patch(
    '/:id',
    zValidator(
      'json',
      z.object({
        name: z.string().optional(),
        image: z.string().optional(),
        // `god` and `member` are the only global roles this database accepts.
        //
        // Migration 052 reduced them deliberately — "all other roles (admin,
        // manager, employee, client) are Casbin-only concepts" — and migrated
        // the legacy values to `member`. The route kept offering the old
        // vocabulary, so promoting anyone to `admin` or `manager` was accepted
        // by the schema, rejected by the CHECK constraint, and surfaced as a
        // 500: a server error for what is a client sending a value that has not
        // existed for months. Matching the constraint makes it a 422, which is
        // what it always was.
        role: z.enum(['god', 'member']).optional(),
      }),
    ),
    async (c) => {
      const { name, image, role } = c.req.valid('json');
      const userId = c.req.param('id');
      // The column is the god flag, so writing it is god-only, as the SQL
      // editor is (#951). This router admits any instance admin, and a
      // non-god admin of the root tenant sent { role: 'god' } for their own id
      // and became god, or { role: 'member' } for god's id and demoted it.
      if (role !== undefined && !(await isGodUser((c.get('user') as { id: string }).id))) {
        return c.json({ error: 'Only a god user may change a global role' }, 403);
      }
      // God status moves only through recovery (/api/permissions/bootstrap).
      // Promoting anyone collides with the one god seat (migration 008), and a
      // god demoting itself by mistake left the instance with no god at all.
      // Read on the request transaction: `isGodUser` misses its cache for any
      // target but the caller, and its pool read was a second connection.
      const target =
        role === undefined
          ? undefined
          : await db.selectFrom('user').select('role').where('id', '=', userId).executeTakeFirst();
      if (role !== undefined && (role === 'god') !== (target?.role === 'god')) {
        return c.json(
          { error: 'God status changes only through recovery (/api/permissions/bootstrap)' },
          409,
        );
      }
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const updates: Record<string, any> = { updatedAt: new Date() };
      if (name !== undefined) updates.name = name;
      if (image !== undefined) updates.image = image;
      if (role !== undefined) updates.role = role;

      const user = await asEngineRole(db, () =>
        db
          .updateTable('user')
          .set(updates)
          .where('id', '=', userId)
          .returningAll()
          .executeTakeFirst(),
      );

      if (!user) return c.json({ error: 'User not found' }, 404);

      if (role) {
        // `god` is the column alone (no Casbin role); a `member` holds the
        // Casbin baseline row, so a demoted god gets it back. Nothing else is
        // touched — business roles (`employee`, …) stay.
        // After the commit: the enforcer's adapter writes on the pool.
        if (role === 'member') onAfterCommit(() => grantMemberRole(userId));
        await invalidateUserPermCache(userId);
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        const admin = c.get('user') as any;
        await auditLog(db, {
          type: 'user.role_changed',
          tenantId: null,
          userId: admin?.id,
          resourceId: userId,
          resourceType: 'user',
          metadata: { new_role: role },
        });
      }

      return c.json({ user });
    },
  );

  // POST /invite — Send an email invitation (creates a pending invite token)
  app.post(
    '/invite',
    zValidator(
      'json',
      z.object({
        email: z.string().email(),
        name: z.string().optional(),
        /** What the invitation is written in, and then the account's mails. */
        language: z.enum(MAIL_LANGUAGES).optional(),
        // NOT the same `role` as the PATCH handler above, despite the name.
        //
        // That one writes `user.role`, the global column migration 052 reduced
        // to `god | member`. This one names a CASBIN role: `auth.ts` grants
        // `tenant_<role>` for the membership grades and the bare name for
        // anything else an operator has defined, and deliberately does NOT
        // write `user.role` — an earlier round fixed exactly that, because
        // assigning an invitation's role to the column made every acceptance of
        // `admin` or `manager` die on the CHECK constraint.
        //
        // Narrowing this to match the column was tried here and broke three
        // harness tests in one run: two of the three roles the product invites
        // people as stopped being invitable. Two vocabularies, one word — which
        // is the design smell the audit noted, and not something to fix by
        // quietly deleting one of them.
        role: z.enum(['admin', 'manager', 'member']).default('member'),
      }),
    ),
    async (c) => {
      const { email, name, role, language } = c.req.valid('json');
      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const adminUser = c.get('user') as any;

      // Check if user already exists — in any case, as the unique index compares.
      const existing = await db
        .selectFrom('user')
        .select('id')
        .where((eb) => eb(eb.fn('lower', ['email']), '=', email.toLowerCase()))
        .executeTakeFirst();

      if (existing) return c.json({ error: 'User already exists with this email' }, 409);

      // Generate a secure invite token (expires in 48h)
      const token = newInvitationToken();
      const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);

      // Persist invite. Migration 004 guarantees the table exists; any
      // INSERT failure here is a real DB error worth surfacing. Only the digest
      // is stored: the raw token is a credential, and lives only in the link.
      const invite = await db
        .insertInto('zv_invitations')
        .values({
          email,
          name: name || email.split('@')[0],
          role,
          token: token.stored,
          language: language ?? null,
          expires_at: expiresAt,
          invited_by: adminUser.id,
          tenant_id: getCurrentDomain(),
        })
        .returning(['id', 'tenant_id'])
        .executeTakeFirstOrThrow();

      // Send invite email if SMTP is configured
      const site = await siteIdentity(db);
      const link = (t: string) => `${site.url}/accept-invite?token=${t}`;

      let emailSent = false;
      if (isEmailConfigured()) {
        try {
          await sendAccountMail('invitation', email, { link: link(token.mailed) }, language);
          emailSent = true;
        } catch (err) {
          // The invitation exists either way — the admin can hand over invite_url.
          console.warn('[users] invite email failed:', err instanceof Error ? err.message : err);
        }
      }

      await auditLog(db, {
        type: 'user.invited',
        tenantId: invite.tenant_id,
        userId: adminUser.id,
        resourceId: invite.id,
        resourceType: 'invitation',
        metadata: { role },
      });

      return c.json(
        {
          message: emailSent ? 'Invitation sent' : 'Invitation created',
          email_sent: emailSent,
          // Opens the same invitation; unlike the mailed one it proves no mailbox.
          invite_url: link(token.shown),
          expires_at: expiresAt,
        },
        201,
      );
    },
  );

  // POST /import — accounts from another system that keep its password hashes
  // (`zveltio adopt`, ADR 0054): bcrypt or argon2, verified and rehashed to
  // argon2id at the first sign-in. All or none; at most 100 per request. No role
  // and no tenant: a field that would grant anything is refused, not ignored.
  // `banned` only takes away: a user the old system barred is created unable to
  // sign in by any method, so rows referencing them still map. `banned_until`
  // ends that ban (ADR 0066): only with `banned: true`, and only in the future —
  // a ban already over is no ban to import.
  app.post(
    '/import',
    writeRateLimit,
    zValidator(
      'json',
      z
        .object({
          users: z
            .array(
              z
                .object({
                  email: z.string().email(),
                  name: z.string().max(255).optional(),
                  email_verified: z.boolean().optional(),
                  password_hash: z
                    .string()
                    .refine(
                      importableHash,
                      'Not a bcrypt or argon2 (v19) hash a sign-in can verify',
                    )
                    .nullable()
                    .optional(),
                  banned: z.boolean().optional(),
                  banned_until: z.iso.datetime({ offset: true }).optional(),
                })
                .strict()
                .superRefine((u, ctx) => {
                  if (u.banned_until === undefined) return;
                  if (u.banned !== true) {
                    ctx.addIssue({
                      code: 'custom',
                      path: ['banned_until'],
                      message: 'banned_until needs banned: true',
                    });
                  } else if (Date.parse(u.banned_until) <= Date.now()) {
                    ctx.addIssue({
                      code: 'custom',
                      path: ['banned_until'],
                      message: 'banned_until is not in the future',
                    });
                  }
                }),
            )
            .min(1)
            .max(100),
        })
        .strict(),
    ),
    async (c) => {
      const actor = (c.get('user') as { id: string }).id;
      const input = c.req.valid('json').users;
      const rows = input.map((u) => ({
        email: u.email,
        name: u.name,
        emailVerified: u.email_verified,
        passwordHash: u.password_hash,
        banned: u.banned,
        bannedUntil: u.banned_until === undefined ? undefined : new Date(u.banned_until),
      }));
      const users = await importUsers(rows);
      // In input order. The hash is never audited, only whether one was kept.
      for (const [i, user] of users.entries()) {
        await auditLog(db, {
          type: 'user.created',
          userId: actor,
          resourceId: user.id,
          resourceType: 'user',
          metadata: {
            reason: 'users.import',
            password: input[i]!.password_hash ? 'kept' : 'none',
            ...(input[i]!.banned ? { banned: true } : {}),
            ...(rows[i]!.bannedUntil ? { banned_until: rows[i]!.bannedUntil.toISOString() } : {}),
          },
        });
      }
      return c.json({ users: users.map((u) => ({ id: u.id, email: u.email })) }, 201);
    },
  );

  // Ban and unban (ADR 0066): never god, never the caller's own account, each
  // confirmed by a step-up bound to the act and the user.
  const banTarget = async (c: Context, verb: 'ban' | 'unban') => {
    const targetId = c.req.param('id') ?? '';
    const actorId = (c.get('user') as { id: string }).id;
    const target = await db
      .selectFrom('user')
      .select(['id', 'email', 'role', 'ban_source', 'banned_until'])
      .where('id', '=', targetId)
      .executeTakeFirst();
    if (!target) return c.json({ error: 'User not found' }, 404);
    if (targetId === actorId) return c.json({ error: `You cannot ${verb} your own account` }, 403);
    if (target.role === 'god') {
      return c.json({ error: 'The instance owner (god) is never banned or unbanned' }, 403);
    }
    const confirmedBy = await requireStepUp(c, `user.${verb}:${targetId}`);
    if (confirmedBy instanceof Response) return confirmedBy;
    return { target, actorId, confirmedBy };
  };
  // After commit: a ban the transaction rolls back mails nobody.
  const mailUser = (...mail: Parameters<typeof mailInBackground>) =>
    onAfterCommit(() => mailInBackground(...mail));

  // POST /:id/ban — bar a user from signing in, for good or until `until`. A ban
  // already standing, whoever placed it, becomes this one. `reason` is kept in
  // the audit trail only.
  app.post(
    '/:id/ban',
    writeRateLimit,
    zValidator(
      'json',
      z
        .object({
          until: z.iso
            .datetime({ offset: true })
            .refine((v) => Date.parse(v) > Date.now(), 'until is not in the future')
            .optional(),
          reason: z.string().max(500).optional(),
        })
        .strict(),
    ),
    async (c) => {
      const { until, reason } = c.req.valid('json');
      const ok = await banTarget(c, 'ban');
      if (ok instanceof Response) return ok;
      const { target, actorId, confirmedBy } = ok;
      const end = until === undefined ? null : new Date(until);

      try {
        await banUser(db, poolDb, target.id, end);
      } catch (err) {
        // Promoted to god between the read above and banUser's row lock.
        if (err instanceof ProtectedUserError) {
          return c.json({ error: 'The instance owner (god) is never banned or unbanned' }, 403);
        }
        throw err;
      }
      await auditLog(db, {
        type: 'user.banned',
        tenantId: null,
        userId: actorId,
        resourceId: target.id,
        resourceType: 'user',
        metadata: {
          until: end?.toISOString() ?? null,
          ...(reason ? { reason } : {}),
          confirmed_by: confirmedBy,
        },
        ip: clientIpForAudit(c) ?? undefined,
      });
      if (end) mailUser('account_blocked_until', target.email, { until: end });
      else mailUser('account_blocked', target.email);
      return c.json({ success: true, banned_until: end?.toISOString() ?? null });
    },
  );

  // POST /:id/unban — lift a ban, whoever placed it: an administrator, an
  // import, an extension, or raw SQL (`liftOwnBan` lifts an extension's own only).
  app.post('/:id/unban', writeRateLimit, async (c) => {
    const ok = await banTarget(c, 'unban');
    if (ok instanceof Response) return ok;
    const { target, actorId, confirmedBy } = ok;

    await setUserActive(db, poolDb, target.id, true, 'admin');
    await auditLog(db, {
      type: 'user.unbanned',
      tenantId: null,
      userId: actorId,
      resourceId: target.id,
      resourceType: 'user',
      metadata: {
        ban_source: target.ban_source,
        banned_until: target.banned_until?.toISOString() ?? null,
        confirmed_by: confirmedBy,
      },
      ip: clientIpForAudit(c) ?? undefined,
    });
    if (target.ban_source) {
      mailUser('account_unblocked', target.email);
    }
    return c.json({ success: true });
  });

  // POST /:id/confirm-address — for a person no mail reaches (ADR 0087, amendment
  // 2026-12-29). From then on a password reset by mail takes nothing out of the
  // account, so `holds`, here and on GET /:id, says what is trusted with it.
  app.post('/:id/confirm-address', writeRateLimit, async (c) => {
    const targetId = c.req.param('id') as string;
    const target = await db
      .selectFrom('user')
      .select('id')
      .where('id', '=', targetId)
      .executeTakeFirst();
    if (!target) return c.json({ error: 'User not found' }, 404);
    const confirmedBy = await requireStepUp(c, `user.confirm_address:${targetId}`);
    if (confirmedBy instanceof Response) return confirmedBy;

    const holds = await accountHolds(targetId);
    const changed = await asEngineRole(db, () =>
      sql`UPDATE "user" SET "emailVerified" = true, "updatedAt" = now()
           WHERE id = ${targetId} AND "emailVerified" IS NOT TRUE RETURNING id`.execute(db),
    );
    if (changed.rows.length > 0) {
      await auditLog(db, {
        type: 'user.address_confirmed',
        tenantId: null,
        userId: (c.get('user') as { id: string }).id,
        resourceId: targetId,
        resourceType: 'user',
        metadata: { confirmed_by: confirmedBy, holds },
        ip: clientIpForAudit(c) ?? undefined,
      });
      // The person's open sessions, where they are kept in Valkey.
      onAfterCommit(() => markConfirmed(targetId));
    }
    return c.json({ success: true, email_verified: true, holds });
  });

  // POST /:id/factors/reset — clear a user's passkeys and TOTP, for one who lost them.
  app.post('/:id/factors/reset', async (c) => {
    const targetId = c.req.param('id');
    const actorId = (c.get('user') as { id: string }).id;
    const target = await db
      .selectFrom('user')
      .select(['id', 'email', 'role'])
      .where('id', '=', targetId)
      .executeTakeFirst();
    if (!target) return c.json({ error: 'User not found' }, 404);
    if (targetId === actorId) {
      return c.json(
        { error: 'Your own sign-in methods are reset through recovery (RECOVERY_TOKEN)' },
        403,
      );
    }
    // A non-god admin resets ordinary users only: else any admin could strip
    // another's (or god's) factors and enroll the next first factor themselves.
    // The target's god flag from the row just read: `isGodUser` misses its cache
    // for anyone but the caller, and its pool read was a second connection.
    if (
      !(await isGodUser(actorId)) &&
      (await requireInstanceAdmin(targetId, target.role === 'god'))
    ) {
      return c.json({ error: 'Only god may reset an administrator' }, 403);
    }
    const confirmedBy = await requireStepUp(c, `user.factors.reset:${targetId}`);
    if (confirmedBy instanceof Response) return confirmedBy;

    const cleared = await resetUserFactors(db, poolDb, targetId);
    await auditLog(db, {
      type: 'auth.factor_changed',
      tenantId: null,
      userId: actorId,
      resourceId: targetId,
      resourceType: 'auth_factor',
      metadata: { change: 'admin.reset', confirmed_by: confirmedBy, ...cleared },
      ip: clientIpForAudit(c) ?? undefined,
    });
    mailFactorChange(target.email, 'factors_reset');
    return c.json({ success: true, ...cleared });
  });

  // DELETE /:id — Delete user
  app.delete('/:id', async (c) => {
    const userId = c.req.param('id');
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const adminUser = c.get('user') as any;

    if (userId === adminUser.id) {
      return c.json({ error: 'Cannot delete your own account' }, 400);
    }

    // One helper for every way a user row goes — SCIM and GDPR erasure call it
    // too. It checks the id first (a role name sits in the same Casbin column),
    // then revokes sessions on `poolDb` (DB and cache), drops the grants, deletes
    // the row and audits `user.deleted`. See `lib/users.ts`.
    const deleted = await deleteUser(db, poolDb, userId, {
      actorUserId: adminUser.id,
      reason: 'admin',
    });
    if (!deleted) return c.json({ error: 'User not found' }, 404);
    return c.json({ success: true });
  });

  return app;
}
