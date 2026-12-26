/**
 * POST /api/rpc/:function — Call a whitelisted PostgreSQL function.
 *
 * Only functions registered in zvd_rpc_functions are callable.
 * Arguments are passed as a JSON body and forwarded as named parameters
 * to the function via SELECT * FROM function_name(param := value).
 *
 * Equivalent to Supabase's supabase.rpc('function', { args }).
 */

import { zValidator } from '@hono/zod-validator';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { sqlState } from '../db/bun-sql-quirks.js';
import { guardSession, guardSessionOrKey } from '../lib/admin-guard.js';
import { auditLog } from '../lib/audit.js';
import { isApiKeyPrincipal, RPC_SCOPE } from '../lib/data/index.js';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { problem } from '../lib/problem.js';
import { reqDb } from '../lib/route-db.js';
import { asEngineRole } from '../lib/role-window.js';
import {
  getUserRoles,
  holdsRole,
  isGodUser,
  requireInstanceAdmin,
  roleExists,
} from '../lib/tenancy/index.js';

/**
 * Whether the caller may call a function that asks for `requiredRole`. A role an
 * operator made must be held, directly or through a role the caller holds;
 * `holdsRole` lets a tenant admin through, as everywhere. `admin` and `god` ask
 * for that role itself, so a delegated `tenant_admin` does not pass them.
 */
async function mayCall(userId: string, requiredRole: string): Promise<boolean> {
  if (await isGodUser(userId)) return true;
  if (requiredRole === '*' || requiredRole === 'public') return true;
  if (requiredRole === 'god') return false;
  if (requiredRole === 'admin') return (await getUserRoles(userId)).includes('admin');
  return holdsRole(userId, requiredRole);
}

/**
 * A function asking for a role nobody can hold is callable by god alone, and
 * nothing said so. `*`, `public` and `god` are `mayCall`'s own words.
 */
async function refuseUnknownRole(db: Database, role: string | undefined): Promise<void> {
  if (role === undefined || ['*', 'public', 'god'].includes(role)) return;
  if (await roleExists(db, role)) return;
  const detail = `No role "${role}".`;
  throw problem('role_not_found', 400, detail, [
    { pointer: '/required_role', detail, code: 'role_not_found' },
  ]);
}

// Identifier: only letters, digits, underscores — no schema prefix injection
const FUNC_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

const FunctionFields = z.strictObject({
  description: z.string().nullable().optional(),
  required_role: z.string().min(1).optional(),
  is_enabled: z.boolean().optional(),
});
const FunctionEntry = FunctionFields.extend({
  function_name: z.string().regex(FUNC_NAME_RE, 'Not a function name'),
});

/** SQLSTATEs of an argument its declared type cannot hold. */
const BAD_VALUE = new Set(['22P02', '22003', '22007', '22008']);

interface Parameter {
  /** Empty for a parameter the function declares without a name. */
  name: string;
  /** The type as Postgres prints it. */
  type: string;
  /** False where the function declares a default. */
  required: boolean;
}

/** The input parameters of every overload of `name`; empty when there is no such function. */
async function overloadsOf(db: Database, name: string): Promise<Parameter[][]> {
  const { rows } = await sql<{ params: Parameter[] | string }>`
    SELECT coalesce((
      SELECT json_agg(json_build_object(
               'name', coalesce(i.name, ''), 'type', format_type(i.type, NULL),
               'required', i.n <= p.pronargs - p.pronargdefaults
             ) ORDER BY i.n)
      FROM (
        SELECT a.name, a.type, row_number() OVER (ORDER BY a.ord) AS n
        FROM unnest(coalesce(p.proallargtypes, p.proargtypes::oid[]), p.proargnames, p.proargmodes)
             WITH ORDINALITY AS a(type, name, mode, ord)
        WHERE coalesce(a.mode, 'i') IN ('i', 'b', 'v')
      ) i
    ), '[]')::text AS params
    FROM pg_proc p
    WHERE p.proname = ${name} AND p.prokind = 'f' AND pg_function_is_visible(p.oid)
  `.execute(db);
  return rows.map((r) => (typeof r.params === 'string' ? JSON.parse(r.params) : r.params));
}

/** Why these arguments fit no overload, for the caller. */
function mismatch(overloads: Parameter[][], given: string[]): string {
  const named = new Set(overloads.flat().map((p) => p.name));
  const unknown = given.find((k) => k === '' || !named.has(k));
  if (unknown !== undefined) return `The function has no argument "${unknown}"`;
  const missing = overloads[0]!.find((p) => p.required && !given.includes(p.name));
  if (overloads.length === 1 && missing) {
    return missing.name
      ? `The function needs the argument "${missing.name}"`
      : 'The function has an argument without a name, so it cannot be called here';
  }
  return 'The function does not take these arguments together';
}

// biome-ignore lint/suspicious/noExplicitAny: legacy any; tracked in hardening plan item H-01
export function rpcRoutes(db: Database, auth: any): Hono {
  const app = new Hono();

  // POST /api/rpc/:function — a session, or an API key whose `$rpc` scope names
  // this function or `execute`. A key gets 403 for a function it does not name,
  // whitelisted or not, so a narrow key cannot probe the whitelist.
  app.post('/:fn', async (c) => {
    const fnName = c.req.param('fn');
    const user = await guardSessionOrKey(c, auth, db, RPC_SCOPE, fnName);
    if (user instanceof Response) return user;

    if (!FUNC_NAME_RE.test(fnName)) {
      return c.json({ error: 'Invalid function name' }, 400);
    }

    // Lookup whitelist
    const entry = await sql<{
      function_name: string;
      required_role: string;
      is_enabled: boolean;
    }>`
      SELECT function_name, required_role, is_enabled
      FROM zvd_rpc_functions
      WHERE function_name = ${fnName}
      LIMIT 1
    `.execute(db);

    const fn = entry.rows[0];
    if (!fn || !fn.is_enabled) {
      return c.json({ error: 'Function not found' }, 404);
    }

    // A key has no role: its grant is the `$rpc` scope checked above (see
    // `guardSessionOrKey`), and the role asked for is its issuer's — a key never
    // exceeds the person it acts for.
    const holder = isApiKeyPrincipal(user) ? user.authorUserId : user.id;
    const hasAccess = !!holder && (await mayCall(holder, fn.required_role));
    if (!hasAccess) return c.json({ error: 'Forbidden' }, 403);

    // Parse args — optional JSON body
    let args: Record<string, unknown> = {};
    const text = await c.req.text();
    if (text.trim() !== '') {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return c.json({ error: 'The body is not valid JSON' }, 400);
      }
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return c.json({ error: 'The body is an object of named arguments' }, 400);
      }
      args = raw as Record<string, unknown>;
    }

    // Build parameterized call: SELECT * FROM fn(arg1 := $1, arg2 := $2)
    // Using named-parameter syntax prevents positional mismatch.
    //
    // Interpolate the name the WHITELIST returned, never the request's — the
    // two are equal today only because the lookup above is exact equality, so
    // using the request value would silently become injection the moment
    // anything could write a quote-bearing name into zvd_rpc_functions.
    const safeFnName = `"${fn.function_name.replace(/"/g, '""')}"`;
    try {
      // The caller's tenant transaction, not the global pool.
      //
      // An RPC function is operator-authored SQL running with the engine's
      // rights. Executed on the raw pool it carried no tenant context, so a
      // function that reads a collection returned rows without regard to who
      // asked. On `reqDb(c)` the isolation policies apply to it like any other
      // query — as `zveltio_rls`, under the caller's RLS actor: for a key its
      // own `apikey:<uuid>`, which `authenticate` published on this transaction.
      const rdb = reqDb(c, db);

      const overloads = await overloadsOf(rdb, fn.function_name);
      if (overloads.length === 0) {
        console.warn(`[rpc] ${fn.function_name} is whitelisted and does not exist`);
        return c.json({ error: 'Function not found' }, 404);
      }
      const given = Object.keys(args);
      const params = overloads.find(
        (o) =>
          given.every((k) => k !== '' && o.some((p) => p.name === k)) &&
          o.every((p) => !p.required || given.includes(p.name)),
      );
      if (!params) return c.json({ error: mismatch(overloads, given) }, 400);

      // fn("key1" := $1, "key2" := $2). The names are the function's own: each
      // one given was found among its parameters. A JSON parameter is sent as
      // JSON text; the driver would send an array as a Postgres array.
      const parts = given.map((k) => {
        const { type } = params.find((p) => p.name === k)!;
        const value = args[k];
        const bound =
          (type === 'json' || type === 'jsonb') && value !== null
            ? sql`${JSON.stringify(value)}::text::${sql.raw(type)}`
            : sql`${value}`;
        return sql`${sql.id(k)} := ${bound}`;
      });
      const result = await sql`
        SELECT * FROM ${sql.raw(safeFnName)}(${parts.length ? sql.join(parts, sql`, `) : sql``})
      `.execute(rdb);

      return c.json({ data: result.rows });
    } catch (err) {
      // The database's own words do not go back to the caller.
      //
      // Measured: an RPC function that violated a unique constraint answered
      // `duplicate key value violates unique constraint
      // "zvd_rpc_secretish_email_key"` — the table, the constraint and thus the
      // column, handed to whoever may call the function. `required_role` on the
      // whitelist can be `member`, so that is not necessarily an administrator.
      //
      // The caller gets the generic sentence and the trace id the envelope
      // already carries; the message and its SQLSTATE go to the log, where an
      // operator can match them by that id.
      //
      // A first version returned the SQLSTATE in the body as well, on the
      // argument that `42883 undefined function` tells a developer the class of
      // failure without naming a database object. Measured, it never arrived:
      // `ProblemDetails` is a fixed SDK contract and the normaliser drops fields
      // outside it. The comment claiming otherwise would have outlived the
      // behaviour by exactly as long as nobody checked.
      //
      const state = sqlState(err);
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[rpc] ${fn.function_name} failed${state ? ` (${state})` : ''}:`, message);
      if (BAD_VALUE.has(state)) {
        return c.json({ error: 'An argument holds a value the function cannot read' }, 400);
      }
      return c.json({ error: 'Function execution failed' }, 500);
    }
  });

  // ── Admin: manage whitelist ────────────────────────────────────────

  // Before the body is read: a caller without the right learns nothing of it.
  const adminOnly: MiddlewareHandler = async (c, next) => {
    const session = await guardSession(c, auth);
    if (session instanceof Response) return session;
    if (!(await requireInstanceAdmin(session.user.id))) return c.json({ error: 'Forbidden' }, 403);
    c.set('userId', session.user.id);

    await next();
  };

  /** Who made a database function callable, or changed who may call it. */
  const audit = (
    c: Context,
    action: 'create' | 'update' | 'delete',
    fn: Record<string, unknown>,
    metadata: Record<string, unknown> = {},
  ) =>
    auditLog(db, {
      type: 'settings.changed',
      userId: c.get('userId'),
      resourceType: 'rpc_function',
      resourceId: String(fn.id),
      metadata: {
        action,
        function_name: fn.function_name,
        required_role: fn.required_role,
        is_enabled: fn.is_enabled,
        ...metadata,
      },
    }).catch((err: Error) => {
      console.warn(`[rpc] ${action} audit write failed:`, err.message);
    });

  app.get('/', adminOnly, async (c) => {
    const rows = await sql`
      SELECT id, function_name, description, required_role, is_enabled, created_at
      FROM zvd_rpc_functions ORDER BY function_name
    `.execute(db);
    return c.json({ functions: rows.rows });
  });

  app.post('/', adminOnly, zValidator('json', FunctionEntry), async (c) => {
    const body = c.req.valid('json');
    await refuseUnknownRole(db, body.required_role);
    if ((await overloadsOf(db, body.function_name)).length === 0) {
      return c.json({ error: `The database has no function "${body.function_name}"` }, 400);
    }

    // The whitelist is read by the request role and written by the engine's own
    // (`ensureRlsEnforcementRole`): a row here makes a function callable and
    // sets the role it asks for.
    const rows = await asEngineRole(db, () =>
      sql<Record<string, unknown>>`
        INSERT INTO zvd_rpc_functions (function_name, description, required_role, is_enabled)
        VALUES (${body.function_name}, ${body.description ?? null}, ${body.required_role ?? 'member'}, ${body.is_enabled ?? true})
        ON CONFLICT (function_name) DO NOTHING
        RETURNING *
      `.execute(db),
    );
    if (!rows.rows[0]) return c.json({ error: 'This function is already registered' }, 409);
    await audit(c, 'create', rows.rows[0]);
    return c.json({ function: rows.rows[0] }, 201);
  });

  app.patch('/:id', adminOnly, zValidator('json', FunctionFields), async (c) => {
    const body = c.req.valid('json');
    await refuseUnknownRole(db, body.required_role);

    const rows = await asEngineRole(db, () =>
      sql<Record<string, unknown>>`
        UPDATE zvd_rpc_functions
        SET
          description  = ${body.description === undefined ? sql`description` : body.description},
          required_role = COALESCE(${body.required_role ?? null}, required_role),
          is_enabled   = COALESCE(${body.is_enabled ?? null}, is_enabled)
        WHERE id = ${c.req.param('id')}
        RETURNING *
      `.execute(db),
    );
    if (!rows.rows[0]) return c.json({ error: 'Not found' }, 404);
    await audit(c, 'update', rows.rows[0], { changes: Object.keys(body) });
    return c.json({ function: rows.rows[0] });
  });

  app.delete('/:id', adminOnly, async (c) => {
    const { rows } = await asEngineRole(db, () =>
      sql<Record<string, unknown>>`
        DELETE FROM zvd_rpc_functions WHERE id = ${c.req.param('id')} RETURNING *
      `.execute(db),
    );
    if (rows[0]) await audit(c, 'delete', rows[0]);
    return c.json({ success: true });
  });

  return app;
}
