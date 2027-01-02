import { type Context, Hono } from 'hono';
import { sqlState } from '../db/bun-sql-quirks.js';
import { guardSession } from '../lib/admin-guard.js';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { auditLog } from '../lib/audit.js';
import { storedEmail } from '../lib/auth-email.js';
// requireInstanceAdmin, not checkPermission: every route here is instance-level
// administration (create/suspend tenants, move members between them). The old
// gate asked for ('tenants','manage'), but the tenant_admin policy is
// ('*','*','*'), so any delegated tenant admin matched it — and the member
// routes take the tenant id from the URL without checking it is the caller's,
// so a tenant admin could make themselves owner of any other tenant.
import {
  activeMembership,
  DEFAULT_TENANT_ID,
  getCurrentDomain,
  getCurrentDomainOrNull,
  getEnforcer,
  invalidateUserPermCache,
  isGodUser,
  isTenantAdmin,
  lockShareTree,
  membershipStanding,
  pruneShares,
  purgeTenant,
  type RemovedShare,
  requireInstanceAdmin,
  revalidatePrincipalsEverywhere,
  revalidateSocketsEverywhere,
  shareRefusal,
  shareTriggerRefusal,
  syncSharePolicies,
  tenantAdmits,
  TenantPurgeRefused,
  type TenantPurgeResult,
} from '../lib/tenancy/index.js';
import { getStorage } from '../lib/storage/index.js';
import { keyList } from '../lib/security/index.js';
import {
  countAuditActivity,
  countMembers,
  getDataStats,
  listRoles,
  readAuditActivity,
} from '../lib/extensions/index.js';
import { effectiveTimeZone, isTimeZone } from '../lib/tenancy/index.js';
import { effectiveTheme, parseTheme, themeContrast, themeSchema } from '../lib/theme.js';
import { toJsonb } from '../lib/jsonb.js';
import { fieldError, problem } from '../lib/problem.js';
import {
  invalidateRateLimitCache,
  parseTenantLimitKey,
  pickTenantLimit,
  rateLimitTiers,
  tenantAdminsMayLimit,
} from '../middleware/rate-limit.js';
import { requireCollections } from '../lib/data/index.js';
import { inUnit } from '../lib/unit-members.js';
import { registerUnitChildRoutes } from './unit-children.js';
import { registerUnitMemberRoutes } from './unit-members.js';
import { registerVirtualSourceRoutes } from './virtual-collections.js';
import { deleteTenantlessUsers, type TenantlessUsers } from '../lib/users.js';
import {
  casbinTenantRole as casbinRole,
  addTenantMembership,
  grantTenantMembership,
  READ_SCOPES,
  SUBTREE_WRITE_READ_SCOPES,
  WRITE_SCOPES,
  revokeTenantMembership,
  TENANT_ROLES,
} from '../lib/identity.js';
import {
  provisionEnvironment,
  invalidateTenantCache,
  getUserTenants,
  getTenantEnvironments,
  enableRLS,
  getDefaultTenant,
} from '../lib/tenancy/index.js';

/** Roles a user can hold within a tenant. The Casbin role granted is
 * `tenant_<role>` (NAMESPACED so it never collides with the global `admin`/
 * `member` roles), granted in the tenant's domain. The role's PERMISSIONS are
 * global policies (migration 009); membership = "this user is <role> IN this
 * tenant", and per-tenant isolation comes from the grant's domain. */
// Lower case, as Postgres answers a uuid: ids are compared as text below.
// `guid`, not `uuid`: the default unit's id (…-000000000001) has no RFC version.
const TenantIdSchema = z.guid().transform((s) => s.toLowerCase());

// The reach rides on the assignment, never on the tenant: `scope_list` with
// `list` only, `write_scope` `subtree` only beside read_scope `subtree` | `org`
// (ADR 0075 d9), as the table's CHECKs say, refused here as a 400 instead. A
// reach is replaced whole, so `write_scope` comes with a `read_scope`.
const MemberSchema = z
  .object({
    user_email: z.string().email(),
    role: z.enum(TENANT_ROLES).default('member'),
    read_scope: z.enum(READ_SCOPES).optional(),
    scope_list: z.array(TenantIdSchema).min(1).max(1000).optional(),
    write_scope: z.enum(WRITE_SCOPES).optional(),
    /** Leave a membership that is there as it is: for an import that runs again. */
    if_absent: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.write_scope && !v.read_scope) {
      ctx.addIssue({ code: 'custom', path: ['write_scope'], message: 'only with read_scope' });
    }
    if (
      v.write_scope === 'subtree' &&
      v.read_scope &&
      !SUBTREE_WRITE_READ_SCOPES.includes(v.read_scope)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['write_scope'],
        message: '"subtree" only with read_scope "subtree" or "org"',
      });
    }
    if (v.read_scope === 'list' && !v.scope_list) {
      ctx.addIssue({
        code: 'custom',
        path: ['scope_list'],
        message: 'required with read_scope "list"',
      });
    }
    if (v.read_scope !== 'list' && v.scope_list) {
      ctx.addIssue({
        code: 'custom',
        path: ['scope_list'],
        message: 'only with read_scope "list"',
      });
    }
  });

const ParentIdSchema = TenantIdSchema.nullable();
/** How many units its administrators may create below it (ADR 0110). */
const ChildLimitSchema = z.number().int().min(0).max(1000);

const CreateTenantSchema = z.object({
  slug: z
    .string()
    .min(3)
    .max(50)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(200),
  admin_user_email: z.string().email(),
  parent_id: ParentIdSchema.optional(),
});

const CreateEnvironmentSchema = z.object({
  slug: z
    .string()
    .min(2)
    .max(30)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(100),
});

const DeleteTenantSchema = z.object({
  mode: z.enum(['archive', 'purge']),
  confirm: z.string().optional(),
  // A query string carries text; a JSON body may carry either.
  delete_users: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((v) => v === true || v === 'true'),
});

/** Thrown inside the create transaction so the tenant insert rolls back. */
class MissingTenantAdminError extends Error {}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function tenantsRoutes(db: Database, auth: any, poolDb: Database): Hono {
  const router = new Hono();

  /**
   * Does `userId` administer every tenant in `ids`: an `owner` or `admin`
   * assignment in force in each? God administers all. A unit's administrator
   * does not administer the units below it (the data belong to the subordinate),
   * so each one is named, never inferred from the tree.
   */
  const administersAll = async (userId: string, god: boolean, ids: readonly string[]) => {
    if (god) return true;
    const want = [...new Set(ids)];
    if (!want.length) return true;
    const r = await db
      .selectFrom('zv_tenant_users')
      .select(sql<number>`count(DISTINCT tenant_id)::int`.as('n'))
      .where('user_id', '=', userId)
      .where('tenant_id', 'in', want)
      .where('role', 'in', ['owner', 'admin'])
      .where(activeMembership())
      .executeTakeFirst();
    return r?.n === want.length;
  };

  /** A parent must exist and be live: an archived or closed unit takes no children. */
  const assertLiveParent = async (parentId: string) => {
    const p = await db
      .selectFrom('zv_tenants')
      .select(['status', 'closed_at'])
      .where('id', '=', parentId)
      .executeTakeFirst();
    if (!p)
      throw problem('tenant.parent_not_found', 422, `No tenant ${parentId} to be the parent.`);
    if (p.status !== 'active' || p.closed_at) {
      throw problem('tenant.parent_inactive', 422, `Tenant ${parentId} is not active.`);
    }
  };

  // Auth guard
  router.use('*', async (c, next) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    c.set('user' as any, session.user);
    await next();
  });

  registerUnitMemberRoutes(router, db);
  registerUnitChildRoutes(router, db);

  // GET /api/tenants — list all tenants (super-admin only)
  router.get('/', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    if (!(await requireInstanceAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    // `?slug=` answers "does it exist yet" for a seed that runs twice.
    const slug = c.req.query('slug');
    let q = db.selectFrom('zv_tenants').selectAll();
    if (slug !== undefined) q = q.where('slug', '=', slug);
    const tenants = await q.orderBy('created_at', 'desc').execute();

    return c.json({ tenants });
  });

  // GET /api/tenants/me — the units this person may stand in.
  //
  // This is the question a unit switcher asks, and it is not the one `GET /`
  // answers: that route is instance-admin only AND is itself scoped by RLS, so
  // it reports "which units exist inside the unit I am already in" — one,
  // always.
  //
  // An instance administrator gets every unit. They are the person who most
  // needs to move between units and, by construction, a member of none:
  // `zv_tenant_users` holds assignments, and a god user bypasses tenancy rather
  // than being enrolled in it. Answering from assignments alone returned an
  // empty list to exactly the caller this endpoint exists for.
  router.get('/me', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    // The unit this address answers from when a client names none.
    const current = c.get('tenant')?.slug ?? null;
    if (await requireInstanceAdmin(user.id)) {
      const all = await sql<{
        id: string;
        name: string;
        slug: string;
        parent_id: string | null;
      }>`SELECT id, name, slug, parent_id FROM zv_tenants
          WHERE closed_at IS NULL ORDER BY name`.execute(db);
      return c.json({ tenants: all.rows, current });
    }
    const tenants = await getUserTenants(user.id);
    // Someone assigned to no unit works in the default one, as the membership
    // gate decides (`tenantAdmits`): an empty list left a client no unit to name.
    if (
      tenants.length === 0 &&
      tenantAdmits(DEFAULT_TENANT_ID, await membershipStanding(db, user.id, DEFAULT_TENANT_ID))
    ) {
      return c.json({ tenants: [{ ...(await getDefaultTenant()), role: 'member' }], current });
    }
    return c.json({ tenants, current });
  });

  // POST /api/tenants — create new tenant
  router.post('/', zValidator('json', CreateTenantSchema), async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    const god = await isGodUser(user.id);
    if (!(await requireInstanceAdmin(user.id, god))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const data = c.req.valid('json');
    const parentId = data.parent_id ?? null;
    // A unit placed under another widens the reach of whoever reads that subtree,
    // so it is the parent's administrator's to place there.
    if (parentId) {
      await assertLiveParent(parentId);
      if (!(await administersAll(user.id, god, [parentId]))) {
        throw problem(
          'tenant.parent_not_administered',
          403,
          'Placing a tenant under another needs an administrator of the parent.',
        );
      }
    }

    // The tenant and its owner's membership go in together.
    //
    // A tenant row with no membership is a tenant NOBODY can reach: every route
    // is scoped by membership, so the person it was created for cannot open it
    // to fix it, and only an instance admin querying the table directly would
    // ever find out it exists. Ordering matters as much as atomicity here, which
    // is why the membership is written before provisioning rather than after —
    // a tenant that is reachable but missing an environment can be repaired by
    // the owner; the other way round cannot.
    const createTenantWithOwner = () =>
      db.transaction().execute(async (trx) => {
        const tenant = await trx
          .insertInto('zv_tenants')
          .values({ slug: data.slug, name: data.name, parent_id: parentId })
          .returningAll()
          .executeTakeFirst();
        if (!tenant) return null;

        const adminUser = await trx
          .selectFrom('user')
          .select(['id', 'emailVerified'])
          .where('email', '=', await storedEmail(trx, data.admin_user_email))
          .executeTakeFirst();

        // No owner, no tenant. The comment above says an unreachable tenant is
        // the failure to avoid — and this used to create one: `admin_user_email`
        // is validated as an email, never as a user that exists, so a typo
        // produced a tenant with no membership, no Casbin role, and a 201 saying
        // it had worked. Nobody could open it, and only somebody querying
        // `zv_tenants` directly would ever learn it was there.
        //
        // Refusing is the whole fix: a company is created together with the
        // person who administers it, or not at all.
        // THROW, not return. A `return` out of `db.transaction().execute()`
        // COMMITS — the insert above would stay, and the first version of this
        // fix did exactly that: it answered 400 and left the unreachable tenant
        // behind, which is the whole failure it was written to prevent. The test
        // caught it because it checks the table, not just the status code.
        if (!adminUser) throw new MissingTenantAdminError();

        await trx
          .insertInto('zv_tenant_users')
          .values({ tenant_id: tenant.id, user_id: adminUser.id, role: 'owner' })
          .execute();

        return { tenant, adminUserId: adminUser.id, confirmed: adminUser.emailVerified === true };
      });

    let created: Awaited<ReturnType<typeof createTenantWithOwner>>;
    try {
      created = await createTenantWithOwner();
    } catch (e) {
      if (e instanceof MissingTenantAdminError) {
        return c.json(
          {
            error:
              `No user with email "${data.admin_user_email}". A company is created together with ` +
              'the person who administers it — create that user first, then create the company.',
          },
          400,
        );
      }
      // Duplicate slug is a client error — Bun's SQL driver reports the
      if (sqlState(e) === '23505') {
        return c.json({ error: `A tenant with slug "${data.slug}" already exists` }, 409);
      }
      throw e;
    }

    if (!created) return c.json({ error: 'Failed to create tenant' }, 500);
    const { tenant, adminUserId, confirmed } = created;

    // Rows only, no `tenant_<slug>[_<env>]` schemas: isolation is RLS on
    // `tenant_id`, and nothing read them. Installs from before keep theirs;
    // purge drops them.
    await provisionEnvironment(tenant.id, 'prod', 'Production', true);
    await provisionEnvironment(tenant.id, 'dev', 'Development', false);

    if (adminUserId) {
      // Bridge to authorization: grant the Casbin `owner` role IN this tenant's
      // domain so the owner actually has per-tenant permissions (not just a
      // membership row). The owner role's permissions are global policies.
      //
      // Outside the transaction on purpose: Casbin writes through its own
      // adapter and would not roll back with us, so pretending it is part of
      // the same commit would be a lie. Membership is the durable fact; the
      // role grant is derived from it and re-grantable.
      const e = await getEnforcer();
      await e.addRoleForUser(adminUserId, casbinRole('owner'), tenant.id);
      await invalidateUserPermCache(adminUserId);
      await invalidateTenantCache(data.slug, tenant.id, adminUserId);
    }

    await auditLog(db, {
      type: 'tenant.created',
      userId: user?.id,
      resourceId: tenant.id,
      resourceType: 'tenant',
      tenantId: tenant.id,
      metadata: {
        slug: data.slug,
        name: data.name,
        owner_user_id: adminUserId ?? null,
        parent_id: parentId,
      },
    });
    // The parent's subtree readers now reach it: re-resolve their subscriptions (DR-33).
    if (parentId) revalidateSocketsEverywhere();

    return c.json({ tenant, environments: ['prod', 'dev'], email_verified: confirmed }, 201);
  });

  // PATCH /api/tenants/:id — update tenant
  router.patch('/:id', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    const id = c.req.param('id');
    const god = await isGodUser(user.id);
    if (!(await requireInstanceAdmin(user.id, god))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const body = await c.req.json();
    const allowed = ['name', 'status', 'settings'];
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const updateData: Record<string, any> = { updated_at: new Date() };
    for (const key of allowed) {
      if (body[key] !== undefined) updateData[key] = body[key];
    }

    if (body.child_limit !== undefined) {
      const limit = ChildLimitSchema.safeParse(body.child_limit);
      if (!limit.success) return c.json({ error: 'child_limit must be 0 to 1000' }, 400);
      updateData.child_limit = limit.data;
    }

    // Moving a unit: its administrator and the new parent's (attaching widens the
    // parent's subtree reach). Detaching needs the unit's alone — it only takes
    // the old parent's view away. The trigger refuses self-parenting and cycles.
    if (body.parent_id !== undefined) {
      const parent = ParentIdSchema.safeParse(body.parent_id);
      if (!parent.success) return c.json({ error: 'parent_id must be a tenant id or null' }, 400);
      const current = await db
        .selectFrom('zv_tenants')
        .select('parent_id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!current) return c.json({ error: 'Tenant not found' }, 404);
      if (parent.data !== current.parent_id) {
        if (parent.data) await assertLiveParent(parent.data);
        if (!(await administersAll(user.id, god, parent.data ? [id, parent.data] : [id]))) {
          throw problem(
            'tenant.parent_not_administered',
            403,
            parent.data
              ? 'Moving a tenant needs an administrator of the tenant and of the new parent.'
              : 'Detaching a tenant needs an administrator of the tenant.',
          );
        }
        updateData.parent_id = parent.data;
      }
    }

    // A move can make a share cross-tree or upward (ADR 0080 d3): those go in
    // the same transaction, so the tree and its shares never disagree.
    let prunedShares: RemovedShare[] = [];
    const updateTenant = () =>
      db.transaction().execute(async (trx) => {
        const row = await trx
          .updateTable('zv_tenants')
          .set(updateData)
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirst();
        if (row && 'parent_id' in updateData) {
          await lockShareTree(trx);
          prunedShares = await pruneShares(trx, id);
          await syncSharePolicies(
            trx,
            prunedShares.map((sh) => sh.collection),
          );
        }
        return row;
      });
    let updated: Awaited<ReturnType<typeof updateTenant>>;
    try {
      updated = await updateTenant();
    } catch (e) {
      // `zveltio_tenant_no_cycle` RAISEs (P0001): its own parent, a cycle, or deeper than 64.
      if ('parent_id' in updateData && sqlState(e) === 'P0001') {
        throw problem('tenant.hierarchy_refused', 409, (e as Error).message);
      }
      throw e;
    }

    if (!updated) return c.json({ error: 'Tenant not found' }, 404);
    await invalidateTenantCache(updated.slug, updated.id);
    // The tree and a status decide who reads what (DR-33): every subscription is
    // re-resolved, and one of a tenant no longer 'active' is closed.
    if (body.status !== undefined || 'parent_id' in updateData) revalidateSocketsEverywhere();

    // The field NAMES, and the status when it moved. `status` is the one that
    // decides whether every request for this firm is answered at all, so a
    // suspension should be answerable from the trail rather than inferred from
    // the row's current value.
    await auditLog(db, {
      type: 'tenant.updated',
      userId: user?.id,
      resourceId: id,
      tenantId: id,
      resourceType: 'tenant',
      metadata: {
        fields: Object.keys(updateData).filter((k) => k !== 'updated_at'),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...('parent_id' in updateData ? { parent_id: updateData.parent_id } : {}),
        ...('child_limit' in updateData ? { child_limit: updateData.child_limit } : {}),
      },
    });
    for (const sh of prunedShares) {
      await auditLog(db, {
        type: 'tenant.share_removed',
        userId: user?.id,
        resourceId: sh.id,
        resourceType: 'tenant_share',
        tenantId: sh.owner_tenant_id,
        metadata: { ...sh, reason: 'moved' },
      });
    }

    return c.json({ tenant: updated });
  });

  // DELETE /api/tenants/:id — archive or purge a tenant. God only: a purge is
  // irreversible and crosses every tenant's tables, which no delegated admin
  // role should reach. `mode` and `confirm` come from the query or a JSON body.
  //
  // archive: status 'deleted' (idempotent), data untouched, access refused by
  //   the tenant middleware; PATCH status 'active' undoes it. It does NOT
  //   cascade: child tenants keep their status and are listed in the answer.
  // purge: only an archived tenant with no child tenants, `confirm` equal to its
  //   slug. Every row it owns and the tenant row go in one transaction
  //   (lib/tenancy/tenant-purge.ts) that `purgeTenant` owns and has committed
  //   when it returns: `/api/tenants` opens no request transaction
  //   (TXN_SKIP_PREFIXES), and `purgeTenant` refuses to join one. So its media
  //   objects go after the commit, where a failure is reported and not fatal —
  //   the rows naming them are already gone. `delete_users=true` also deletes
  //   the members left in no tenant and with no grant outside it (lib/users.ts
  //   `deleteTenantlessUsers`), in a transaction of its own after the purge's,
  //   one savepoint per user.
  router.delete('/:id', async (c) => {
    const user = c.get('user' as never) as { id: string };
    if (!(await isGodUser(user.id))) return c.json({ error: 'Forbidden' }, 403);
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = DeleteTenantSchema.safeParse({
      mode: c.req.query('mode') ?? body.mode,
      confirm: c.req.query('confirm') ?? body.confirm,
      delete_users: c.req.query('delete_users') ?? body.delete_users,
    });
    if (!parsed.success) {
      const onFlag = parsed.error.issues.some((i) => i.path[0] === 'delete_users');
      return c.json(
        {
          error: onFlag
            ? 'delete_users must be true or false'
            : "mode must be 'archive' or 'purge'",
        },
        400,
      );
    }
    if (parsed.data.delete_users && parsed.data.mode !== 'purge') {
      return c.json({ error: 'delete_users applies to mode=purge only' }, 400);
    }
    if (id === DEFAULT_TENANT_ID) {
      return c.json({ error: 'The default tenant cannot be archived or purged.' }, 409);
    }

    if (parsed.data.mode === 'archive') {
      const tenant = await db
        .updateTable('zv_tenants')
        .set({ status: 'deleted', updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirst();
      if (!tenant) return c.json({ error: 'Tenant not found' }, 404);
      await invalidateTenantCache(tenant.slug, tenant.id);
      // Its open sockets and streams too, on every instance — see `stillInTenant`.
      revalidatePrincipalsEverywhere();
      const children = await db
        .selectFrom('zv_tenants')
        .select(['id', 'slug', 'status'])
        .where('parent_id', '=', id)
        .execute();
      await auditLog(db, {
        type: 'tenant.archived',
        tenantId: id,
        userId: user.id,
        resourceId: id,
        resourceType: 'tenant',
        metadata: { slug: tenant.slug, child_tenants_unaffected: children.map((t) => t.slug) },
      });
      return c.json({ mode: 'archive', tenant, child_tenants: children });
    }

    let result: TenantPurgeResult;
    try {
      result = await purgeTenant(db, id, parsed.data.confirm);
    } catch (e) {
      if (e instanceof TenantPurgeRefused) return c.json({ error: e.message }, e.status);
      throw e;
    }
    const { slug } = result.tenant;

    const storage = getStorage();
    const files = { deleted: 0, failed: [] as string[] };
    const objects = [
      ...result.storagePaths.map((path) => ({ path, remove: () => storage.delete(path) })),
      ...result.openUploads.map(({ path, storeUploadId }) => ({
        path,
        remove: () => storage.abortParts(path, storeUploadId),
      })),
    ];
    for (const { path, remove } of objects) {
      try {
        if (!storage.isConfigured()) throw new Error('storage is not configured');
        await remove();
        files.deleted++;
      } catch (err) {
        console.error(`[tenants] purge ${slug}: could not delete object ${path}:`, err);
        files.failed.push(path);
      }
    }

    // Grants in the tenant's domain, and every cache that still maps its slug,
    // id or members to it — a slug re-used by a new tenant must not resolve here.
    const warnings: string[] = [];
    try {
      const e = await getEnforcer();
      await e.removeFilteredGroupingPolicy(2, id);
      await e.removeFilteredPolicy(1, id);
    } catch (err) {
      warnings.push(
        `Casbin rules in the tenant's domain were not removed: ${(err as Error).message}`,
      );
    }
    await invalidateTenantCache(slug, id);
    revalidatePrincipalsEverywhere();
    for (const memberId of result.memberIds) {
      await invalidateUserPermCache(memberId);
      await invalidateTenantCache(slug, id, memberId);
    }

    let users: TenantlessUsers | undefined;
    if (parsed.data.delete_users) {
      users = await deleteTenantlessUsers(db, poolDb, result.tenant, result.memberIds, user.id);
    }

    await auditLog(db, {
      type: 'tenant.purged',
      // The tenant is gone, and its rows with it: the instance's record.
      tenantId: null,
      userId: user.id,
      resourceId: id,
      resourceType: 'tenant',
      metadata: {
        slug,
        deleted: result.deleted,
        dropped_schemas: result.droppedSchemas,
        files_deleted: files.deleted,
        files_failed: files.failed.length,
        ...(users ? { deleted_users: users.deleted, users_failed: users.failed.length } : {}),
      },
    });

    return c.json({
      mode: 'purge',
      tenant: result.tenant,
      deleted: result.deleted,
      dropped_schemas: result.droppedSchemas,
      files,
      warnings,
      ...(users ? { users } : {}),
    });
  });

  // GET /api/tenants/:id/environments — list environments
  router.get('/:id/environments', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    const id = c.req.param('id');
    const isSuperAdmin = await requireInstanceAdmin(user.id);

    if (!isSuperAdmin) {
      const membership = await db
        .selectFrom('zv_tenant_users')
        .select('role')
        .where('tenant_id', '=', id)
        .where('user_id', '=', user.id)
        .where(activeMembership())
        .executeTakeFirst();
      if (!membership) return c.json({ error: 'Forbidden' }, 403);
    }

    const environments = await getTenantEnvironments(id);
    return c.json({ environments });
  });

  // POST /api/tenants/:id/enable-rls/:collection
  router.post('/:id/enable-rls/:collection', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    if (!(await requireInstanceAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const collection = c.req.param('collection').replace(/^zvd_/, '');
    await requireCollections(db, [collection], 'collection', 404);
    const tableName = `zvd_${collection}`;

    await enableRLS(tableName);
    await auditLog(db, {
      type: 'tenant.rls_enabled',
      // A policy on a table every tenant shares.
      tenantId: null,
      userId: user?.id,
      resourceId: tableName,
      resourceType: 'collection',
      metadata: { tenant_id: c.req.param('id'), collection },
    });
    return c.json({ success: true, table: tableName, rls: 'enabled' });
  });

  // POST /api/tenants/:id/environments — create new environment
  router.post('/:id/environments', zValidator('json', CreateEnvironmentSchema), async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    const id = c.req.param('id');
    if (!(await requireInstanceAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const { slug, name } = c.req.valid('json');

    const tenant = await db
      .selectFrom('zv_tenants')
      .select(['id', 'slug'])
      .where('id', '=', id)
      .executeTakeFirst();

    if (!tenant) return c.json({ error: 'Tenant not found' }, 404);

    await provisionEnvironment(tenant.id, slug, name, false);
    await auditLog(db, {
      type: 'tenant.updated',
      userId: user?.id,
      resourceId: c.req.param('id'),
      resourceType: 'tenant_environment',
      tenantId: tenant.id,
      metadata: { environment: slug },
    });

    // `schema` stays for clients that read it; an environment has none since 043.
    return c.json({ success: true, schema: null }, 201);
  });

  // ── Membership + per-tenant roles ──────────────────────────────────────────
  // The control plane for per-tenant RBAC: a member's `role` is also granted as
  // a Casbin role IN the tenant's domain, so the same user can be e.g. admin in
  // tenant A and viewer in tenant B. Role PERMISSIONS are global policies
  // (managed via /api/permissions); membership scopes WHICH tenant they apply in.

  // GET /api/tenants/:id/members — list members (user + per-tenant role)
  router.get('/:id/members', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    if (!(await requireInstanceAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const members = await db
      .selectFrom('zv_tenant_users as tu')
      .innerJoin('user as u', 'u.id', 'tu.user_id')
      .select([
        'tu.user_id',
        'u.email',
        'u.name',
        'tu.role',
        'tu.joined_at',
        'tu.read_scope',
        sql<string[] | null>`tu.scope_list::text[]`.as('scope_list'),
        'tu.write_scope',
      ])
      .where('tu.tenant_id', '=', c.req.param('id'))
      .orderBy('tu.joined_at', 'asc')
      .execute();
    return c.json({ members });
  });

  // POST /api/tenants/:id/members — add a user to a tenant with a role
  router.post('/:id/members', zValidator('json', MemberSchema), async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    const god = await isGodUser(user.id);
    if (!(await requireInstanceAdmin(user.id, god))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const tenantId = c.req.param('id');
    const { user_email, role, read_scope, scope_list, write_scope, if_absent } =
      c.req.valid('json');

    const tenant = await db
      .selectFrom('zv_tenants')
      .select(['id', 'slug'])
      .where('id', '=', tenantId)
      .executeTakeFirst();
    if (!tenant) return c.json({ error: 'Tenant not found' }, 404);

    const target = await db
      .selectFrom('user')
      .select(['id', 'emailVerified'])
      .where('email', '=', await storedEmail(db, user_email))
      .executeTakeFirst();
    if (!target) return c.json({ error: `No user with email ${user_email}` }, 404);

    // Reach is granted only over units the granter administers: `org` reads every
    // tenant, so god alone; `subtree` every unit below this one, as it is now;
    // `list` each unit named. `write_scope` `subtree` writes only units the
    // read reach already covers (`subtree`: the same set; `org`: god alone).
    if (read_scope === 'org' && !god) {
      throw problem('tenant.reach_not_administered', 403, 'Only god grants read_scope "org".');
    }
    let over: string[] = [];
    if (read_scope === 'subtree') {
      over = (
        await sql<{ id: string }>`
          SELECT s::text AS id FROM zveltio_tenant_subtree(${tenant.id}::uuid) AS s`.execute(db)
      ).rows.map((r) => r.id);
    } else if (read_scope === 'list' && scope_list) {
      over = [...new Set(scope_list)];
      const known = await db
        .selectFrom('zv_tenants')
        .select('id')
        .where('id', 'in', over)
        .execute();
      const missing = over.filter((x) => !known.some((k) => k.id === x));
      if (missing.length) {
        throw problem(
          'tenant.scope_list_unknown',
          422,
          'scope_list names no such tenant.',
          missing.map((x) =>
            fieldError(['scope_list', scope_list.indexOf(x)], `No tenant ${x}.`, 'not_found'),
          ),
        );
      }
    }
    if (!(await administersAll(user.id, god, over))) {
      throw problem(
        'tenant.reach_not_administered',
        403,
        `read_scope "${read_scope}" reaches tenants you do not administer.`,
      );
    }

    // Upsert membership. Adding someone means "a member from now on": a row
    // that lapsed (`valid_to` passed) or has not started yet is reopened, or the
    // 201 below would describe a member every membership check refuses.
    // The Casbin grant in the tenant's domain is replaced to match.
    const opts = {
      invitedBy: user.id,
      reach: read_scope
        ? { read_scope, scope_list: scope_list ?? null, write_scope: write_scope ?? 'self' }
        : undefined,
    } as const;
    const reach = await inUnit(tenant.id, (trx) =>
      if_absent
        ? addTenantMembership(trx, tenant, target.id, role, opts)
        : grantTenantMembership(trx, tenant, target.id, role, { ...opts, reopen: true }),
    );
    // False: nobody has shown that this account belongs to the owner of the address.
    const email_verified = target.emailVerified === true;
    if (!reach) {
      const kept = await db
        .selectFrom('zv_tenant_users')
        .select([
          'role',
          'read_scope',
          sql<string[] | null>`scope_list::text[]`.as('scope_list'),
          'write_scope',
        ])
        .where('tenant_id', '=', tenant.id)
        .where('user_id', '=', target.id)
        .executeTakeFirst();
      return c.json({ success: true, user_id: target.id, email_verified, ...kept }, 200);
    }
    // Their open subscriptions read through the old reach until re-resolved (DR-33).
    if (read_scope) revalidateSocketsEverywhere(target.id);

    await auditLog(db, {
      type: 'tenant.member_added',
      tenantId,
      userId: user.id,
      resourceId: target.id,
      resourceType: 'tenant_member',
      metadata: { tenant_id: tenantId, tenant_slug: tenant.slug, role, ...reach },
    });

    return c.json({ success: true, user_id: target.id, email_verified, role, ...reach }, 201);
  });

  // DELETE /api/tenants/:id/members/:userId — remove a member + their per-tenant roles
  router.delete('/:id/members/:userId', async (c) => {
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = (c as any).get('user');
    if (!(await requireInstanceAdmin(user.id))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    const tenantId = c.req.param('id');
    const targetId = c.req.param('userId');

    const tenant = await db
      .selectFrom('zv_tenants')
      .select('slug')
      .where('id', '=', tenantId)
      .executeTakeFirst();
    // Every role in this tenant's domain goes too, not only the `tenant_*` grades.
    await inUnit(tenantId, (trx) =>
      revokeTenantMembership(trx, { id: tenantId, slug: tenant?.slug ?? null }, targetId),
    );

    await auditLog(db, {
      type: 'tenant.member_removed',
      tenantId,
      userId: user.id,
      resourceId: targetId,
      resourceType: 'tenant_member',
      metadata: { tenant_id: tenantId, tenant_slug: tenant?.slug ?? null },
    });

    return c.json({ success: true });
  });

  // ── Shares (ADR 0080 slice a) ──────────────────────────────────────────────
  // A unit shares one collection with another unit of its tree. Stored and
  // administered here; the reach publishes the grantee's live shares and a
  // shared collection's policy reads them (slice b). A collection's first share
  // and the removal of its last rewrite its read policy in the same transaction.
  // Gate as for granting reach: an instance administrator who administers the
  // unit named in the URL (`shared-with-me`: any member of it). The grantee
  // need not consent.

  const ShareSchema = z.object({
    grantee_tenant_id: TenantIdSchema,
    collection: z.string().min(1).max(63),
    access: z.enum(['read', 'read_write']),
    expires_at: z.coerce
      .date()
      .refine((d) => d.getTime() > Date.now(), 'must be in the future')
      .nullable()
      .optional(),
  });

  /** The admin gate of every share route: `unit` is the one the caller must administer. */
  const shareGate = async (userId: string, unit: string) => {
    const god = await isGodUser(userId);
    if (!(await requireInstanceAdmin(userId, god))) return false;
    if (!(await administersAll(userId, god, [unit]))) {
      throw problem(
        'tenant.share_not_administered',
        403,
        'Sharing needs an administrator of the unit named in the URL.',
      );
    }
    return true;
  };

  /** The 422 for a share the tree refuses, from the route's check or the trigger's. */
  const refuseShare = (refusal: 'cross_tree' | 'upward' | null) => {
    if (refusal === 'cross_tree') {
      throw problem(
        'tenant.share_cross_tree',
        422,
        'A share stays inside one tree: the two units must have the same root.',
      );
    }
    if (refusal === 'upward') {
      throw problem(
        'tenant.share_upward',
        422,
        'A share does not go upward: the grantee may not be an ancestor of the sharing unit.',
      );
    }
  };

  const sessionUser = (c: Context) => c.get('user' as never) as unknown as { id: string };

  const shareCols = [
    'id',
    'owner_tenant_id',
    'grantee_tenant_id',
    'collection',
    'access',
    'expires_at',
    'created_by',
    'created_at',
  ] as const;
  // Both unit names ride along so a client need not look them up (additive).
  const listShares = (col: 'owner_tenant_id' | 'grantee_tenant_id', unitId: string) =>
    db
      .selectFrom('zv_tenant_shares as s')
      .innerJoin('zv_tenants as o', 'o.id', 's.owner_tenant_id')
      .innerJoin('zv_tenants as g', 'g.id', 's.grantee_tenant_id')
      .select([
        ...shareCols.map((k) => `s.${k}` as const),
        'o.name as owner_tenant_name',
        'g.name as grantee_tenant_name',
      ])
      .where(`s.${col}`, '=', unitId)
      .orderBy('s.created_at', 'asc')
      .execute();

  // GET /api/tenants/:id/shares — what this unit shares out
  router.get('/:id/shares', async (c) => {
    const user = sessionUser(c);
    const id = TenantIdSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Tenant not found' }, 404);
    if (!(await shareGate(user.id, id.data))) return c.json({ error: 'Forbidden' }, 403);
    return c.json({ shares: await listShares('owner_tenant_id', id.data) });
  });

  // GET /api/tenants/:id/shared-with-me — what other units share with this one.
  // Read-only, for any member of the unit (ADR 0080 amendment, owner 2026-12-14):
  // the reader who needs to know why a collection shows another unit's rows.
  // Member as every door asks it (`tenantAdmits`): a membership in force in
  // `:id` itself — a parent unit's member, even with `subtree` reach, cannot
  // stand in `:id` and is not one. A key never reaches here (session guard).
  // Who in the owner unit made a share is for the unit's administrators.
  router.get('/:id/shared-with-me', async (c) => {
    const user = sessionUser(c);
    const id = TenantIdSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Tenant not found' }, 404);
    const admin = await administersAll(user.id, await isGodUser(user.id), [id.data]);
    if (!admin && !tenantAdmits(id.data, await membershipStanding(db, user.id, id.data))) {
      throw problem('tenant.membership_required', 403, 'You are not a member of this tenant.');
    }
    const shares = await listShares('grantee_tenant_id', id.data);
    return c.json({ shares: admin ? shares : shares.map((s) => ({ ...s, created_by: null })) });
  });

  // POST /api/tenants/:id/shares — share (upsert on grantee + collection + owner)
  router.post('/:id/shares', zValidator('json', ShareSchema), async (c) => {
    const user = sessionUser(c);
    const owner = TenantIdSchema.safeParse(c.req.param('id'));
    if (!owner.success) return c.json({ error: 'Tenant not found' }, 404);
    if (!(await shareGate(user.id, owner.data))) return c.json({ error: 'Forbidden' }, 403);
    const body = c.req.valid('json');
    const grantee = body.grantee_tenant_id;

    const units = await db
      .selectFrom('zv_tenants')
      .select('id')
      .where('id', 'in', [owner.data, grantee])
      .execute();
    if (!units.some((u) => u.id === owner.data)) return c.json({ error: 'Tenant not found' }, 404);
    if (grantee === owner.data) {
      throw problem('tenant.share_self', 422, 'A unit cannot share a collection with itself.', [
        fieldError(['grantee_tenant_id'], 'is the sharing unit', 'invalid'),
      ]);
    }
    if (!units.some((u) => u.id === grantee)) {
      throw problem('tenant.share_grantee_not_found', 422, `No tenant ${grantee}.`, [
        fieldError(['grantee_tenant_id'], `No tenant ${grantee}.`, 'not_found'),
      ]);
    }
    const coll = await db
      .selectFrom('zvd_collections')
      .select('name')
      .where('name', '=', body.collection)
      .executeTakeFirst();
    if (!coll) {
      throw problem('tenant.share_collection_not_found', 422, `No collection ${body.collection}.`, [
        fieldError(['collection'], `No collection ${body.collection}.`, 'not_found'),
      ]);
    }
    // Check and write under the tree lock, so a concurrent move cannot slip a
    // refused share past its own cleanup (ADR 0080 d3).
    const { inserted, ...share } = await db.transaction().execute(async (trx) => {
      await lockShareTree(trx);
      refuseShare(await shareRefusal(trx, owner.data, grantee));

      const row = await trx
        .insertInto('zv_tenant_shares')
        .values({
          owner_tenant_id: owner.data,
          grantee_tenant_id: grantee,
          collection: body.collection,
          access: body.access,
          expires_at: body.expires_at ?? null,
          created_by: user.id,
        })
        .onConflict((oc) =>
          oc
            .columns(['grantee_tenant_id', 'collection', 'owner_tenant_id'])
            .doUpdateSet({ access: body.access, expires_at: body.expires_at ?? null }),
        )
        .returning([...shareCols, sql<boolean>`xmax = 0`.as('inserted')])
        .executeTakeFirstOrThrow()
        .catch((err: unknown) => {
          // The database's own copy of the check (migration 150's trigger).
          refuseShare(shareTriggerRefusal(err));
          throw err;
        });
      await syncSharePolicies(trx, [body.collection]);
      return row;
    });

    // Committed: every open subscription is re-resolved with the share as it
    // now stands (ADR 0080 d5), here and on every other instance.
    revalidateSocketsEverywhere();
    await auditLog(db, {
      type: inserted ? 'tenant.share_added' : 'tenant.share_changed',
      userId: user.id,
      resourceId: share.id,
      resourceType: 'tenant_share',
      tenantId: owner.data,
      metadata: {
        owner_tenant_id: owner.data,
        grantee_tenant_id: grantee,
        collection: body.collection,
        access: body.access,
        expires_at: share.expires_at,
      },
    });
    return c.json({ share }, inserted ? 201 : 200);
  });

  // DELETE /api/tenants/:id/shares/:shareId — stop sharing
  router.delete('/:id/shares/:shareId', async (c) => {
    const user = sessionUser(c);
    const owner = TenantIdSchema.safeParse(c.req.param('id'));
    const shareId = z.string().uuid().safeParse(c.req.param('shareId'));
    if (!owner.success || !shareId.success) return c.json({ error: 'Share not found' }, 404);
    if (!(await shareGate(user.id, owner.data))) return c.json({ error: 'Forbidden' }, 403);
    const gone = await db.transaction().execute(async (trx) => {
      await lockShareTree(trx);
      const row = await trx
        .deleteFrom('zv_tenant_shares')
        .where('id', '=', shareId.data)
        .where('owner_tenant_id', '=', owner.data)
        .returning(['id', 'grantee_tenant_id', 'collection', 'access'])
        .executeTakeFirst();
      if (row) await syncSharePolicies(trx, [row.collection]);
      return row;
    });
    if (!gone) return c.json({ error: 'Share not found' }, 404);
    revalidateSocketsEverywhere();
    await auditLog(db, {
      type: 'tenant.share_removed',
      userId: user.id,
      resourceId: gone.id,
      resourceType: 'tenant_share',
      tenantId: owner.data,
      metadata: {
        owner_tenant_id: owner.data,
        grantee_tenant_id: gone.grantee_tenant_id,
        collection: gone.collection,
        access: gone.access,
        reason: 'deleted',
      },
    });
    return c.json({ success: true });
  });

  // ── The request tenant's own rate limits ─────────────────────────────────
  //
  // When god allows it (`PUT /api/admin/rate-limits/tenant-admins`), a tenant's
  // admin sets `tenant-self:<tier>:<tenant>`. The limiter counts it as a second
  // bucket next to the instance's, so it can only tighten: a larger number than
  // the instance's limit changes nothing. Always the request tenant, never one
  // named in the URL.
  const ownKey = (tier: string) => `tenant-self:${tier}:${getCurrentDomain()}`;

  router.get('/current/rate-limits', async (c) => {
    const user = c.get('user' as never) as { id: string };
    if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
    const tenant = getCurrentDomain();
    const tiers = rateLimitTiers();
    const rows = await db
      .selectFrom('zv_rate_limit_configs')
      .select(['key_prefix', 'window_ms', 'max_requests'])
      .where('is_active', '=', true)
      .where((eb) =>
        eb.or([
          eb('key_prefix', 'like', 'tenant:%'),
          eb('key_prefix', 'like', `tenant-self:%:${tenant}`),
        ]),
      )
      .execute();
    return c.json({
      enabled: await tenantAdminsMayLimit(db),
      limits: tiers.map((tier) => {
        const own = rows.find((r) => r.key_prefix === ownKey(tier));
        return {
          tier,
          // What the instance holds this tenant to; null = no tenant limit.
          instance: pickTenantLimit(rows, tier, tenant),
          own: own ? { windowMs: own.window_ms, max: own.max_requests } : null,
        };
      }),
    });
  });

  router.put(
    '/current/rate-limits/:tier',
    zValidator(
      'json',
      z.object({
        window_ms: z.number().int().min(1000).max(3_600_000),
        max_requests: z.number().int().min(1).max(100_000),
      }),
    ),
    async (c) => {
      const user = c.get('user' as never) as { id: string };
      if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
      if (!(await tenantAdminsMayLimit(db))) {
        return c.json({ error: 'Rate limits are managed by the instance administrator' }, 403);
      }
      const key = ownKey(c.req.param('tier'));
      if (!parseTenantLimitKey(key, true)) return c.json({ error: 'Unknown tier' }, 400);
      const { window_ms, max_requests } = c.req.valid('json');
      await db
        .insertInto('zv_rate_limit_configs')
        .values({ key_prefix: key, window_ms, max_requests, updated_by: user.id })
        .onConflict((oc) =>
          oc
            .column('key_prefix')
            .doUpdateSet({ window_ms, max_requests, updated_by: user.id, updated_at: new Date() }),
        )
        .execute();
      await auditLog(db, {
        type: 'settings.changed',
        userId: user.id,
        resourceId: key,
        resourceType: 'rate_limit',
        metadata: { window_ms, max_requests },
      });
      invalidateRateLimitCache(key);
      return c.json({ key_prefix: key, window_ms, max_requests });
    },
  );

  router.delete('/current/rate-limits/:tier', async (c) => {
    const user = c.get('user' as never) as { id: string };
    if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
    if (!(await tenantAdminsMayLimit(db))) {
      return c.json({ error: 'Rate limits are managed by the instance administrator' }, 403);
    }
    const key = ownKey(c.req.param('tier'));
    if (!parseTenantLimitKey(key, true)) return c.json({ error: 'Unknown tier' }, 400);
    await db.deleteFrom('zv_rate_limit_configs').where('key_prefix', '=', key).execute();
    await auditLog(db, {
      type: 'settings.changed',
      userId: user.id,
      resourceId: key,
      resourceType: 'rate_limit',
      metadata: { removed: true },
    });
    invalidateRateLimitCache(key);
    return c.json({ success: true });
  });

  // The request tenant's facts for its administrator's home (ADR 0065): what
  // `lib/extensions/tenant-facts.ts` computes, each scoped by the engine to the
  // request's tenant. The root tenant's administrator is the instance's, so
  // there (and where no tenant resolved) the instance gate; elsewhere the
  // tenant's. `guardSession` refuses a key (403): a person's home, not a
  // program's. `last_backup` is the instance's, so only to an instance admin.
  // "today" is since UTC midnight.
  router.get('/current/overview', async (c) => {
    const user = c.get('user' as never) as { id: string };
    const tenant = getCurrentDomainOrNull();
    const root = tenant === null || tenant === DEFAULT_TENANT_ID;
    if (!(await (root ? requireInstanceAdmin(user.id) : isTenantAdmin(user.id)))) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    // Only god passes the gate with no tenant resolved: there is none to describe.
    if (tenant === null) return c.json({ error: 'Tenant not found' }, 404);
    const midnight = new Date();
    midnight.setUTCHours(0, 0, 0, 0);
    const [members, data, today, recent, roles, instanceAdmin] = await Promise.all([
      countMembers(),
      getDataStats(),
      countAuditActivity({ since: midnight }),
      readAuditActivity({ limit: 6 }),
      listRoles(),
      requireInstanceAdmin(user.id),
    ]);
    const lastBackup = instanceAdmin
      ? (
          await sql<{ ts: Date | null }>`
            SELECT MAX(created_at) AS ts FROM zv_backups WHERE status = 'completed'
          `.execute(db)
        ).rows[0]?.ts
      : null;
    return c.json({
      members,
      data,
      activity: { today, recent },
      roles,
      encryption: keyList('field').currentOk,
      last_audit_entry: recent[0]?.created_at ?? null,
      last_backup: lastBackup ? new Date(lastBackup).toISOString() : null,
    });
  });

  // The tenant's own time zone: what "today" means for its records. `timezone`
  // is the tenant's setting (null = the instance's); `effective` what applies.
  router.get('/current/timezone', async (c) => {
    const user = c.get('user' as never) as { id: string };
    if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
    const id = getCurrentDomain();
    const row = await db
      .selectFrom('zv_tenants')
      .select(sql<string | null>`settings->>'timezone'`.as('timezone'))
      .where('id', '=', id)
      .executeTakeFirst();
    return c.json({
      timezone: row?.timezone ?? null,
      effective: await effectiveTimeZone(db, id),
    });
  });

  router.put(
    '/current/timezone',
    zValidator('json', z.object({ timezone: z.string().refine(isTimeZone).nullable() })),
    async (c) => {
      const user = c.get('user' as never) as { id: string };
      if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
      const id = getCurrentDomain();
      const { timezone } = c.req.valid('json');
      // One key, in place: the rest of `settings` is not the tenant admin's to rewrite.
      const updated = await db
        .updateTable('zv_tenants')
        .set({
          settings:
            timezone === null
              ? sql`COALESCE(settings, '{}'::jsonb) - 'timezone'`
              : sql`jsonb_set(COALESCE(settings, '{}'::jsonb), '{timezone}', to_jsonb(${timezone}::text))`,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .returning(['slug'])
        .executeTakeFirst();
      if (!updated) return c.json({ error: 'Tenant not found' }, 404);
      await invalidateTenantCache(updated.slug, id);
      await auditLog(db, {
        type: 'settings.changed',
        userId: user.id,
        resourceId: id,
        resourceType: 'tenant_timezone',
        tenantId: id,
        metadata: { timezone },
      });
      return c.json({ timezone, effective: await effectiveTimeZone(db, id) });
    },
  );

  // The tenant's own theme (ADR 0007): `theme` is the tenant's (null = the
  // instance's), `effective` what its pages render with.
  router.get('/current/theme', async (c) => {
    const user = c.get('user' as never) as { id: string };
    if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
    const id = getCurrentDomain();
    const row = await db
      .selectFrom('zv_tenants')
      .select(sql<unknown>`settings->'theme'`.as('theme'))
      .where('id', '=', id)
      .executeTakeFirst();
    return c.json({
      theme: parseTheme(row?.theme),
      effective: await effectiveTheme(db, id),
    });
  });

  router.put(
    '/current/theme',
    zValidator('json', z.object({ theme: themeSchema.nullable() })),
    async (c) => {
      const user = c.get('user' as never) as { id: string };
      if (!(await isTenantAdmin(user.id))) return c.json({ error: 'Forbidden' }, 403);
      const id = getCurrentDomain();
      const { theme } = c.req.valid('json');
      const warnings = themeContrast(theme, '/theme');
      const updated = await db
        .updateTable('zv_tenants')
        .set({
          settings:
            theme === null
              ? sql`COALESCE(settings, '{}'::jsonb) - 'theme'`
              : sql`jsonb_set(COALESCE(settings, '{}'::jsonb), '{theme}', ${toJsonb(theme)})`,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .returning(['slug'])
        .executeTakeFirst();
      if (!updated) return c.json({ error: 'Tenant not found' }, 404);
      await invalidateTenantCache(updated.slug, id);
      await auditLog(db, {
        type: 'settings.changed',
        userId: user.id,
        resourceId: id,
        resourceType: 'tenant_theme',
        tenantId: id,
        metadata: { cleared: theme === null },
      });
      return c.json({
        theme,
        effective: await effectiveTheme(db, id),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    },
  );

  registerVirtualSourceRoutes(router);

  return router;
}
