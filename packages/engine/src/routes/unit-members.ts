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
import { sendAccountMail } from '../lib/account-mail.js';
import { MAIL_LANGUAGES } from '../lib/account-mail-texts.js';
import { auditLog } from '../lib/audit.js';
import { isEmailConfigured } from '../lib/email.js';
import { revokeTenantMembership } from '../lib/identity.js';
import { problem } from '../lib/problem.js';
import { hashInvitationToken } from '../lib/security/index.js';
import { siteIdentity } from '../lib/site-identity.js';
import { activeMembership, getCurrentDomainOrNull } from '../lib/tenancy/index.js';
import {
  administersUnit,
  giveUnitRole,
  inUnit,
  mayHandle,
  memberToChange,
  ownersOnly,
  UNIT_ROLES,
  unitRoleSql,
} from '../lib/unit-members.js';

const INVITATION_HOURS = 48;
const PER_HOUR = 20;
const MAX_WAITING = 100;

const InviteSchema = z.object({
  email: z
    .string()
    .trim()
    .max(320)
    .email()
    .transform((e) => e.toLowerCase()),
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

  const waiting = (q: Database, tenantId: string) =>
    q
      .selectFrom('zv_invitations as i')
      .where('i.tenant_id', '=', tenantId)
      .where('i.accepted_at', 'is', null)
      .where('i.expires_at', '>', sql<Date>`now()`);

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
    const invitations = await waiting(db, tenantId)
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
    // The link goes only into the mail (decision 6), so without mail there is no way.
    if (!isEmailConfigured()) {
      throw problem(
        'email_not_configured',
        409,
        "No mail server is set: the installation's administrator invites.",
      );
    }
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const { id } = await inUnit(tenantId, async (trx) => {
      // Replaced and withdrawn ones stay as expired rows, so this counts them too.
      const recent = await trx
        .selectFrom('zv_invitations')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('tenant_id', '=', tenantId)
        .where('created_at', '>', sql<Date>`now() - interval '1 hour'`)
        .executeTakeFirstOrThrow();
      if (recent.n >= PER_HOUR) {
        const err = problem(
          'tenant.invitations_too_many',
          429,
          `A unit sends at most ${PER_HOUR} invitations an hour.`,
        );
        err.retryAfter = 3600;
        throw err;
      }
      const open = await waiting(trx, tenantId).select(['i.id', 'i.email', 'i.role']).execute();
      const same = open.filter((i) => i.email.toLowerCase() === email);
      if (same.some((i) => !mayHandle(mine, i.role))) throw ownersOnly();
      if (open.length - same.length >= MAX_WAITING) {
        throw problem(
          'tenant.invitations_full',
          409,
          `${MAX_WAITING} invitations of this unit already wait: withdraw one first.`,
        );
      }
      if (same.length) {
        await trx
          .updateTable('zv_invitations')
          .set({ expires_at: sql<Date>`now()` })
          .where(
            'id',
            'in',
            same.map((i) => i.id),
          )
          .execute();
      }
      return trx
        .insertInto('zv_invitations')
        .values({
          email,
          name: name || email.split('@')[0],
          role,
          token: hashInvitationToken(token),
          language: language ?? null,
          expires_at: new Date(Date.now() + INVITATION_HOURS * 3_600_000),
          invited_by: userId,
          tenant_id: tenantId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    });
    const { url } = await siteIdentity(db);
    try {
      await sendAccountMail(
        'invitation',
        email,
        { link: `${url}/accept-invite?token=${token}` },
        language,
      );
    } catch (err) {
      console.warn('[unit] invitation not sent:', err instanceof Error ? err.message : err);
      await db
        .updateTable('zv_invitations')
        .set({ expires_at: sql<Date>`now()` })
        .where('id', '=', id)
        .execute();
      throw problem('email_not_sent', 502, 'The mail server did not take the invitation.');
    }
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
        ? await waiting(trx, tenantId)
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
