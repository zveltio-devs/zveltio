/**
 * `/api/tenants/current/children` (ADR 0110): a unit's owner or administrator
 * creates units directly below it, as many as the unit's `child_limit` allows,
 * and invites the first administrator of each. Nothing here gives the author a
 * right in the child. A session only, with the step-up, as all of `/api/tenants`.
 */

import { zValidator } from '@hono/zod-validator';
import type { Context, Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import { sqlState } from '../db/bun-sql-quirks.js';
import type { Database } from '../db/index.js';
import { MAIL_LANGUAGES } from '../lib/account-mail-texts.js';
import { auditLog } from '../lib/audit.js';
import { ProblemException, problem } from '../lib/problem.js';
import { asEngineRole } from '../lib/role-window.js';
import {
  getCurrentDomainOrNull,
  provisionEnvironment,
  revalidateSocketsEverywhere,
} from '../lib/tenancy/index.js';
import {
  administersUnit,
  alreadyAdministered,
  inUnit,
  inviteIntoUnit,
  requireMail,
} from '../lib/unit-members.js';
import { InvitedEmail } from './unit-members.js';

/** A host name's label: a unit is also reached at `<slug>.<domain>`. */
const MAX_SLUG = 63;

const ChildSchema = z.object({
  name: z.string().trim().min(1).max(200),
  /** The part after the parent's slug. */
  slug: z
    .string()
    .max(MAX_SLUG)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  admin_email: InvitedEmail,
  admin_name: z.string().trim().max(200).optional(),
  language: z.enum(MAIL_LANGUAGES).optional(),
});

const FirstAdminSchema = z.object({
  email: InvitedEmail,
  name: z.string().trim().max(200).optional(),
  language: z.enum(MAIL_LANGUAGES).optional(),
});

/** Registered before `/:id/…`, which would read `current` as a tenant's id. */
export function registerUnitChildRoutes(router: Hono, db: Database): void {
  const administrator = async (c: Context) => {
    const { id: userId } = c.get('user' as never) as { id: string };
    const parentId = getCurrentDomainOrNull();
    if (!parentId || !(await administersUnit(db, userId, parentId))) {
      throw problem('forbidden', 403, 'Only an administrator of this unit.');
    }
    return { userId, parentId };
  };

  /** Archived ones do not count against the limit. */
  const childrenOf = (q: Database, parentId: string) =>
    q.selectFrom('zv_tenants').where('parent_id', '=', parentId).where('status', '<>', 'deleted');

  const inviteFirst = async (
    userId: string,
    childId: string,
    who: { email: string; name?: string; language?: string },
  ) => {
    const id = await inviteIntoUnit(db, {
      ...who,
      tenantId: childId,
      invitedBy: userId,
      role: 'owner',
      mayReplace: () => true,
      first: true,
    });
    await auditLog(db, {
      type: 'user.invited',
      tenantId: childId,
      userId,
      resourceId: id,
      resourceType: 'invitation',
      metadata: { role: 'owner', via: 'parent' },
    });
  };

  router.get('/current/children', async (c) => {
    const { parentId } = await administrator(c);
    const [children, unit] = await Promise.all([
      childrenOf(db, parentId)
        .select(['id', 'name', 'slug', 'status', 'created_at', 'awaiting_first_admin'])
        .orderBy('name', 'asc')
        .execute(),
      db
        .selectFrom('zv_tenants')
        .select('child_limit')
        .where('id', '=', parentId)
        .executeTakeFirstOrThrow(),
    ]);
    return c.json({ children, child_limit: unit.child_limit });
  });

  router.post('/current/children', zValidator('json', ChildSchema), async (c) => {
    const { userId, parentId } = await administrator(c);
    const data = c.req.valid('json');
    // Before the unit is made: without mail nobody could be invited into it.
    requireMail();
    const child = await inUnit(parentId, async (trx) => {
      const parent = await trx
        .selectFrom('zv_tenants')
        .select(['slug', 'status', 'closed_at', 'child_limit'])
        .where('id', '=', parentId)
        .executeTakeFirstOrThrow();
      if (parent.status !== 'active' || parent.closed_at) {
        throw problem('tenant.parent_inactive', 422, 'This unit is not active.');
      }
      const have = await childrenOf(trx, parentId)
        .select(sql<number>`count(*)::int`.as('n'))
        .executeTakeFirstOrThrow();
      if (have.n >= parent.child_limit) {
        throw problem(
          'tenant.child_limit',
          409,
          `This unit may have ${parent.child_limit} units below it: the installation's administrator sets how many.`,
        );
      }
      const slug = `${parent.slug}-${data.slug}`;
      if (slug.length > MAX_SLUG) {
        throw problem(
          'tenant.slug_too_long',
          422,
          `"${slug}" is longer than ${MAX_SLUG} characters.`,
        );
      }
      // A request's role only reads `zv_tenants`.
      return asEngineRole(trx, () =>
        trx
          .insertInto('zv_tenants')
          .values({ slug, name: data.name, parent_id: parentId, awaiting_first_admin: true })
          .returning(['id', 'name', 'slug', 'status', 'created_at', 'awaiting_first_admin'])
          .executeTakeFirstOrThrow(),
      );
    }).catch((err) => {
      if (sqlState(err) === '23505') {
        throw problem('tenant.slug_taken', 409, 'A unit with this slug already exists.');
      }
      // `zveltio_tenant_no_cycle`: deeper than the tree may go.
      if (sqlState(err) === 'P0001') {
        throw problem('tenant.hierarchy_refused', 409, (err as Error).message);
      }
      throw err;
    });
    await provisionEnvironment(child.id, 'prod', 'Production', true);
    await provisionEnvironment(child.id, 'dev', 'Development', false);
    const made = { userId, resourceId: child.id, resourceType: 'tenant' };
    await auditLog(db, {
      ...made,
      type: 'tenant.created',
      tenantId: child.id,
      metadata: { slug: child.slug, parent_id: parentId, via: 'parent' },
    });
    await auditLog(db, {
      ...made,
      type: 'tenant.child_created',
      tenantId: parentId,
      metadata: { slug: child.slug },
    });
    // Whoever reads the parent's subtree now reaches it (DR-33).
    revalidateSocketsEverywhere();
    // The unit stands either way; an invitation the server refused is sent again.
    let invited = true;
    try {
      await inviteFirst(userId, child.id, {
        email: data.admin_email,
        name: data.admin_name,
        language: data.language,
      });
    } catch (err) {
      if (!(err instanceof ProblemException)) throw err;
      invited = false;
    }
    return c.json({ child, invited }, 201);
  });

  router.post(
    '/current/children/:id/invitation',
    zValidator('json', FirstAdminSchema),
    async (c) => {
      const { userId, parentId } = await administrator(c);
      const id = z.guid().safeParse(c.req.param('id'));
      const child = id.success
        ? await childrenOf(db, parentId)
            .select(['id', 'awaiting_first_admin'])
            .where('id', '=', id.data)
            .executeTakeFirst()
        : undefined;
      if (!child) throw problem('tenant.child_not_found', 404, 'No such unit below this one.');
      if (!child.awaiting_first_admin) throw alreadyAdministered();
      await inviteFirst(userId, child.id, c.req.valid('json'));
      // The same for every address, as for any invitation of a unit.
      return c.json({ success: true }, 201);
    },
  );
}
