/**
 * `/api/tenants/current/members` and `/invitations` (ADR 0105): a unit's owner or
 * administrator sees its people, changes their role, ends a membership and
 * invites. Always the request's unit, never one named in the URL. A session
 * only, and every change behind the configuration window, as all of
 * `/api/tenants` (`middleware/config-routes.ts`).
 */

import { zValidator } from '@hono/zod-validator';
import type { Context, Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { MAIL_LANGUAGES } from '../lib/account-mail-texts.js';
import { auditLog } from '../lib/audit.js';
import { revokeTenantMembership } from '../lib/identity.js';
import { problem } from '../lib/problem.js';
import { activeMembership, getCurrentDomainOrNull } from '../lib/tenancy/index.js';
import {
  administersUnit,
  giveUnitRole,
  inUnit,
  invitationsWaiting,
  inviteIntoUnit,
  mayHandle,
  memberToChange,
  ownersOnly,
  UNIT_ROLES,
  unitRoleSql,
} from '../lib/unit-members.js';

/** An address to invite, as the invitation stores it. */
export const InvitedEmail = z
  .string()
  .trim()
  .max(320)
  .email()
  .transform((e) => e.toLowerCase());

const InviteSchema = z.object({
  email: InvitedEmail,
  name: z.string().trim().max(200).optional(),
  role: z.enum(UNIT_ROLES),
  language: z.enum(MAIL_LANGUAGES).optional(),
});

/** Registered before `/:id/members`, which would read `current` as a tenant's id. */
export function registerUnitMemberRoutes(router: Hono, db: Database): void {
  /** Who asks, the unit, and as what they administer it. */
  const administrator = async (c: Context) => {
    const { id: userId } = c.get('user' as never) as { id: string };
    const tenantId = getCurrentDomainOrNull();
    const mine = tenantId && (await administersUnit(db, userId, tenantId));
    if (!mine) throw problem('forbidden', 403, 'Only an administrator of this unit.');
    return { userId, tenantId, mine };
  };

  const unitOf = (trx: Database, id: string) =>
    trx
      .selectFrom('zv_tenants')
      .select(['id', 'slug'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  router.get('/current/members', async (c) => {
    const { tenantId } = await administrator(c);
    const members = await db
      .selectFrom('zv_tenant_users as tu')
      .innerJoin('user as u', 'u.id', 'tu.user_id')
      .select(['tu.user_id', 'u.email', 'u.name', unitRoleSql.as('role'), 'tu.joined_at'])
      .where('tu.tenant_id', '=', tenantId)
      .where(activeMembership('tu'))
      .orderBy('tu.joined_at', 'asc')
      .execute();
    return c.json({ members });
  });

  router.patch(
    '/current/members/:userId',
    zValidator('json', z.object({ role: z.enum(UNIT_ROLES) })),
    async (c) => {
      const { userId, tenantId, mine } = await administrator(c);
      const target = c.req.param('userId');
      const { role } = c.req.valid('json');
      const previous = await inUnit(tenantId, async (trx) => {
        const had = await memberToChange(trx, tenantId, target, mine, role);
        if (had.reaches) {
          throw problem(
            'tenant.reach_beyond_unit',
            409,
            "This member's access goes beyond the unit: the installation's administrator changes their role.",
          );
        }
        if (had.role !== role) {
          await giveUnitRole(trx, await unitOf(trx, tenantId), target, role, { reopen: false });
        }
        return had.role;
      });
      if (previous !== role) {
        await auditLog(db, {
          type: 'tenant.member_updated',
          tenantId,
          userId,
          resourceId: target,
          resourceType: 'tenant_member',
          metadata: { role, previous_role: previous },
        });
      }
      return c.json({ success: true, user_id: target, role });
    },
  );

  router.delete('/current/members/:userId', async (c) => {
    const { userId, tenantId, mine } = await administrator(c);
    const target = c.req.param('userId');
    const role = await inUnit(tenantId, async (trx) => {
      const had = await memberToChange(trx, tenantId, target, mine, null);
      await revokeTenantMembership(trx, await unitOf(trx, tenantId), target);
      return had.role;
    });
    await auditLog(db, {
      type: 'tenant.member_removed',
      tenantId,
      userId,
      resourceId: target,
      resourceType: 'tenant_member',
      metadata: { role },
    });
    return c.json({ success: true });
  });

  router.get('/current/invitations', async (c) => {
    const { tenantId } = await administrator(c);
    const invitations = await invitationsWaiting(db, tenantId)
      .leftJoin('user as u', 'u.id', 'i.invited_by')
      .select([
        'i.id',
        'i.email',
        'i.name',
        'i.role',
        'i.invited_by',
        'u.name as invited_by_name',
        'i.created_at',
        'i.expires_at',
      ])
      .orderBy('i.created_at', 'asc')
      .execute();
    return c.json({ invitations });
  });

  router.post('/current/invitations', zValidator('json', InviteSchema), async (c) => {
    const { userId, tenantId, mine } = await administrator(c);
    const { email, name, role, language } = c.req.valid('json');
    if (!mayHandle(mine, role)) throw ownersOnly();
    const id = await inviteIntoUnit(db, {
      tenantId,
      invitedBy: userId,
      email,
      name,
      role,
      language,
      mayReplace: (i) => mayHandle(mine, i.role),
    });
    await auditLog(db, {
      type: 'user.invited',
      tenantId,
      userId,
      resourceId: id,
      resourceType: 'invitation',
      metadata: { role },
    });
    // The same for every address: whether it has an account is not looked up here.
    return c.json({ success: true }, 201);
  });

  router.delete('/current/invitations/:id', async (c) => {
    const { userId, tenantId, mine } = await administrator(c);
    const id = z.guid().safeParse(c.req.param('id'));
    const invite = await inUnit(tenantId, async (trx) => {
      const found = id.success
        ? await invitationsWaiting(trx, tenantId)
            .select(['i.id', 'i.role'])
            .where('i.id', '=', id.data)
            .executeTakeFirst()
        : undefined;
      if (!found) throw problem('tenant.invitation_not_found', 404, 'No such invitation waits.');
      if (!mayHandle(mine, found.role)) throw ownersOnly();
      await trx
        .updateTable('zv_invitations')
        .set({ expires_at: sql<Date>`now()` })
        .where('id', '=', found.id)
        .execute();
      return found;
    });
    await auditLog(db, {
      type: 'invitation.withdrawn',
      tenantId,
      userId,
      resourceId: invite.id,
      resourceType: 'invitation',
      metadata: { role: invite.role },
    });
    return c.json({ success: true });
  });
}
