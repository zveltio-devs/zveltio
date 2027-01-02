import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { sqlState } from '../db/bun-sql-quirks.js';
import { auditLog } from '../lib/audit.js';
import {
  EXECUTABLE_STEP_TYPES,
  executeFlow,
  nextCronRun,
  REMOVED_STEP_TYPES,
} from '../lib/flows/index.js';
import { validateStepConfig } from '../lib/flows/index.js';
import {
  holdsRole,
  isTenantAdmin,
  DEFAULT_RUN_AS_ROLE,
  requireInstanceAdmin,
  withTenantIsolation,
} from '../lib/tenancy/index.js';
import { tenantId } from '../lib/route-db.js';
import { toJsonb } from '../lib/jsonb.js';
import { guardAdmin } from '../lib/admin-guard.js';
import { paging } from '../lib/utils.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Every flow query still names the request's tenant: the index-friendly belt
// over the policy (migration 027), and what keeps a god's wider reach to the
// request's firm. "always-one-tenant", so this resolves to the default tenant in
// single-tenant installs. Child rows (steps/runs/dlq) carry no tenant and are
// always reached through a flow, so scoping the flow (or joining the child reads
// to zv_flows) transitively protects them.
const tenantOf = tenantId;

// `zv_flows` is under the tenant policy, and this router runs on the pool
// (`TXN_SKIP_PREFIXES`), where no tenant is set: on a non-superuser database a
// policed table answers there for the default tenant only, and refuses any other
// tenant's INSERT. So each query on it runs in a short tenant transaction of its
// own.
//
// Nothing inside `fn` may reach for `poolDb` (Casbin lookups, the executor, the
// audit log): holding this connection while waiting for a second one is the
// pool-size deadlock `TXN_SKIP_PREFIXES` exists to avoid.
const inTenant = <T>(c: Context, fn: (trx: Database) => Promise<T>): Promise<T> =>
  withTenantIsolation(tenantOf(c), fn, { userId: (c.get('user') as { id: string }).id });

// The wire format for steps in POST/PATCH bodies. Internally each step
// lives as a row in `zv_flow_steps` with a `step_order` column; the
// routes treat the request array as the canonical order.
//
// The fields, with no defaults: zod 4 applies a `.default()` inside
// `.partial()`, so a PUT naming only a step's name wrote `config: {}` and
// `on_error: 'stop'` over the stored ones.
const StepFields = z.object({
  id: z.string().uuid().optional(),
  // Was `z.string().min(1)`, so any string was storable and the mistake only
  // surfaced at run time — where the executor's `default` arm reported success.
  // Anchored to what the executor implements, not to flow-step-schemas.ts,
  // which lists twelve types of which eight never run.
  //
  // This makes the Studio's `condition` / `create_record` / `update_record`
  // options fail at save with a message naming the supported types. That is a
  // visible regression against an invisible one: those steps never did anything,
  // and a builder who picks one now learns it while they can still change it.
  //
  // A removed type (`query_db`, ADR 0058) says so and what to use instead.
  type: z.enum(EXECUTABLE_STEP_TYPES, {
    error: (iss) => {
      const removed = REMOVED_STEP_TYPES.get(String(iss.input));
      return removed ? `Step type ${String(iss.input)}: ${removed}` : undefined;
    },
  }),
  name: z.string().optional(),
  config: z.record(z.string(), z.unknown()),
  // No `retry`: the executor has no such arm and stopped the run on it.
  on_error: z.enum(['stop', 'continue']),
});

const StepSchema = StepFields.extend({
  config: StepFields.shape.config.default({}),
  on_error: StepFields.shape.on_error.default('stop'),
});

type StepInput = z.infer<typeof StepSchema>;

// Only a trigger something fires is accepted, with what it needs to fire: a flow
// stored without it is active and never runs. No route receives a call for a
// `webhook` trigger, so that type is not one.
const TriggerSchema = z
  .object({
    type: z.enum(['manual', 'on_create', 'on_update', 'on_delete', 'cron']),
    collection: z.string().min(1).optional(),
    event: z.enum(['insert', 'update', 'delete']).optional(),
    // An expression the scheduler cannot place is refused here, not stored and
    // deactivated at its first tick.
    cron: z
      .string()
      .refine((e) => nextCronRun(e) !== null, 'cron: not a 5-field expression that ever occurs')
      .optional(),
  })
  .superRefine((t, ctx) => {
    if (t.type.startsWith('on_') && !t.collection) {
      ctx.addIssue({
        code: 'custom',
        path: ['collection'],
        message: `collection: an ${t.type} trigger names the collection it watches`,
      });
    }
    if (t.type === 'cron' && !t.cron) {
      ctx.addIssue({
        code: 'custom',
        path: ['cron'],
        message: 'cron: a cron trigger needs its expression',
      });
    }
  });

type TriggerInput = z.infer<typeof TriggerSchema>;

// Reads a flow joined with its steps in step_order. Returns null if the
// flow doesn't exist for the given tenant. Steps are keyed by flow_id, so
// scoping the flow lookup transitively scopes the steps.
async function loadFlowWithSteps(db: Database, flowId: string, tenantId: string) {
  const flow = await db
    .selectFrom('zv_flows')
    .selectAll()
    .where('id', '=', flowId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!flow) return null;

  const steps = await db
    .selectFrom('zv_flow_steps')
    .selectAll()
    .where('flow_id', '=', flowId)
    .orderBy('step_order', 'asc')
    .execute();

  return { ...flow, steps };
}

// Replaces the steps for a flow (delete all, insert in order). Used by POST / and
// PATCH /:id when the caller sends a full steps array — on the SAME transaction as
// the flow row: on a second one, refused steps left the flow written, and a
// created flow active with no steps at all.
//
// A step keeps the id it is sent with: a condition's branches name steps by id,
// and new ids on every save left them naming none, which fails the run.
async function replaceSteps(trx: Database, flowId: string, steps: StepInput[]): Promise<void> {
  await trx.deleteFrom('zv_flow_steps').where('flow_id', '=', flowId).execute();
  if (steps.length === 0) return;
  await trx
    .insertInto('zv_flow_steps')
    .values(
      steps.map((s, i) => ({
        ...(s.id ? { id: s.id } : {}),
        flow_id: flowId,
        step_order: i,
        name: s.name ?? s.type,
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        type: s.type as any, // CHECK constraint validates at the DB layer
        config: toJsonb(s.config),
        on_error: s.on_error,
      })),
    )
    .execute()
    .catch((err) => {
      if (sqlState(err) !== '23505') throw err;
      throw new HTTPException(409, { message: 'steps: an id is used twice, or by another flow' });
    });
}

/**
 * Step types that hand the author raw execution against the engine's runtime.
 * These are INSTANCE-admin only.
 *
 * `run_script` runs author-written code. Authorship is the boundary: a tenant
 * admin cannot write these steps. (`query_db`, raw SQL, sat here too; it is
 * removed, ADR 0058.)
 */
const INSTANCE_ADMIN_STEP_TYPES = new Set(['run_script']);

/**
 * Reject a flow body whose steps reach past the tenant boundary unless the
 * caller is an instance admin.
 *
 * Checked at CREATE and UPDATE rather than only at run: execution is also
 * reached by schedules and record hooks, which carry no caller, so the moment
 * to decide is when the step is written.
 */
async function assertStepTypesAllowed(
  userId: string,
  steps: Array<{ type: string }> | undefined,
): Promise<string | null> {
  const dangerous = (steps ?? [])
    .map((s) => s.type)
    .filter((t) => INSTANCE_ADMIN_STEP_TYPES.has(t));
  if (dangerous.length === 0) return null;
  if (await requireInstanceAdmin(userId)) return null;
  return (
    `Step type(s) ${[...new Set(dangerous)].join(', ')} require instance-admin rights: ` +
    `they execute code in the engine, which is not confined to your tenant.`
  );
}

/**
 * The role a flow runs as (ADR 0004) must be one its saver holds in this
 * tenant: no one grants a flow more than they have. Asked on every save, an
 * edit included — changing the steps of a flow that runs as a role the editor
 * lacks is authoring as that role. `null` (the role was deleted) asks nothing:
 * such a flow does not run until it is saved with a role.
 */
async function refuseRunAsRole(userId: string, role: string | null): Promise<string | null> {
  if (role === null || (await holdsRole(userId, role))) return null;
  return `run_as_role "${role}": a flow runs as a role you hold in this tenant`;
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function flowsRoutes(poolDb: Database, auth: any): Hono {
  const app = new Hono();

  // Admin auth middleware — flows are admin-only resources
  app.use('*', async (c, next) => {
    const user = await guardAdmin(c, auth, isTenantAdmin);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // GET / — list flows (no steps, just the flow rows)
  //
  // Paged the way `/api/users` and `/api/api-keys` are (`page`, `limit`, a
  // `total`). It returned every flow and read no parameter, so the Studio's
  // pager asked for page 2 and got the same full list back.
  app.get('/', async (c) => {
    const { page = '1', limit = '50' } = c.req.query();
    const { limit: parsedLimit, offset } = paging(page, limit, 50, 200);
    const [flows, counted] = await inTenant(c, (t) =>
      Promise.all([
        t
          .selectFrom('zv_flows')
          .selectAll()
          .where('tenant_id', '=', tenantOf(c))
          .orderBy('updated_at', 'desc')
          .limit(parsedLimit)
          .offset(offset)
          .execute(),
        t
          .selectFrom('zv_flows')
          .select((eb) => eb.fn.count('id').as('count'))
          .where('tenant_id', '=', tenantOf(c))
          .executeTakeFirst(),
      ]),
    );
    return c.json({ flows, total: Number(counted?.count ?? 0) });
  });

  // GET /dlq — dead letter queue. MUST be registered before /:id, otherwise
  // the param route swallows `/dlq` (id="dlq") and the UUID cast on
  // zv_flows.id throws "invalid input syntax for type uuid" → 500.
  app.get('/dlq', async (c) => {
    const flowId = c.req.query('flow_id');
    // DLQ entries have no tenant_id of their own; scope by joining to the owning
    // flow so one tenant can't read another tenant's failed-flow payloads.
    const entries = await inTenant(c, (t) => {
      let query = t
        .selectFrom('zv_flow_dlq as dlq')
        .innerJoin('zv_flows as f', 'f.id', 'dlq.flow_id')
        .selectAll('dlq')
        .where('f.tenant_id', '=', tenantOf(c))
        .orderBy('dlq.created_at', 'desc')
        .limit(100);
      if (flowId) query = query.where('dlq.flow_id', '=', flowId);
      return query.execute();
    });
    return c.json({ entries });
  });

  // GET /runs/:runId — run detail. Also a static-prefix route, kept above
  // /:id for the same reason.
  app.get('/runs/:runId', async (c) => {
    const run = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flow_runs as r')
        .innerJoin('zv_flows as f', 'f.id', 'r.flow_id')
        .selectAll('r')
        .where('r.id', '=', c.req.param('runId'))
        .where('f.tenant_id', '=', tenantOf(c))
        .executeTakeFirst(),
    );

    if (!run) return c.json({ error: 'Run not found' }, 404);
    return c.json({ run });
  });

  // GET /:id — get a flow with its steps
  app.get('/:id', async (c) => {
    const id = c.req.param('id');
    // Guard: zv_flows.id is UUID. A non-UUID param (e.g. a stray static
    // path that fell through) would make Postgres throw on the cast and
    // surface as a 500. Treat it as not-found instead.
    if (!UUID_RE.test(id)) return c.json({ error: 'Flow not found' }, 404);
    const flow = await inTenant(c, (t) => loadFlowWithSteps(t, id, tenantOf(c)));
    if (!flow) return c.json({ error: 'Flow not found' }, 404);
    return c.json({ flow });
  });

  // POST / — create flow (+ its initial steps)
  app.post(
    '/',
    zValidator(
      'json',
      z.object({
        name: z.string().min(1),
        description: z.string().optional(),
        trigger: TriggerSchema,
        steps: z.array(StepSchema).default([]),
        is_active: z.boolean().default(true),
        // ADR 0004. The tenant's member role when none is chosen.
        run_as_role: z.string().min(1).default(DEFAULT_RUN_AS_ROLE),
      }),
    ),
    async (c) => {
      const body = c.req.valid('json');
      const user = c.get('user') as { id: string };

      const stepDenial = await assertStepTypesAllowed(user.id, body.steps);
      if (stepDenial) return c.json({ error: stepDenial }, 403);
      const roleDenial = await refuseRunAsRole(user.id, body.run_as_role);
      if (roleDenial) return c.json({ error: roleDenial }, 403);

      // Validate each step's config before persisting anything.
      for (const step of body.steps) {
        const v = validateStepConfig(step.type, step.config);
        if (!v.valid) {
          return c.json(
            { error: `Invalid config for step type ${step.type}`, errors: v.errors },
            400,
          );
        }
      }

      const flow = await inTenant(c, async (t) => {
        const row = await t
          .insertInto('zv_flows')
          .values({
            tenant_id: tenantOf(c),
            name: body.name,
            description: body.description ?? null,
            is_active: body.is_active,
            trigger_type: body.trigger.type,
            trigger_config: toJsonb(toTriggerConfig(body.trigger)),
            next_run_at: firstRun(body.trigger),
            created_by: user.id,
            run_as_role: body.run_as_role,
          })
          .returningAll()
          .executeTakeFirst();
        if (row && body.steps.length > 0) await replaceSteps(t, row.id, body.steps);
        return row;
      });

      if (!flow) return c.json({ error: 'Failed to create flow' }, 500);

      await auditLog(poolDb, {
        type: 'settings.changed',
        userId: user.id,
        resourceId: flow.id,
        resourceType: 'flow',
        tenantId: tenantOf(c),
        metadata: {
          action: 'create',
          name: body.name,
          trigger_type: body.trigger.type,
          step_count: body.steps.length,
          run_as_role: body.run_as_role,
        },
      });

      const created = await inTenant(c, (t) => loadFlowWithSteps(t, flow.id, tenantOf(c)));
      return c.json({ flow: created }, 201);
    },
  );

  // PATCH /:id — update flow (optionally replaces steps in-place)
  app.patch(
    '/:id',
    zValidator(
      'json',
      z.object({
        name: z.string().optional(),
        description: z.string().optional(),
        trigger: TriggerSchema.optional(),
        steps: z.array(StepSchema).optional(),
        is_active: z.boolean().optional(),
        run_as_role: z.string().min(1).optional(),
      }),
    ),
    async (c) => {
      const body = c.req.valid('json');
      const flowId = c.req.param('id');
      const patchUser = c.get('user') as { id: string };

      const stepDenial = await assertStepTypesAllowed(patchUser.id, body.steps);
      if (stepDenial) return c.json({ error: stepDenial }, 403);
      if (!UUID_RE.test(flowId)) return c.json({ error: 'Flow not found' }, 404);
      const current = await inTenant(c, (t) =>
        t
          .selectFrom('zv_flows')
          .select(['run_as_role', 'is_active', 'trigger_type', 'trigger_config'])
          .where('id', '=', flowId)
          .where('tenant_id', '=', tenantOf(c))
          .executeTakeFirst(),
      );
      if (!current) return c.json({ error: 'Flow not found' }, 404);
      const roleDenial = await refuseRunAsRole(
        patchUser.id,
        body.run_as_role ?? current.run_as_role,
      );
      if (roleDenial) return c.json({ error: roleDenial }, 403);

      const updates: Record<string, unknown> = { updated_at: new Date() };
      if (body.name !== undefined) updates.name = body.name;
      if (body.description !== undefined) updates.description = body.description;
      if (body.is_active !== undefined) updates.is_active = body.is_active;
      if (body.run_as_role !== undefined) updates.run_as_role = body.run_as_role;
      if (body.trigger !== undefined) {
        updates.trigger_type = body.trigger.type;
        updates.trigger_config = toJsonb(toTriggerConfig(body.trigger));
        updates.next_run_at = firstRun(body.trigger);
      } else if (body.is_active && !current.is_active) {
        // Its stored next run passed while it was off: it would run at once.
        const { cron } = (current.trigger_config ?? {}) as { cron?: string };
        updates.next_run_at = firstRun({ type: current.trigger_type, cron } as TriggerInput);
      }

      // Validate any new step configs before touching the DB.
      if (body.steps) {
        for (const step of body.steps) {
          const v = validateStepConfig(step.type, step.config);
          if (!v.valid) {
            return c.json(
              { error: `Invalid config for step type ${step.type}`, errors: v.errors },
              400,
            );
          }
        }
      }

      const flow = await inTenant(c, async (t) => {
        const row = await t
          .updateTable('zv_flows')
          .set(updates)
          .where('id', '=', flowId)
          .where('tenant_id', '=', tenantOf(c))
          .returningAll()
          .executeTakeFirst();
        if (row && body.steps !== undefined) await replaceSteps(t, flowId, body.steps);
        return row;
      });

      if (!flow) return c.json({ error: 'Flow not found' }, 404);

      // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
      const user = c.get('user') as any;
      await auditLog(poolDb, {
        type: 'settings.changed',
        userId: user?.id,
        resourceId: flowId,
        resourceType: 'flow',
        tenantId: tenantOf(c),
        metadata: {
          action: 'update',
          changes: Object.keys(updates).filter((k) => k !== 'updated_at'),
          steps_replaced: body.steps !== undefined,
        },
      });

      const updated = await inTenant(c, (t) => loadFlowWithSteps(t, flowId, tenantOf(c)));
      return c.json({ flow: updated });
    },
  );

  // DELETE /:id — delete a flow. Steps + runs cascade via FK.
  app.delete('/:id', async (c) => {
    const flowId = c.req.param('id');
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    const deleted = await inTenant(c, (t) =>
      t
        .deleteFrom('zv_flows')
        .where('id', '=', flowId)
        .where('tenant_id', '=', tenantOf(c))
        .returning('id')
        .executeTakeFirst(),
    );
    if (!deleted) return c.json({ error: 'Flow not found' }, 404);
    await auditLog(poolDb, {
      type: 'settings.changed',
      userId: user?.id,
      resourceId: flowId,
      resourceType: 'flow',
      tenantId: tenantOf(c),
      metadata: { action: 'delete' },
    });
    return c.json({ success: true });
  });

  // POST /:id/run — manual trigger
  app.post('/:id/run', async (c) => {
    const flow = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flows')
        .selectAll()
        .where('id', '=', c.req.param('id'))
        .where('tenant_id', '=', tenantOf(c))
        .executeTakeFirst(),
    );

    if (!flow) return c.json({ error: 'Flow not found' }, 404);

    // `public_origin` is the engine's mark that a stranger started the run
    // (data-triggers.ts): whoever starts one by hand does not write it.
    const { public_origin: _mark, ...input } = Object(await c.req.json().catch(() => ({})));
    executeFlow(poolDb, flow.id, { trigger: 'manual', ...input }).catch(console.error);

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    const user = c.get('user') as any;
    await auditLog(poolDb, {
      type: 'settings.changed',
      userId: user?.id,
      resourceId: flow.id,
      resourceType: 'flow',
      tenantId: tenantOf(c),
      metadata: { action: 'manual_trigger', name: flow.name },
    });

    return c.json({ message: 'Flow triggered', flow_id: flow.id }, 202);
  });

  // GET /:id/runs — run history
  app.get('/:id/runs', async (c) => {
    const runs = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flow_runs as r')
        .innerJoin('zv_flows as f', 'f.id', 'r.flow_id')
        .select(['r.id', 'r.status', 'r.error', 'r.started_at', 'r.finished_at'])
        .where('r.flow_id', '=', c.req.param('id'))
        .where('f.tenant_id', '=', tenantOf(c))
        .orderBy('r.started_at', 'desc')
        .limit(50)
        .execute(),
    );

    return c.json({ runs });
  });

  // POST /dlq/:id/retry — requeue a DLQ entry
  app.post('/dlq/:id/retry', async (c) => {
    // One lookup joined to the owning flow, like GET /dlq: another tenant's
    // entry answers the same 404 as a missing one. Two lookups answered
    // "Flow not found" for it instead — an existence oracle on the entry id.
    const entry = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flow_dlq as dlq')
        .innerJoin('zv_flows as f', 'f.id', 'dlq.flow_id')
        .selectAll('dlq')
        .where('dlq.id', '=', c.req.param('id'))
        .where('f.tenant_id', '=', tenantOf(c))
        .executeTakeFirst(),
    );

    if (!entry) return c.json({ error: 'DLQ entry not found' }, 404);

    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    let payload: any;
    try {
      payload =
        typeof entry.payload === 'string' ? JSON.parse(entry.payload) : (entry.payload ?? {});
    } catch {
      payload = {};
    }

    // The delete is the claim: of two retries at once, one runs the flow.
    const claimed = await poolDb
      .deleteFrom('zv_flow_dlq')
      .where('id', '=', entry.id)
      .returning('id')
      .executeTakeFirst();
    if (!claimed) return c.json({ error: 'DLQ entry not found' }, 404);
    executeFlow(
      poolDb,
      entry.flow_id,
      payload.trigger_data ?? {},
      undefined,
      entry.attempt_count + 1,
    ).catch(console.error);

    return c.json({ message: 'DLQ entry requeued', flow_id: entry.flow_id }, 202);
  });

  /** A step written on its own, recorded as the flow it changes: a step may run code or send records out. */
  const auditStep = (
    c: Context,
    flowId: string,
    action: 'step_create' | 'step_update' | 'step_delete',
    step: { id: string; name: string | null; type: string },
    metadata: Record<string, unknown> = {},
  ) =>
    auditLog(poolDb, {
      type: 'settings.changed',
      userId: (c.get('user') as { id: string }).id,
      resourceId: flowId,
      resourceType: 'flow',
      tenantId: tenantOf(c),
      metadata: { action, step_id: step.id, name: step.name, step_type: step.type, ...metadata },
    });

  // POST /:id/steps — append a single validated step
  app.post('/:id/steps', zValidator('json', StepSchema), async (c) => {
    const body = c.req.valid('json');
    const flowId = c.req.param('id');
    const user = c.get('user') as { id: string };

    // Same gate as POST / and PATCH /:id. It was on the routes that write a
    // whole flow and missing from the two that write ONE step, so a tenant
    // admin who could not create a flow containing a `run_script` step could add
    // exactly that step to a flow they already owned.
    const stepDenial = await assertStepTypesAllowed(user.id, [body]);
    if (stepDenial) return c.json({ error: stepDenial }, 403);

    const validation = validateStepConfig(body.type, body.config);
    if (!validation.valid) {
      return c.json({ error: 'Invalid step configuration', errors: validation.errors }, 400);
    }

    const flow = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flows')
        .select(['id', 'run_as_role'])
        .where('id', '=', flowId)
        .where('tenant_id', '=', tenantOf(c))
        .executeTakeFirst(),
    );
    if (!flow) return c.json({ error: 'Flow not found' }, 404);
    const roleDenial = await refuseRunAsRole(user.id, flow.run_as_role);
    if (roleDenial) return c.json({ error: roleDenial }, 403);

    // Append at the end — fetch current max step_order first.
    const last = await poolDb
      .selectFrom('zv_flow_steps')
      .select((eb) => eb.fn.max('step_order').as('max_order'))
      .where('flow_id', '=', flowId)
      .executeTakeFirst();
    const nextOrder = (last?.max_order ?? -1) + 1;

    const step = await poolDb
      .insertInto('zv_flow_steps')
      .values({
        flow_id: flowId,
        step_order: nextOrder as number,
        name: body.name ?? body.type,
        // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
        type: body.type as any,
        config: toJsonb(validation.config ?? body.config),
        on_error: body.on_error,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await auditStep(c, flowId, 'step_create', step);

    return c.json({ step }, 201);
  });

  // PUT /:id/steps/:stepId — update a single step's name/type/config/on_error
  app.put('/:id/steps/:stepId', zValidator('json', StepFields.partial()), async (c) => {
    const body = c.req.valid('json');
    const flowId = c.req.param('id');
    const stepId = c.req.param('stepId');

    // Confirm the flow belongs to this tenant before touching its steps.
    const owner = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flows')
        .select(['id', 'run_as_role'])
        .where('id', '=', flowId)
        .where('tenant_id', '=', tenantOf(c))
        .executeTakeFirst(),
    );
    if (!owner) return c.json({ error: 'Step not found' }, 404);
    const roleDenial = await refuseRunAsRole(
      (c.get('user') as { id: string }).id,
      owner.run_as_role,
    );
    if (roleDenial) return c.json({ error: roleDenial }, 403);

    const existing = await poolDb
      .selectFrom('zv_flow_steps')
      .selectAll()
      .where('id', '=', stepId)
      .where('flow_id', '=', flowId)
      .executeTakeFirst();
    if (!existing) return c.json({ error: 'Step not found' }, 404);

    const newType = body.type ?? existing.type;
    // body.config is the only validation-sensitive bit; if absent, keep the stored config.
    const newConfig = body.config ?? (existing.config as Record<string, unknown>);

    // Checked against the RESULTING type, not the submitted one: a PUT that
    // omits `type` keeps the stored value, and a PUT that supplies it is the
    // whole attack — changing a benign step into `run_script` in place.
    const stepDenial = await assertStepTypesAllowed((c.get('user') as { id: string }).id, [
      { type: newType },
    ]);
    if (stepDenial) return c.json({ error: stepDenial }, 403);

    // A PUT that omits `type` on a step stored before its type was removed
    // (`query_db`, ADR 0058) gets the same answer as one that sends it, not
    // validateStepConfig's "Unknown step type" and a list of config schemas.
    const removed = REMOVED_STEP_TYPES.get(newType);
    if (removed) {
      return c.json(
        { error: 'Invalid step configuration', errors: [`Step type ${newType}: ${removed}`] },
        400,
      );
    }

    const validation = validateStepConfig(newType, newConfig);
    if (!validation.valid) {
      return c.json({ error: 'Invalid step configuration', errors: validation.errors }, 400);
    }

    const updates: Record<string, unknown> = {};
    // biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
    if (body.type !== undefined) updates.type = body.type as any;
    if (body.name !== undefined) updates.name = body.name;
    if (body.on_error !== undefined) updates.on_error = body.on_error;
    if (body.config !== undefined) updates.config = toJsonb(validation.config ?? body.config);

    if (Object.keys(updates).length === 0) return c.json({ step: existing });

    const updated = await poolDb
      .updateTable('zv_flow_steps')
      .set(updates)
      .where('id', '=', stepId)
      .returningAll()
      .executeTakeFirst();
    if (updated) {
      await auditStep(c, flowId, 'step_update', updated, { changes: Object.keys(updates) });
    }

    return c.json({ step: updated });
  });

  // DELETE /:id/steps/:stepId — remove a single step. Re-compacts step_order
  // so the remaining steps stay 0..N-1 contiguous.
  app.delete('/:id/steps/:stepId', async (c) => {
    const flowId = c.req.param('id');
    const stepId = c.req.param('stepId');

    // Confirm the flow belongs to this tenant before touching its steps.
    const owner = await inTenant(c, (t) =>
      t
        .selectFrom('zv_flows')
        .select(['id', 'run_as_role'])
        .where('id', '=', flowId)
        .where('tenant_id', '=', tenantOf(c))
        .executeTakeFirst(),
    );
    if (!owner) return c.json({ error: 'Step not found' }, 404);
    const roleDenial = await refuseRunAsRole(
      (c.get('user') as { id: string }).id,
      owner.run_as_role,
    );
    if (roleDenial) return c.json({ error: roleDenial }, 403);

    const step = await poolDb.transaction().execute(async (trx) => {
      const removed = await trx
        .deleteFrom('zv_flow_steps')
        .where('id', '=', stepId)
        .where('flow_id', '=', flowId)
        .returningAll()
        .executeTakeFirst();
      if (!removed) return;

      // Re-compact ordering of subsequent steps in the same flow.
      const remaining = await trx
        .selectFrom('zv_flow_steps')
        .select(['id', 'step_order'])
        .where('flow_id', '=', flowId)
        .where('step_order', '>', removed.step_order)
        .orderBy('step_order', 'asc')
        .execute();

      for (const r of remaining) {
        await trx
          .updateTable('zv_flow_steps')
          .set({ step_order: r.step_order - 1 })
          .where('id', '=', r.id)
          .execute();
      }
      return removed;
    });
    if (step) await auditStep(c, flowId, 'step_delete', step);

    const remaining = await poolDb
      .selectFrom('zv_flow_steps')
      .select((eb) => eb.fn.count('id').as('count'))
      .where('flow_id', '=', flowId)
      .executeTakeFirst();

    return c.json({ success: true, total_steps: Number(remaining?.count ?? 0) });
  });

  return app;
}

/**
 * Builds the trigger_config JSONB blob from the parsed trigger input.
 * trigger_type is stored in its own column; everything else (collection,
 * event, cron expression) becomes the config payload that the flow
 * executor consumes.
 */
/**
 * When a cron flow first runs: its expression's next occurrence. A NULL
 * `next_run_at` is due at the scheduler's next tick, so `0 3 * * *` saved at
 * 14:00 ran at 14:00. Without an expression it stays NULL: an interval flow
 * runs now, then every `interval_seconds`.
 */
function firstRun(trigger: TriggerInput): Date | null {
  return trigger.type === 'cron' && trigger.cron ? nextCronRun(trigger.cron) : null;
}

function toTriggerConfig(trigger: TriggerInput): Record<string, unknown> {
  const { type: _type, ...rest } = trigger;
  return rest;
}
