import { Hono } from 'hono';
import { requestSession } from '../middleware/session-prefetch.js';
import { refuseWithoutSession } from '../lib/admin-guard.js';
import { zValidator } from '@hono/zod-validator';
import { isAPIError } from 'better-auth/api';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { getEnforcer, getUserRoles, invalidateUserPermCache } from '../lib/tenancy/index.js';
import { revokeAllUserSessions, withAuthorizedUserCreation } from '../lib/auth.js';
import { auditLog } from '../lib/audit.js';
import { asEngineRole } from '../lib/role-window.js';
import { hashInvitationToken } from '../lib/security/index.js';
import { reauthenticate } from '../lib/step-up.js';
import { deleteUser, exportUserData, ProtectedUserError } from '../lib/users.js';

// Auth routes — Better-Auth handles all /api/auth/** requests
// This file registers the handler and adds a /me convenience endpoint

/** The membership grades `zv_tenant_users.role` accepts (a CHECK constraint). */
const MEMBERSHIP_ROLES = new Set(['owner', 'admin', 'member', 'viewer']);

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
 * Public invitation routes (mounted at /api/invitations).
 *
 *   GET  /api/invitations/:token       — return invite metadata if still valid
 *                                        (used by the front-end to render the
 *                                        "accept invite" form with the pre-filled
 *                                        email + role)
 *   POST /api/invitations/accept       — body: { token, password, name? }
 *                                        creates the user via Better-Auth's
 *                                        sign-up flow, then marks the invite as
 *                                        consumed. No session is created for
 *                                        the caller — the user signs in
 *                                        explicitly afterwards.
 *
 * Companion to POST /api/users/invite (admin-side) + migration 004_invitations.
 */

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function invitationRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  app.get('/:token', async (c) => {
    const token = c.req.param('token');
    const invite = await db
      .selectFrom('zv_invitations')
      .select(['email', 'name', 'role', 'expires_at', 'accepted_at'])
      .where('token', '=', hashInvitationToken(token))
      .executeTakeFirst();

    if (!invite) return c.json({ error: 'Invitation not found' }, 404);
    if (invite.accepted_at) return c.json({ error: 'Invitation already used' }, 410);
    if (invite.expires_at.getTime() < Date.now()) {
      return c.json({ error: 'Invitation expired' }, 410);
    }

    return c.json({
      email: invite.email,
      name: invite.name,
      role: invite.role,
      expires_at: invite.expires_at,
    });
  });

  app.post(
    '/accept',
    zValidator(
      'json',
      z.object({
        token: z.string().min(32),
        // How long and which: the policy every new password meets (lib/auth.ts).
        password: z.string().min(1).max(200),
        name: z.string().min(1).max(200).optional(),
      }),
    ),
    async (c) => {
      const { token, password, name: bodyName } = c.req.valid('json');

      const invite = await db
        .selectFrom('zv_invitations')
        .selectAll()
        .where('token', '=', hashInvitationToken(token))
        .executeTakeFirst();

      if (!invite) return c.json({ error: 'Invitation not found' }, 404);
      if (invite.accepted_at) return c.json({ error: 'Invitation already used' }, 410);
      if (invite.expires_at.getTime() < Date.now()) {
        return c.json({ error: 'Invitation expired' }, 410);
      }

      // Sign up via Better-Auth (creates the user + an email/password account).
      // We pass headers to keep parity with normal sign-up middleware.
      // Explicitly authorized: an admin issued this invitation, so the account
      // may be created even with self-registration off. Creating a user is now
      // refused at the database hook rather than at a URL pattern, which is
      // what closed the OAuth and magic-link holes — so the paths that are
      // supposed to work have to say so.
      //
      // An account holding the address in any case refuses it: better-auth's own
      // probe is exact, so it missed `Ana@x.ro` for `ana@x.ro` and made a second
      // account. Asked again after a failed sign-up, because the unique index on
      // lower(email) (migration 048) is what catches a concurrent one, and
      // better-auth reports that as a bare 422 this route rendered as a 500.
      const taken = async () =>
        !!(await db
          .selectFrom('user')
          .select('id')
          .where((eb) => eb(eb.fn('lower', ['email']), '=', invite.email.toLowerCase()))
          .executeTakeFirst());
      const emailTaken = () =>
        c.json({ error: 'An account with this email already exists', code: 'email_taken' }, 409);
      if (await taken()) return emailTaken();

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
        if (await taken()) return emailTaken();
        // A password the policy refuses.
        if (isAPIError(err) && err.statusCode === 400) {
          return c.json({ error: err.message, code: (err.body as { code?: string })?.code }, 400);
        }
        throw err;
      }

      if (!result?.user) {
        return c.json({ error: 'Failed to create user' }, 500);
      }
      const userId = result.user.id;

      // Join the tenant and mark the invitation consumed in one transaction so
      // a partial failure leaves no half-state.
      //
      // `user.role` is deliberately NOT written here. Migration 052 reduced that
      // column to `'god' | 'member'` — "all other roles are Casbin-only
      // concepts" — and this code kept assigning the invitation's role to it.
      // The invite API offers admin, manager and member, so two of its three
      // choices violated `user_role_check` and every acceptance of them died
      // with a 500. `signUpEmail` above already created the row at the column
      // default, which is the only value a non-god user should hold.
      //
      // The failure was worse than a broken button. The account created by
      // `signUpEmail` lives OUTSIDE this transaction, so it survived the
      // rollback: the invitee ended up with a working sign-in, no tenant
      // membership, and an invitation still marked unconsumed — replayable
      // until it expired. Found by accepting an invitation against a live
      // instance; no test covered a role other than `member`.
      await db.transaction().execute(async (trx) => {
        // Membership in the tenant that issued the invitation.
        //
        // Accepting used to set the global role and stop there, which read as
        // "invited" everywhere in the UI while the membership gate — on by
        // default — answered 403 to every /api/* and /ext/* request the new
        // user made. `zv_invitations.tenant_id` has existed since migration
        // 021; nothing consumed it. `onConflict doNothing` so re-accepting a
        // re-issued invitation is not an error.
        //
        // `zv_tenant_users.role` is a fixed four-value membership grade, while
        // an invitation carries a Casbin role name. Unrecognised names join as
        // `member`; authorization comes from the Casbin grant below, not from
        // this column.
        await trx
          .insertInto('zv_tenant_users')
          .values({
            tenant_id: invite.tenant_id,
            user_id: userId,
            role: MEMBERSHIP_ROLES.has(invite.role)
              ? (invite.role as 'owner' | 'admin' | 'member' | 'viewer')
              : 'member',
            invited_by: invite.invited_by,
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'user_id']).doNothing())
          .execute();

        await trx
          .updateTable('zv_invitations')
          .set({ accepted_at: new Date(), accepted_by: userId })
          .where('id', '=', invite.id)
          .execute();

        // `signUpEmail` signed the new account in, and this route returns no
        // session (the invitee signs in afterwards), so that one went to
        // nobody: a live credential no one holds. better-auth has no per-call
        // switch for it (`autoSignIn` is instance-wide and also governs public
        // sign-up), so it is revoked here, as `createFirstAdmin` does.
        await revokeAllUserSessions(trx, userId);
      });

      // Bridge to authorization in this tenant's Casbin domain, matching what
      // POST /api/tenants does for the owner it provisions. Outside the
      // transaction: a cache miss is recoverable, a rolled-back membership is
      // not.
      //
      // Membership grades map to the `tenant_*` policies; any other invitable
      // name is granted as itself, because it is already a seeded Casbin role.
      // Without this branch an invited `manager` — one of the three choices the
      // invite API offers — received no grant at all and signed in able to do
      // nothing, which looked like a permissions bug rather than a missing one.
      //
      // Safe because the set is closed: the invite endpoint validates
      // `z.enum(['admin','manager','member'])`, so no caller can name a role
      // here that an operator did not define.
      {
        const e = await getEnforcer();
        const casbinRole = MEMBERSHIP_ROLES.has(invite.role)
          ? `tenant_${invite.role}`
          : invite.role;
        await e.addRoleForUser(userId, casbinRole, invite.tenant_id);
      }
      await invalidateUserPermCache(userId);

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
