import { type Context, Hono } from 'hono';
import { requestSession } from '../middleware/session-prefetch.js';
import { refuseWithoutSession } from '../lib/admin-guard.js';
import { zValidator } from '@hono/zod-validator';
import { isAPIError } from 'better-auth/api';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { getUserRoles } from '../lib/tenancy/index.js';
import { confirmByInvitation } from '../lib/address-proof.js';
import { revokeAllUserSessions, withAuthorizedUserCreation } from '../lib/auth.js';
import { auditLog } from '../lib/audit.js';
import { asEngineRole } from '../lib/role-window.js';
import { hashInvitationToken, hashMailedInvitationToken } from '../lib/security/index.js';
import { reauthenticate } from '../lib/step-up.js';
import { invitationHolds, joinByInvitation } from '../lib/unit-members.js';
import { deleteUser, exportUserData, ProtectedUserError } from '../lib/users.js';

// Auth routes — Better-Auth handles all /api/auth/** requests
// This file registers the handler and adds a /me convenience endpoint

/** `DELETE /api/me`'s body. `erasure_id` is opaque: a caller's own reference
 *  (a GDPR request's id) the audit row carries, trusted for nothing else. */
const ErasureBody = z
  .object({
    password: z.string().min(1).max(200).optional(),
    erasure_id: z.string().uuid().optional(),
  })
  .strict();

export function authRoutes(
  db: Database,
  // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
  auth: any,
  /** The privileged pool: erasing the account revokes its sessions (`deleteUser`). */
  poolDb: Database,
): Hono {
  const app = new Hono();

  // GET / — current user profile (mounted at /api/me)
  app.get('/', async (c) => {
    const session = await requestSession(c, auth);
    if (!session) return refuseWithoutSession(c, 'Not authenticated');

    const user = await db
      .selectFrom('user')
      .selectAll()
      .where('id', '=', session.user.id)
      .executeTakeFirst();

    // `roles` are the caller's Casbin roles. `user.role` is only `god` or
    // `member` (a CHECK constraint); employee, partner, manager and the rest
    // exist nowhere but Casbin, and better-auth's get-session carries no role at
    // all — so without this a browser app had no way to learn its own roles,
    // and the client portal's role guard bounced every user, god included.
    const roles = await getUserRoles(session.user.id);
    return c.json({ user: { ...(user || session.user), roles } });
  });

  // GET /export — GDPR Art. 15 (ADR 0062 step 5): what the engine holds about
  // the caller in every tenant, as `DELETE /api/me` erases it (ADR 0046). The
  // caller's own id only; an extension adds its own rows by action.
  app.get('/export', async (c) => {
    const session = await requestSession(c, auth);
    if (!session) return refuseWithoutSession(c, 'Not authenticated');
    const data = await exportUserData(poolDb, session.user.id);
    if (!data) return c.json({ error: 'Account not found' }, 404);
    return c.json({ exported_at: new Date().toISOString(), ...data });
  });

  // PATCH / — update own profile (mounted at /api/me)
  app.patch(
    '/',
    zValidator(
      'json',
      z.object({
        name: z.string().min(1).max(200).optional(),
        image: z.string().url().max(2048).optional(),
      }),
    ),
    async (c) => {
      const session = await requestSession(c, auth);
      if (!session) return refuseWithoutSession(c, 'Not authenticated');

      const { name, image } = c.req.valid('json');
      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (name !== undefined) updates.name = name;
      if (image !== undefined) updates.image = image;

      await asEngineRole(db, () =>
        db.updateTable('user').set(updates).where('id', '=', session.user.id).execute(),
      );

      const updated = await db
        .selectFrom('user')
        .selectAll()
        .where('id', '=', session.user.id)
        .executeTakeFirst();

      return c.json({ user: updated });
    },
  );

  // DELETE / — erase the caller's own account (ADR 0046; GDPR Art. 17). A
  // session only: an API key resolves no session here, so it cannot erase its
  // author. Re-authenticated in the request (`reauthenticate`), then the one
  // delete every path uses — sessions, keys, grants, the row, `user.deleted`
  // with actor `self` — on the caller's id and no other.
  app.delete('/', async (c) => {
    const session = await requestSession(c, auth);
    if (!session) return refuseWithoutSession(c, 'Not authenticated');
    const parsed = ErasureBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid body', code: 'invalid_body' }, 400);
    const { password, erasure_id } = parsed.data;

    const confirmedBy = await reauthenticate(c, session, 'account.delete', password);
    if (confirmedBy instanceof Response) return confirmedBy;

    const userId = session.user.id;
    try {
      const deleted = await deleteUser(db, poolDb, userId, {
        actor: 'self',
        reason: 'self.erasure',
        metadata: { confirmed_by: confirmedBy, ...(erasure_id ? { erasure_id } : {}) },
      });
      if (!deleted) return c.json({ error: 'Account not found' }, 404);
    } catch (err) {
      // The instance owner: demote or transfer god first (lib/users.ts).
      if (err instanceof ProtectedUserError) {
        return c.json({ error: err.message, code: err.code }, 409);
      }
      throw err;
    }
    return c.json({ success: true });
  });

  return app;
}

/**
 * Public invitation routes (mounted at /api/invitations), for the invitations of
 * `POST /api/users/invite` and of a unit's administrator (ADR 0105).
 *
 *   GET  /api/invitations/:token  — whom it is for, into which unit, and whether
 *                                   that address already has an account
 *   POST /api/invitations/accept  — { token, password, name? } makes the account;
 *                                   { token } joins the one signed in, when it
 *                                   holds the invited address
 *
 * Whether the address has an account is said here and nowhere earlier: the token
 * was in that mailbox, or an administrator handed the link over. The mailed one
 * confirms the address (ADR 0087, amendment 2026-12-29). No session is made for
 * the caller.
 */
// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function invitationRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  /** The invitation behind `token` while it can be accepted, or the refusal. */
  const usable = async (c: Context, token: string) => {
    const invite = await db
      .selectFrom('zv_invitations')
      .selectAll()
      .where('token', 'in', [hashInvitationToken(token), hashMailedInvitationToken(token)])
      .executeTakeFirst();
    if (!invite) return c.json({ error: 'Invitation not found' }, 404);
    if (invite.accepted_at) return c.json({ error: 'Invitation already used' }, 410);
    if (invite.expires_at.getTime() <= Date.now() || !(await invitationHolds(db, invite))) {
      return c.json({ error: 'Invitation expired' }, 410);
    }
    return invite;
  };

  /** The account holding the address in any case, as the unique index compares. */
  const accountOf = (email: string) =>
    db
      .selectFrom('user')
      .select('id')
      .where((eb) => eb(eb.fn('lower', ['email']), '=', email.toLowerCase()))
      .executeTakeFirst();

  app.get('/:token', async (c) => {
    const invite = await usable(c, c.req.param('token'));
    if (invite instanceof Response) return invite;
    const unit = await db
      .selectFrom('zv_tenants')
      .select('name')
      .where('id', '=', invite.tenant_id)
      .executeTakeFirstOrThrow();
    return c.json({
      email: invite.email,
      name: invite.name,
      role: invite.role,
      expires_at: invite.expires_at,
      unit: unit.name,
      has_account: !!(await accountOf(invite.email)),
    });
  });

  app.post(
    '/accept',
    zValidator(
      'json',
      z.object({
        token: z.string().min(32),
        // How long and which: the policy every new password meets (lib/auth.ts).
        password: z.string().min(1).max(200).optional(),
        name: z.string().min(1).max(200).optional(),
      }),
    ),
    async (c) => {
      const { token, password, name: bodyName } = c.req.valid('json');
      const invite = await usable(c, token);
      if (invite instanceof Response) return invite;

      const emailTaken = () =>
        c.json({ error: 'An account with this email already exists', code: 'email_taken' }, 409);

      let userId = (await accountOf(invite.email))?.id;
      const session = userId ? await requestSession(c, auth) : null;
      if (userId) {
        // Only the person signed in to that account agrees for it.
        if (!session) return emailTaken();
        if (session.user.id !== userId) {
          return c.json(
            { error: 'The invitation is for another account', code: 'wrong_account' },
            409,
          );
        }
      } else {
        if (!password) {
          return c.json({ error: 'A password is needed', code: 'password_required' }, 400);
        }
        // Explicitly authorized: an administrator issued this invitation, so the
        // account may be created even with self-registration off, which is refused
        // at the database hook rather than at a URL pattern.
        let result: { user?: { id: string } };
        try {
          result = await withAuthorizedUserCreation<{ user?: { id: string } }>(() =>
            auth.api.signUpEmail({
              body: {
                email: invite.email,
                password,
                name: bodyName ?? invite.name ?? invite.email.split('@')[0],
                ...(invite.language ? { language: invite.language } : {}),
              },
              headers: c.req.raw.headers,
            }),
          );
        } catch (err) {
          // The unique index on lower(email) (migration 048) catches a concurrent
          // account, which better-auth reports as a bare 422.
          if (await accountOf(invite.email)) return emailTaken();
          // A password the policy refuses.
          if (isAPIError(err) && err.statusCode === 400) {
            return c.json({ error: err.message, code: (err.body as { code?: string })?.code }, 400);
          }
          throw err;
        }
        if (!result?.user) return c.json({ error: 'Failed to create user' }, 500);
        userId = result.user.id;
        // `signUpEmail` signed the new account in, and this route returns no
        // session: a live credential no one holds, so it is revoked, as
        // `createFirstAdmin` does.
        await revokeAllUserSessions(db, userId);
      }

      if (invite.token === hashMailedInvitationToken(token)) {
        await confirmByInvitation(userId, session?.session);
      }

      // The membership, its grant in the unit's domain and the used invitation.
      // `user.role` is not written: that column holds only `god` or `member`.
      if (!(await joinByInvitation(db, invite, userId))) {
        return c.json({ error: 'Invitation expired' }, 410);
      }

      // The issuing tenant's activity: someone joined it. The request runs as
      // whichever tenant the host resolved, not necessarily that one.
      await auditLog(db, {
        type: 'tenant.member_added',
        userId,
        resourceId: userId,
        resourceType: 'tenant_member',
        tenantId: invite.tenant_id,
        metadata: { via: 'invitation', invitation_id: invite.id, role: invite.role },
      });

      return c.json({ success: true, user: { id: userId, email: invite.email } }, 201);
    },
  );

  return app;
}
