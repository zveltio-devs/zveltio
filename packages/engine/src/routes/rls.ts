import { type Context, Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { checkPermission, requireInstanceAdmin } from '../lib/tenancy/index.js';
import {
  listRlsPolicies,
  createRlsPolicy,
  updateRlsPolicy,
  deleteRlsPolicy,
} from '../lib/tenancy/index.js';
import { guardAdmin } from '../lib/admin-guard.js';
import { auditLog } from '../lib/audit.js';
import { queueRuleIndexes, requireCollections } from '../lib/data/index.js';

// No `.default()` here: zod applies one inside `.partial()` too, so an edit that
// named only `is_enabled` turned a `neq` rule into `eq`, and one that named only
// the description switched a disabled rule on.
const PolicyFields = z.object({
  collection: z.string().min(1).max(128),
  role: z.string().min(1).max(128),
  filter_field: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'Invalid field name'),
  filter_op: z.enum(['eq', 'neq', 'in', 'not_in']),
  // The four sources the resolvers actually know, spelled out.
  //
  // `z.string()` accepted anything, and `user.id` — a dot instead of an
  // underscore — was stored happily and then resolved to nothing, so the rule
  // existed, was listed as enabled, and hid no rows. A harness test posted
  // exactly that and asserted 201 for as long as it has existed.
  filter_value_source: z
    .string()
    .min(1)
    .max(256)
    .refine(
      (v) => v === 'user_id' || v === 'user_email' || v === 'user_role' || v.startsWith('static:'),
      { message: 'must be user_id, user_email, user_role, or static:<value>' },
    ),
  is_enabled: z.boolean(),
  description: z.string().max(512).optional(),
});
const PolicySchema = PolicyFields.extend({
  filter_op: PolicyFields.shape.filter_op.default('eq'),
  is_enabled: PolicyFields.shape.is_enabled.default(true),
});

/**
 * A rule the layers cannot agree on is refused with the reason, not stored and
 * left to mean three different things. Anything else is rethrown.
 */
function refuseUnenforceable(c: Context, err: unknown): Response {
  if ((err as Error).name !== 'UnenforceableRuleError') throw err;
  return c.json(
    {
      error: 'This rule cannot be enforced',
      detail: (err as Error).message,
      code: 'unenforceable_rls_rule',
    },
    400,
  );
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function rlsRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // GET /api/admin/rls — list all policies
  app.get('/', async (c) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;

    const policies = await listRlsPolicies();
    return c.json({ policies });
  });

  // POST /api/admin/rls — create policy
  app.post('/', zValidator('json', PolicySchema), async (c) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;

    const data = c.req.valid('json');
    if (data.collection !== '*') await requireCollections(db, [data.collection], 'collection');
    try {
      const policy = await createRlsPolicy(data);
      await queueRuleIndexes(db, data.collection);
      await auditLog(db, {
        type: 'rls_rule.created',
        tenantId: null,
        userId: user.id,
        resourceId: policy?.id,
        resourceType: 'rls_rule',
        metadata: data,
      });
      return c.json({ policy }, 201);
    } catch (err) {
      return refuseUnenforceable(c, err);
    }
  });

  // PATCH /api/admin/rls/:id — update policy
  app.patch('/:id{[0-9a-fA-F-]{36}}', zValidator('json', PolicyFields.partial()), async (c) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;

    const id = c.req.param('id');
    const data = c.req.valid('json');
    if (data.collection !== undefined && data.collection !== '*') {
      await requireCollections(db, [data.collection], 'collection');
    }
    let policy: Awaited<ReturnType<typeof updateRlsPolicy>>;
    try {
      policy = await updateRlsPolicy(id, data);
    } catch (err) {
      return refuseUnenforceable(c, err);
    }
    if (!policy) return c.json({ error: 'Policy not found' }, 404);
    await queueRuleIndexes(db, policy.collection);
    await auditLog(db, {
      type: 'rls_rule.updated',
      tenantId: null,
      userId: user.id,
      resourceId: id,
      resourceType: 'rls_rule',
      metadata: data,
    });
    return c.json({ policy });
  });

  // DELETE /api/admin/rls/:id — delete policy
  app.delete('/:id{[0-9a-fA-F-]{36}}', async (c) => {
    const user = await guardAdmin(c, auth, requireInstanceAdmin);
    if (user instanceof Response) return user;

    const id = c.req.param('id');
    const ok = await deleteRlsPolicy(id);
    if (!ok) return c.json({ error: 'Policy not found' }, 404);
    await auditLog(db, {
      type: 'rls_rule.deleted',
      tenantId: null,
      userId: user.id,
      resourceId: id,
      resourceType: 'rls_rule',
    });
    return c.json({ success: true });
  });

  return app;
}
