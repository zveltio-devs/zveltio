/**
 * What a unit's owner or administrator may do with the people of that unit (ADR
 * 0105): the rules of `/api/tenants/current/members` and `/invitations`, and of
 * an invitation when it is accepted. Accounts stay the installation's
 * (`routes/users.ts`).
 */

import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { sendAccountMail } from './account-mail.js';
import { isEmailConfigured } from './email.js';
import { grantTenantMembership, type TenantRole } from './identity.js';
import { problem } from './problem.js';
import { newInvitationToken, userBarred } from './security/index.js';
import { siteIdentity } from './site-identity.js';
import {
  activeMembership,
  DEFAULT_TENANT_ID,
  getEnforcer,
  getTenantDb,
  invalidateUserPermCache,
  isGodUser,
  isTenantAdmin,
  membershipStanding,
  onAfterCommit,
  runWithDomain,
  tenantAdmits,
  withTenantIsolation,
} from './tenancy/index.js';

/** Highest first. `manager` is a Casbin role: its membership row says `member`. */
export const UNIT_ROLES = ['owner', 'admin', 'manager', 'member', 'viewer'] as const;
export type UnitRole = (typeof UNIT_ROLES)[number];
/** As which of the two someone administers a unit. */
export type UnitAdministrator = 'owner' | 'admin';

const administers = (role: string) => role === 'owner' || role === 'admin';
const higher = (a: UnitRole, b: UnitRole) => UNIT_ROLES.indexOf(a) < UNIT_ROLES.indexOf(b);

/** An owner gives, changes and ends any role; an administrator any but an owner's. */
export const mayHandle = (mine: UnitAdministrator, role: string) =>
  mine === 'owner' || role !== 'owner';

/**
 * As what `userId` administers `tenantId` now, or null. Asked of that unit alone:
 * administering its parent, or reading it through a reach, is nothing here.
 */
export async function administersUnit(
  db: Database,
  userId: string,
  tenantId: string,
): Promise<UnitAdministrator | null> {
  if (await isGodUser(userId)) return 'owner';
  // Before the grant: one outlives a membership whose `valid_to` has passed.
  if (!tenantAdmits(tenantId, await membershipStanding(db, userId, tenantId))) return null;
  if (!(await runWithDomain(tenantId, () => isTenantAdmin(userId, false)))) return null;
  const row = await db
    .selectFrom('zv_tenant_users')
    .select('role')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return row?.role === 'owner' ? 'owner' : 'admin';
}

/**
 * Is an invitation still worth what its author is (decision 8): the unit is open,
 * and its author may sign in and could still give that role there, or administers
 * the installation, whose own route invites into any unit? For the first
 * administrator of a unit made from its parent, the parent's administrator counts
 * too, until someone joins (ADR 0110).
 */
export async function invitationHolds(
  db: Database,
  invite: { tenant_id: string; role: string; invited_by: string | null },
): Promise<boolean> {
  if (!invite.invited_by) return false;
  const open = await db
    .selectFrom('zv_tenants as t')
    .innerJoin('user as u', (j) => j.on('u.id', '=', invite.invited_by))
    .select(['t.parent_id', 't.awaiting_first_admin'])
    .where('t.id', '=', invite.tenant_id)
    .where('t.status', '=', 'active')
    .where('t.closed_at', 'is', null)
    .where((eb) => eb.not(userBarred('u')))
    .executeTakeFirst();
  if (!open) return false;
  for (const unit of new Set([invite.tenant_id, DEFAULT_TENANT_ID])) {
    const as = await administersUnit(db, invite.invited_by, unit);
    if (as && mayHandle(as, invite.role)) return true;
  }
  if (open.awaiting_first_admin && open.parent_id) {
    return !!(await administersUnit(db, invite.invited_by, open.parent_id));
  }
  return false;
}

let previous: Promise<unknown> = Promise.resolve();

/**
 * Run `fn` in a transaction of the unit's, one at a time for each unit: the last
 * administrator and the number of invitations are counted and then acted on.
 *
 * The next one waits for the grants too, which Casbin writes after the commit:
 * with a lock of `fn`'s own transaction, a removal and a role change at once left
 * the removed person's role standing. So the lock has a connection of its own,
 * and the engine takes one at a time: many would hold the pool and wait for it.
 * ponytail: one at a time for the whole engine; a queue per unit if it ever waits.
 */
export function inUnit<T>(tenantId: string, fn: (trx: Database) => Promise<T>): Promise<T> {
  const turn = previous.then(() =>
    getTenantDb()
      .transaction()
      .execute(async (lock) => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${`zveltio:unit-members:${tenantId}`}))`.execute(
          lock,
        );
        return withTenantIsolation(tenantId, fn);
      }),
  );
  previous = turn.catch(() => {});
  return turn;
}

/** `manager` where the grant says so, else the grade of the membership `tu`. */
export const unitRoleSql = sql<UnitRole>`CASE WHEN tu.role = 'member' AND EXISTS (
    SELECT 1 FROM zvd_permissions p
     WHERE p.ptype = 'g' AND p.v0 = tu.user_id AND p.v1 = 'manager' AND p.v2 = tu.tenant_id::text
  ) THEN 'manager' ELSE tu.role END`;

/** `userId`'s membership in force in the unit, or null. */
async function membership(trx: Database, tenantId: string, userId: string) {
  const row = await trx
    .selectFrom('zv_tenant_users as tu')
    .select([
      unitRoleSql.as('role'),
      sql<boolean>`(tu.read_scope <> 'self' OR tu.write_scope <> 'self')`.as('reaches'),
    ])
    .where('tu.tenant_id', '=', tenantId)
    .where('tu.user_id', '=', userId)
    .where(activeMembership('tu'))
    .executeTakeFirst();
  return row ?? null;
}

/** The highest role `userId`'s grants give in the unit, whatever the memberships say, or null. */
async function grantedRole(
  trx: Database,
  tenantId: string,
  userId: string,
): Promise<UnitRole | null> {
  const r = await sql<{ v1: string }>`
    SELECT v1 FROM zvd_permissions
     WHERE ptype = 'g' AND v0 = ${userId} AND v2 = ${tenantId}`.execute(trx);
  const held = new Set(r.rows.map((g) => g.v1));
  return UNIT_ROLES.find((r) => held.has(r === 'manager' ? r : `tenant_${r}`)) ?? null;
}

/** The membership `mine` may change or end, or the refusal. */
export async function memberToChange(
  trx: Database,
  tenantId: string,
  userId: string,
  mine: UnitAdministrator,
  /** The role it gets; null when it ends. */
  next: UnitRole | null,
) {
  const had = await membership(trx, tenantId, userId);
  if (!had) throw problem('tenant.not_a_member', 404, `No member ${userId} in this unit.`);
  if (!mayHandle(mine, had.role) || (next && !mayHandle(mine, next))) throw ownersOnly();
  if (administers(had.role) && !(next && administers(next))) {
    const other = await trx
      .selectFrom('zv_tenant_users as tu')
      .innerJoin('user as u', 'u.id', 'tu.user_id')
      .select('tu.user_id')
      .where('tu.tenant_id', '=', tenantId)
      .where('tu.user_id', '<>', userId)
      .where('tu.role', 'in', ['owner', 'admin'])
      .where(activeMembership('tu'))
      .where((eb) => eb.not(userBarred('u')))
      .executeTakeFirst();
    if (!other) {
      throw problem(
        'tenant.last_administrator',
        409,
        'This is the last administrator of the unit.',
      );
    }
  }
  return had;
}

export const ownersOnly = () =>
  problem('tenant.owner_required', 403, "Only an owner gives, changes or ends an owner's role.");

/**
 * Put `userId` at exactly `role` in the unit. A new membership, and with `reopen`
 * one that lapsed, reads and writes its own unit alone (decision 4). Inside
 * `inUnit`, so the grants follow the commit.
 */
export async function giveUnitRole(
  trx: Database,
  unit: { id: string; slug: string | null },
  userId: string,
  role: UnitRole,
  opts: { invitedBy?: string | null; reopen: boolean },
): Promise<void> {
  const grade: TenantRole = role === 'manager' ? 'member' : role;
  await grantTenantMembership(trx, unit, userId, grade, {
    ...opts,
    reach: opts.reopen ? { read_scope: 'self', scope_list: null, write_scope: 'self' } : undefined,
  });
  onAfterCommit(async () => {
    const e = await getEnforcer();
    if (role === 'manager') {
      await e.deleteRoleForUser(userId, 'tenant_member', unit.id);
      await e.addRoleForUser(userId, 'manager', unit.id);
    } else {
      await e.deleteRoleForUser(userId, 'manager', unit.id);
    }
    await invalidateUserPermCache(userId);
  });
}

/**
 * Use up `invite` for `userId`: false when it was used, withdrawn or expired
 * meanwhile. A member keeps a role that is higher, and one whose reach goes
 * beyond the unit keeps theirs whole: both came from the installation or an owner.
 * So does one whose membership is planned for a later day.
 */
export async function joinByInvitation(
  db: Database,
  invite: { id: string; tenant_id: string; role: string; invited_by: string | null },
  userId: string,
): Promise<boolean> {
  const unit = await db
    .selectFrom('zv_tenants')
    .select(['id', 'slug'])
    .where('id', '=', invite.tenant_id)
    .executeTakeFirstOrThrow();
  const role = invite.role as UnitRole;
  // Again: making the account took a while, and its author may be gone since.
  if (!(await invitationHolds(db, invite))) return false;
  return inUnit(unit.id, async (trx) => {
    const used = await trx
      .updateTable('zv_invitations')
      .set({ accepted_at: new Date(), accepted_by: userId })
      .where('id', '=', invite.id)
      .where('accepted_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .returning('id')
      .executeTakeFirst();
    if (!used) return false;
    const row = await trx
      .selectFrom('zv_tenant_users')
      .select(sql<boolean>`valid_from > now()`.as('planned'))
      .where('tenant_id', '=', unit.id)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (row?.planned) return true;
    const had = await membership(trx, unit.id, userId);
    if (!had || (!had.reaches && higher(role, had.role))) {
      // A grant from before memberships had rows counts as the role it is.
      const held = row ? null : await grantedRole(trx, unit.id, userId);
      await giveUnitRole(trx, unit, userId, held && higher(held, role) ? held : role, {
        invitedBy: invite.invited_by,
        reopen: !had,
      });
    }
    return true;
  });
}

const INVITATION_HOURS = 48;
const PER_HOUR = 20;
const MAX_WAITING = 100;

/** The invitations of `tenantId` that can still be accepted. */
export const invitationsWaiting = (q: Database, tenantId: string) =>
  q
    .selectFrom('zv_invitations as i')
    .where('i.tenant_id', '=', tenantId)
    .where('i.accepted_at', 'is', null)
    .where('i.expires_at', '>', sql<Date>`now()`);

/** The link goes only into the mail (ADR 0105, decision 6), so without mail there is no way. */
export function requireMail(): void {
  if (!isEmailConfigured()) {
    throw problem(
      'email_not_configured',
      409,
      "No mail server is set: the installation's administrator invites.",
    );
  }
}

/**
 * Invite an address into a unit and mail the link; answers the invitation's id.
 * One to the same address is replaced, if `mayReplace` allows it. Whether the
 * address has an account is not looked up. Who may invite is the caller's to ask.
 */
export async function inviteIntoUnit(
  db: Database,
  o: {
    tenantId: string;
    invitedBy: string;
    email: string;
    name?: string;
    role: UnitRole;
    language?: string;
    mayReplace: (waiting: { role: string }) => boolean;
    /** The unit's first administrator: any other waiting invitation stops, and nobody joined yet. */
    first?: boolean;
  },
): Promise<string> {
  requireMail();
  const { tenantId, email } = o;
  const token = newInvitationToken();
  const { id } = await inUnit(tenantId, async (trx) => {
    if (o.first) {
      const unit = await trx
        .selectFrom('zv_tenants')
        .select('awaiting_first_admin')
        .where('id', '=', tenantId)
        .executeTakeFirst();
      if (!unit?.awaiting_first_admin) throw alreadyAdministered();
    }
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
    const open = await invitationsWaiting(trx, tenantId)
      .select(['i.id', 'i.email', 'i.role'])
      .execute();
    const replaced = o.first ? open : open.filter((i) => i.email.toLowerCase() === email);
    if (replaced.some((i) => !o.mayReplace(i))) throw ownersOnly();
    if (open.length - replaced.length >= MAX_WAITING) {
      throw problem(
        'tenant.invitations_full',
        409,
        `${MAX_WAITING} invitations of this unit already wait: withdraw one first.`,
      );
    }
    if (replaced.length) {
      await trx
        .updateTable('zv_invitations')
        .set({ expires_at: sql<Date>`now()` })
        .where(
          'id',
          'in',
          replaced.map((i) => i.id),
        )
        .execute();
    }
    return trx
      .insertInto('zv_invitations')
      .values({
        email,
        name: o.name || email.split('@')[0],
        role: o.role,
        token: token.stored,
        language: o.language ?? null,
        expires_at: new Date(Date.now() + INVITATION_HOURS * 3_600_000),
        invited_by: o.invitedBy,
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
      { link: `${url}/accept-invite?token=${token.mailed}` },
      o.language,
    );
  } catch (err) {
    console.warn('[unit] invitation not sent:', err instanceof Error ? err.message : err);
    await withTenantIsolation(tenantId, (trx) =>
      trx
        .updateTable('zv_invitations')
        .set({ expires_at: sql<Date>`now()` })
        .where('id', '=', id)
        .execute(),
    );
    throw problem('email_not_sent', 502, 'The mail server did not take the invitation.');
  }
  return id;
}

export const alreadyAdministered = () =>
  problem(
    'tenant.child_has_members',
    409,
    'Someone joined this unit: its own administrator decides who else does.',
  );
