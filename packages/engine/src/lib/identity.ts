/**
 * Identity provisioning: the engine is the only writer of `"user"`,
 * `zv_tenant_users` and `zv_tenants`.
 *
 * auth/scim, auth/ldap and auth/saml wrote those tables with raw SQL on
 * `ctx.db`. Since raw SQL from an extension meets its table allowlist (#858)
 * every one of those statements is refused — SSO sign-in and SCIM provisioning
 * stopped working — and granting the tables back would hand three extensions
 * every account on the instance. They get these operations instead, gated
 * `identity:provision` (see `ctx.internals` in internals.ts):
 *
 *   - a user is created through better-auth, never as `god` and never with a
 *     password;
 *   - membership changes only in the tenant the work RUNS as (entering another
 *     needs `tenant:enter`), and only up to `member`/`viewer`;
 *   - a profile is changed only for a user the running tenant alone holds — not
 *     god, not an instance admin, no membership or grant anywhere else — so one
 *     tenant's IdP cannot rename, or re-address the password reset of, somebody
 *     another tenant or the instance depends on.
 */

import { kyselyAdapter } from '@better-auth/kysely-adapter';
import { sqlState } from '../db/bun-sql-quirks.js';
import { createInternalAdapter } from 'better-auth/db';
import { type RawBuilder, sql } from 'kysely';
import { getDb } from '../db/index.js';
import type { Database } from '../db/index.js';
import { auditLog } from './audit.js';
import { problem } from './problem.js';
import { getAuth, withAuthorizedUserCreation } from './auth.js';
import { asEngineRole } from './role-window.js';
import { withSavepoint } from './savepoint.js';
import {
  activeMembership,
  DEFAULT_TENANT_ID,
  getCurrentDomainOrNull,
  getCurrentTenantTrx,
  getEnforcer,
  invalidateTenantCache,
  invalidateUserPermCache,
  isMemberBaseline,
  isTenantAdmin,
  membershipsOf,
  onAfterCommit,
  requireInstanceAdmin,
} from './tenancy/index.js';

/** Membership grades (`zv_tenant_users.role`, a CHECK constraint). */
export const TENANT_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];
/** The Casbin role a grade grants, in the tenant's domain. */
export const casbinTenantRole = (r: string) => `tenant_${r}`;
/** How far an assignment reads (`zv_tenant_users.read_scope`, a CHECK constraint). */
export const READ_SCOPES = ['self', 'subtree', 'list', 'org'] as const;
export type ReadScope = (typeof READ_SCOPES)[number];
/** How far an assignment writes data rows (`zv_tenant_users.write_scope`, ADR 0075 d9). */
export const WRITE_SCOPES = ['self', 'subtree'] as const;
export type WriteScope = (typeof WRITE_SCOPES)[number];
/** Read scopes that may carry `write_scope` `subtree` (a CHECK constraint). */
export const SUBTREE_WRITE_READ_SCOPES: readonly ReadScope[] = ['subtree', 'org'];
/**
 * An assignment's reach; `scope_list` only with `list`, `write_scope`
 * `subtree` only with read_scope `subtree` | `org` (CHECK constraints).
 */
export interface TenantReach {
  read_scope: ReadScope;
  scope_list: string[] | null;
  write_scope: WriteScope;
}
/** What an extension may grant: `admin` in the default tenant IS instance admin. */
const EXTENSION_ROLES: ReadonlySet<string> = new Set(['member', 'viewer']);

export type IdentityRefusal =
  | 'no_tenant'
  | 'no_such_user'
  | 'user_not_owned'
  | 'role_not_allowed'
  | 'email_taken'
  | 'account_exists'
  | 'not_a_member'
  /** A membership here the business ended or has not started: read and remove only. */
  | 'not_in_force'
  | 'invalid_input';

/** A refusal an extension can match on `code` and answer its caller with. */
export class IdentityRefusedError extends Error {
  constructor(
    readonly code: IdentityRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'IdentityRefusedError';
  }
}

export interface IdentityUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  /** ISO-8601, microseconds — Postgres' own precision, so a value read here compares equal. */
  createdAt: string;
  updatedAt: string;
}

export interface TenantMembership {
  role: TenantRole;
  validFrom: string;
  validTo: string | null;
  inForce: boolean;
}

/** `membership` is null on a single-tenant instance: everyone belongs, in force. */
export interface IdentityMember extends IdentityUser {
  membership: TenantMembership | null;
}

const iso = (col: RawBuilder<unknown>) =>
  sql<string>`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const USER_COLUMNS = sql`u.id, u.email, u.name, COALESCE(u."emailVerified", false) AS "emailVerified",
  ${iso(sql`u."createdAt"`)} AS "createdAt", ${iso(sql`u."updatedAt"`)} AS "updatedAt"`;

function runningTenant(member: string): string {
  const tenant = getCurrentDomainOrNull();
  if (tenant) return tenant;
  throw new IdentityRefusedError(
    'no_tenant',
    `ctx.internals.${member}: no tenant runs here. Membership is changed in the tenant the ` +
      'request or job runs as; enter one with ctx.internals.withTenantIsolation (outside a ' +
      'request that needs the "tenant:enter" capability).',
  );
}

/** At most one tenant exists, so every user belongs to it. */
export async function isSingleTenantInstance(db: Database = getDb()): Promise<boolean> {
  const r = await sql<{ solo: boolean }>`
    SELECT COUNT(*) <= 1 AS solo FROM zv_tenants`.execute(db);
  return r.rows[0]?.solo === true;
}

async function userByEmail(db: Database, email: string): Promise<IdentityUser | null> {
  const r = await sql<IdentityUser>`
    SELECT ${USER_COLUMNS} FROM "user" u WHERE lower(u.email) = ${email}`.execute(db);
  return r.rows[0] ?? null;
}

const isUniqueViolation = (err: unknown) => sqlState(err) === '23505';

/**
 * Whether `user_email_lower_key` (migration 048) is built and valid: one
 * account per address whatever its case. 048 skips it where accounts already
 * share an address in another case; `emailCaseDuplicates` names them.
 */
export async function emailCaseUniqueEnforced(db: Database = getDb()): Promise<boolean> {
  const r = await sql<{ ok: boolean }>`
    SELECT indisvalid AND indisunique AS ok FROM pg_index
     WHERE indexrelid = to_regclass('user_email_lower_key')`.execute(db);
  return r.rows[0]?.ok === true;
}

/** Addresses more than one account holds, in different cases. */
export async function emailCaseDuplicates(
  db: Database = getDb(),
): Promise<Array<{ email: string; ids: string[] }>> {
  const r = await sql<{ email: string; ids: string[] }>`
    SELECT lower(email) AS email, array_agg(id ORDER BY id) AS ids FROM "user"
     GROUP BY 1 HAVING count(*) > 1 ORDER BY 1`.execute(db);
  return r.rows;
}

/** One line for the boot log and the health check when the index is missing. */
export async function emailCaseUniquenessProblem(db: Database = getDb()): Promise<string | null> {
  if (await emailCaseUniqueEnforced(db)) return null;
  const twins = await emailCaseDuplicates(db);
  return (
    'user_email_lower_key is not built, so an address can get a second account in another case' +
    (twins.length
      ? `: ${twins.map((t) => `${t.email} (${t.ids.join(', ')})`).join('; ')} belong to more than one account`
      : '') +
    '. See "Accounts that share an address in another case" in docs/platform/troubleshooting.md.'
  );
}

/**
 * Casbin writes on its own connection, so a grant made inside the caller's
 * transaction outlived its rollback (and a revoke did too). It follows the
 * commit instead; outside a transaction there is nothing to wait for.
 */
async function afterCommit(job: () => Promise<void>): Promise<void> {
  if (getCurrentTenantTrx()) onAfterCommit(job);
  else await job();
}

/** A trimmed display name, refused when it carries a NUL Postgres cannot store. */
function normalName(name: unknown): string {
  const n = String(name).trim();
  if (n.includes('\0')) {
    throw new IdentityRefusedError('invalid_input', 'A name cannot hold a NUL.');
  }
  return n;
}

function normalEmail(email: unknown): string {
  const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
  // No control characters: Postgres refuses a NUL in text, and that 22021 would
  // abort the caller's transaction instead of answering invalid_input.
  if (!/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(e)) {
    throw new IdentityRefusedError('invalid_input', `Not an email address: ${String(email)}`);
  }
  return e;
}

/** Casbin grades that are plain membership, which another tenant may also hold. */
const PLAIN_GRADES: ReadonlySet<string> = new Set(['member', 'viewer'].map(casbinTenantRole));

/**
 * Whether `tenant` (the running one, or null) may be handed an account that
 * already exists. A found account was the IdP's to sign in as (`auth:session`)
 * and re-address (`updateUserProfile`): one tenant's IdP asserting an address
 * took over whoever held it. Allowed:
 *   - single-tenant: every account but god and the instance admins — the one
 *     tenant holds them all, and an install moving to SSO links its users;
 *   - otherwise a member here (lapsed too: a returning employee) with no power
 *     elsewhere beyond plain membership — no god, no `'*'` or instance grant,
 *     no other tenant's owner/admin;
 *   - or a bare record: no credential, no membership, no grant — nobody can
 *     sign into it, so there is nothing to take over.
 * Anyone else joins through an invitation, which proves control of the address.
 */
export async function mayClaim(
  db: Database,
  userId: string,
  tenant: string | null,
): Promise<boolean> {
  const r = (
    await sql<{
      god: boolean;
      here: boolean;
      admin_elsewhere: boolean;
      anywhere: boolean;
    }>`
      SELECT COALESCE((SELECT role = 'god' FROM "user" WHERE id = ${userId}), false) AS god,
             EXISTS (SELECT 1 FROM ${membershipsOf(userId)}
                      WHERE tu.tenant_id = ${tenant}::uuid) AS here,
             EXISTS (SELECT 1 FROM ${membershipsOf(userId)}
                      WHERE tu.tenant_id <> ${tenant}::uuid
                        AND tu.role NOT IN ('member', 'viewer')) AS admin_elsewhere,
             EXISTS (SELECT 1 FROM ${membershipsOf(userId)}) AS anywhere`.execute(db)
  ).rows[0]!;
  // Not god, from here on: the admin checks below take that from this read, not
  // from `isGodUser`, whose pool read was a second connection inside the caller's
  // transaction (for a user who is not the caller, its cache is cold).
  if (r.god) return false;
  if (tenant === DEFAULT_TENANT_ID && (await isSingleTenantInstance(db))) {
    return !(await requireInstanceAdmin(userId, false));
  }
  const e = await getEnforcer();
  // The baseline `member` row every account holds is nobody's grant of power.
  const roles = (await e.getFilteredGroupingPolicy(0, userId)).filter((g) => !isMemberBaseline(g));
  const rules = await e.getFilteredPolicy(0, userId);
  if (r.here) {
    if (r.admin_elsewhere) return false;
    if (tenant === DEFAULT_TENANT_ID && (await requireInstanceAdmin(userId, false))) return false;
    return (
      !roles.some((g) => g[2] !== tenant && !PLAIN_GRADES.has(g[1]!)) &&
      !rules.some((p) => p[1] !== tenant)
    );
  }
  if (r.anywhere || roles.length || rules.length) return false;
  // `account` is better-auth's, readable on its pool only (the request's role
  // has no grant on it, by design — migration 044).
  const auth = await getAuth().$context;
  return (await auth.internalAdapter.findAccounts(userId)).length === 0;
}

function claimRefused(email: string): IdentityRefusedError {
  return new IdentityRefusedError(
    'account_exists',
    `An account for ${email} exists and this tenant has no claim to it; the person joins ` +
      'through an invitation, which proves they control the address.',
  );
}

/**
 * better-auth's own internalAdapter, re-pointed at `trx` when one is open. ponytail:
 * hooks are the engine's databaseHooks only — what better-auth gathers too while no
 * plugin in use returns databaseHooks from init(); one that did needs adding.
 */
async function userAdapter(trx: Database | undefined) {
  const ctx = await getAuth().$context;
  return trx
    ? createInternalAdapter(kyselyAdapter(trx, { type: 'postgres' })(ctx.options), {
        options: ctx.options,
        logger: ctx.logger,
        generateId: ctx.generateId,
        hooks: ctx.options.databaseHooks
          ? [{ source: 'user', hooks: ctx.options.databaseHooks }]
          : [],
      })
    : ctx.internalAdapter;
}

/**
 * The account for `email`, created when there is none: through better-auth (its
 * hooks, its id), verified, passwordless, at the column-default role — never
 * god. Allowed while self-registration is off: the administrator who approved
 * the capability authorised it. The account lands in no tenant. An existing
 * account is returned only when the running tenant may claim it (`mayClaim`),
 * otherwise `account_exists`.
 */
export async function provisionUser(
  input: { email: string; name?: string },
  actor: string,
): Promise<{ user: IdentityUser; created: boolean }> {
  const email = normalEmail(input.email);
  // Inside the caller's transaction when one is open: better-auth's own pool
  // committed the account at once, so a provisioning that failed after this
  // left it behind — answered `created`, on a single-tenant instance a member.
  const trx = getCurrentTenantTrx();
  const db = trx ?? getDb();
  const tenant = getCurrentDomainOrNull();
  const existing = await userByEmail(db, email);
  if (existing) {
    if (!(await mayClaim(db, existing.id, tenant))) throw claimRefused(email);
    return { user: existing, created: false };
  }
  const name = (input.name === undefined ? '' : normalName(input.name)) || email.split('@')[0]!;
  const users = await userAdapter(trx);
  const raced = await withSavepoint(
    db,
    'zv_provision_user',
    async () => {
      // The INSERT and its member-role trigger only; the hooks read the pool.
      await asEngineRole(db, () =>
        withAuthorizedUserCreation(() =>
          users.createUser({ email, name, emailVerified: true }, { method: 'admin' }),
        ),
      );
      return null;
    },
    async (err) => {
      // A concurrent provision of the same email won the unique index.
      const winner = isUniqueViolation(err) ? await userByEmail(db, email) : null;
      if (winner) return winner;
      throw err;
    },
  );
  if (raced) {
    if (!(await mayClaim(db, raced.id, tenant))) throw claimRefused(email);
    return { user: raced, created: false };
  }
  const user = await userByEmail(db, email);
  if (!user) throw new Error(`provisionUser: ${email} vanished after it was created`);
  await auditLog(db, {
    type: 'user.created',
    resourceId: user.id,
    resourceType: 'user',
    metadata: { actor, reason: 'identity.provision' },
  });
  return { user, created: true };
}

const BCRYPT_HASH = /^\$2[aby]\$(0[4-9]|1[0-5])\$[./A-Za-z0-9]{53}$/;
const ARGON2_HASH =
  /^\$argon2(?:id|i|d)\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]{11,64}\$[A-Za-z0-9+/]{16,128}$/;

/**
 * Whether `importUsers` keeps `hash`: bcrypt (`$2a$`/`$2b$`/`$2y$`, cost 4–15) or
 * argon2 version 19 in PHC form, at parameters one sign-in can afford (the
 * engine's own argon2 ceilings, `lib/auth.ts`). Anything else — plaintext, a
 * crypt or pbkdf2 format, a broken string — `Bun.password.verify` cannot check,
 * or would spend minutes or gigabytes on at every sign-in attempt.
 */
export function importableHash(hash: string): boolean {
  if (BCRYPT_HASH.test(hash)) return true;
  const m = ARGON2_HASH.exec(hash);
  if (!m) return false;
  const [mem, t, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return p >= 1 && p <= 16 && mem >= 8 * p && mem <= 1_048_576 && t >= 1 && t <= 20;
}

export interface ImportedUser {
  email: string;
  name?: string;
  emailVerified?: boolean;
  /** Checked by `importableHash`; null or absent makes an account with no password. */
  passwordHash?: string | null;
  /** Barred from signing in by any method (`"user".banned`, source `users.import`). */
  banned?: boolean;
  /** When that ban ends (`"user".banned_until`, ADR 0066); absent = never. The route checks it. */
  bannedUntil?: Date;
}

/**
 * Create every account in `users` in the caller's transaction, all or none,
 * through better-auth as `provisionUser` does — at the column-default role,
 * never god, in no tenant (membership is `POST /api/tenants/:id/members`) — each
 * keeping the password hash the old system stored. The engine verifies it and
 * rehashes it to argon2id at the first sign-in (`lib/auth.ts`). An address that
 * exists, in any case, refuses the batch (409) before anything is written: an
 * import never takes over an account. The hash is written to `account` only, so
 * no revision or answer carries it; the caller audits each account it gets back.
 */
export async function importUsers(users: readonly ImportedUser[]): Promise<IdentityUser[]> {
  const trx = getCurrentTenantTrx();
  const db = trx ?? getDb();
  const rows = users.map((u) => ({ ...u, email: normalEmail(u.email) }));
  const emails = rows.map((u) => u.email);
  const repeated = emails.filter((e, i) => emails.indexOf(e) !== i);
  const taken = (
    await sql<{ email: string }>`
      SELECT lower(email) AS email FROM "user" WHERE lower(email) = ANY(${emails}::text[])`.execute(
      db,
    )
  ).rows.map((r) => r.email);
  const refused = [...new Set([...repeated, ...taken])];
  if (refused.length) {
    throw problem(
      'user.email_taken',
      409,
      `These addresses already have an account or appear twice: ${refused.join(', ')}`,
      { emails: refused },
    );
  }
  const adapter = await userAdapter(trx);
  const created: IdentityUser[] = [];
  for (const u of rows) {
    const name = (u.name === undefined ? '' : normalName(u.name)) || u.email.split('@')[0]!;
    try {
      await asEngineRole(db, () =>
        withAuthorizedUserCreation(async () => {
          const user = await adapter.createUser(
            { email: u.email, name, emailVerified: u.emailVerified === true },
            { method: 'admin' },
          );
          if (u.passwordHash) {
            await adapter.linkAccount({
              providerId: 'credential',
              accountId: user.id,
              userId: user.id,
              password: u.passwordHash,
            });
          }
          // In the same transaction as the account: it never exists unbarred.
          if (u.banned) {
            await sql`UPDATE "user" SET banned = true, ban_source = 'users.import',
                                     banned_until = ${u.bannedUntil?.toISOString() ?? null}::timestamptz
                       WHERE id = ${user.id}`.execute(db);
          }
        }),
      );
    } catch (err) {
      // A concurrent import won the unique index; thrown, so the batch rolls back.
      if (isUniqueViolation(err)) {
        throw problem('user.email_taken', 409, `${u.email} already has an account`, {
          emails: [u.email],
        });
      }
      throw err;
    }
    const user = await userByEmail(db, u.email);
    if (!user) throw new Error(`importUsers: ${u.email} vanished after it was created`);
    created.push(user);
  }
  return created;
}

/**
 * Users of the running tenant: a membership row there, lapsed included (still
 * the tenant's to read and deprovision) — or every user on a single-tenant
 * instance. Ordered by creation; `limit` at most 1000.
 */
export async function listTenantUsers(
  db: Database,
  q: { email?: string; userId?: string; limit?: number; offset?: number } = {},
): Promise<IdentityMember[]> {
  const tenant = runningTenant('listTenantUsers');
  const everyone = tenant === DEFAULT_TENANT_ID && (await isSingleTenantInstance(db));
  // NaN reached LIMIT as a bigint error that aborted the caller's transaction.
  for (const v of [q.limit, q.offset]) {
    if (v !== undefined && !Number.isSafeInteger(Math.trunc(v))) {
      throw new IdentityRefusedError('invalid_input', `Not a number: ${String(v)}`);
    }
  }
  const limit = Math.min(1000, Math.max(0, Math.trunc(q.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(q.offset ?? 0));
  const r = await sql<
    IdentityUser & {
      role: TenantRole | null;
      valid_from: string | null;
      valid_to: string | null;
      in_force: boolean | null;
    }
  >`
    SELECT ${USER_COLUMNS}, tu.role, ${iso(sql`tu.valid_from`)} AS valid_from,
           ${iso(sql`tu.valid_to`)} AS valid_to, ${activeMembership('tu')} AS in_force
      FROM "user" u
      LEFT JOIN zv_tenant_users tu ON tu.user_id = u.id AND tu.tenant_id = ${tenant}::uuid
     WHERE (${everyone} OR tu.user_id IS NOT NULL)
       AND (${q.email ?? null}::text IS NULL OR lower(u.email) = lower(${q.email ?? null}::text))
       AND (${q.userId ?? null}::text IS NULL OR u.id = ${q.userId ?? null}::text)
     ORDER BY u."createdAt", u.id
     LIMIT ${limit} OFFSET ${offset}`.execute(db);
  return r.rows.map(({ role, valid_from, valid_to, in_force, ...user }) => ({
    ...user,
    membership: role
      ? { role, validFrom: valid_from!, validTo: valid_to, inForce: in_force === true }
      : null,
  }));
}

/**
 * Why `userId` is not the running tenant's alone, or null when it is. Locks the
 * row, so the answer holds until the caller's transaction ends. `held`: the
 * caller already knows the tenant had them (a membership it just removed).
 */
async function notOwnedBy(
  db: Database,
  userId: string,
  tenant: string,
  held = false,
): Promise<
  'missing' | 'god' | 'instance_admin' | 'not_member' | 'other_tenant' | 'other_grants' | null
> {
  const r = await asEngineRole(db, () =>
    sql<{ role: string | null }>`SELECT role FROM "user" WHERE id = ${userId} FOR UPDATE`.execute(
      db,
    ),
  );
  if (!r.rows[0]) return 'missing';
  // Read on the caller's transaction, so the admin check below need not (`mayClaim`).
  if (r.rows[0].role === 'god') return 'god';
  if (tenant === DEFAULT_TENANT_ID && (await requireInstanceAdmin(userId, false))) {
    return 'instance_admin';
  }
  if (await isSingleTenantInstance(db)) return null;
  const rows = (
    await sql<{ here: boolean; elsewhere: boolean }>`
      SELECT COALESCE(bool_or(tu.tenant_id = ${tenant}::uuid), false) AS here,
             COALESCE(bool_or(tu.tenant_id <> ${tenant}::uuid), false) AS elsewhere
        FROM ${membershipsOf(userId)}`.execute(db)
  ).rows[0];
  if (rows?.elsewhere) return 'other_tenant';
  // No row here is no tenant's account, not this one's: provisionUser finds it
  // by email, and re-addressing it handed its password reset to this tenant's IdP.
  if (!rows?.here && !held) return 'not_member';
  // A grant in '*' or another domain is power the instance gave, not this tenant.
  const e = await getEnforcer();
  const roles = (await e.getFilteredGroupingPolicy(0, userId)).filter(
    (g) => g[2] !== tenant && !isMemberBaseline(g),
  );
  const rules = (await e.getFilteredPolicy(0, userId)).filter((p) => p[1] !== tenant);
  return roles.length || rules.length ? 'other_grants' : null;
}

/**
 * Change the name and/or email of a user the running tenant alone holds. An
 * email another account has is refused, case-insensitively.
 */
export async function updateUserProfile(
  db: Database,
  userId: string,
  patch: { name?: string; email?: string },
  actor: string,
): Promise<IdentityUser> {
  const tenant = runningTenant('updateUserProfile');
  const email = patch.email === undefined ? null : normalEmail(patch.email);
  const name = patch.name === undefined ? null : normalName(patch.name);
  if (name === '') throw new IdentityRefusedError('invalid_input', 'A name cannot be empty.');

  const why = await notOwnedBy(db, userId, tenant);
  if (why === 'missing') throw new IdentityRefusedError('no_such_user', `No user ${userId}.`);
  if (why) {
    throw new IdentityRefusedError(
      'user_not_owned',
      `User ${userId} is not this tenant's alone (${why}); their profile is changed by an ` +
        'instance administrator.',
    );
  }
  // A tenant's IdP renames its members, not the people who administer it.
  await refuseAdministrator(db, userId, await currentMembership(db, tenant, userId));
  // The probe refuses a committed address in another case; the unique index
  // refuses one a concurrent writer is committing, under a savepoint so its 23505
  // does not abort the caller's transaction.
  const user = await withSavepoint(
    db,
    'zv_update_profile',
    async () =>
      (
        await asEngineRole(db, () =>
          sql<IdentityUser>`
          UPDATE "user" u SET name = COALESCE(${name}, u.name), email = COALESCE(${email}, u.email),
                              "updatedAt" = now()
           WHERE u.id = ${userId}
             AND (${email}::text IS NULL OR NOT EXISTS (
                   SELECT 1 FROM "user" o WHERE lower(o.email) = ${email} AND o.id <> ${userId}))
          RETURNING ${USER_COLUMNS}`.execute(db),
        )
      ).rows[0],
    (err) => {
      if (isUniqueViolation(err)) return undefined;
      throw err;
    },
  );
  if (!user) throw new IdentityRefusedError('email_taken', `${email} belongs to another account.`);
  await auditLog(db, {
    type: 'user.profile_updated',
    resourceId: userId,
    resourceType: 'user',
    metadata: { actor, tenant_id: tenant, fields: Object.keys(patch) },
  });
  return user;
}

async function tenantSlug(db: Database, tenantId: string): Promise<string | null> {
  const r = await sql<{ slug: string }>`
    SELECT slug FROM zv_tenants WHERE id = ${tenantId}::uuid`.execute(db);
  return r.rows[0]?.slug ?? null;
}

/**
 * Upsert `userId`'s membership of `tenantId` at `role`, and make the Casbin
 * grant in the tenant's domain match once the transaction commits. `reopen`
 * also puts a lapsed or future membership in force from now — what an
 * administrator adding someone means. `reach` replaces the reach (read and write); without
 * it a new row reads `self` and an existing one keeps its own. Answers the
 * reach the row holds. Not audited: the caller records who asked.
 */
export async function grantTenantMembership(
  db: Database,
  tenant: { id: string; slug: string | null },
  userId: string,
  role: TenantRole,
  opts: { invitedBy?: string | null; reopen: boolean; reach?: TenantReach },
): Promise<TenantReach> {
  return (await writeMembership(db, tenant, userId, role, opts, false))!;
}

/** Only where there is no membership, ended ones included: null, and nothing changed, where there is. */
export function addTenantMembership(
  db: Database,
  tenant: { id: string; slug: string | null },
  userId: string,
  role: TenantRole,
  opts: { invitedBy?: string | null; reach?: TenantReach },
): Promise<TenantReach | null> {
  return writeMembership(db, tenant, userId, role, { ...opts, reopen: false }, true);
}

async function writeMembership(
  db: Database,
  tenant: { id: string; slug: string | null },
  userId: string,
  role: TenantRole,
  opts: { invitedBy?: string | null; reopen: boolean; reach?: TenantReach },
  onlyNew: boolean,
): Promise<TenantReach | null> {
  const reach = opts.reach;
  const list = reach?.scope_list
    ? sql`ARRAY[${sql.join(reach.scope_list.map((id) => sql`${id}::uuid`))}]::uuid[]`
    : sql`NULL::uuid[]`;
  const r = await sql<TenantReach>`
    INSERT INTO zv_tenant_users (tenant_id, user_id, role, invited_by, read_scope, scope_list,
                                 write_scope)
    VALUES (${tenant.id}, ${userId}, ${role}, ${opts.invitedBy ?? null},
            ${reach?.read_scope ?? 'self'}, ${list}, ${reach?.write_scope ?? 'self'})
    ON CONFLICT (tenant_id, user_id) ${
      onlyNew
        ? sql`DO NOTHING`
        : sql`DO UPDATE SET role = EXCLUDED.role
      ${reach ? sql`, read_scope = EXCLUDED.read_scope, scope_list = EXCLUDED.scope_list, write_scope = EXCLUDED.write_scope` : sql``}
      ${opts.reopen ? sql`, valid_from = LEAST(zv_tenant_users.valid_from, now()), valid_to = NULL` : sql``}`
    }
    RETURNING read_scope, scope_list::text[] AS scope_list, write_scope
  `.execute(db);
<<<<<<< HEAD
  if (onlyNew && r.rows.length === 0) return null;
=======
  // From its first membership on, the parent has no say in who administers it (ADR 0110).
  // A request's role only reads `zv_tenants`.
  await asEngineRole(db, () =>
    sql`UPDATE zv_tenants SET awaiting_first_admin = false
         WHERE id = ${tenant.id} AND awaiting_first_admin`.execute(db),
  );
>>>>>>> 998895d34 (A unit's administrator creates units below it (ADR 0110))
  await afterCommit(async () => {
    const e = await getEnforcer();
    for (const r of TENANT_ROLES) {
      await e.deleteRoleForUser(userId, casbinTenantRole(r), tenant.id);
    }
    await e.addRoleForUser(userId, casbinTenantRole(role), tenant.id);
    await invalidateUserPermCache(userId);
    if (tenant.slug) await invalidateTenantCache(tenant.slug, tenant.id, userId);
  });
  const row = r.rows[0];
  return {
    read_scope: row?.read_scope ?? 'self',
    scope_list: row?.scope_list ?? null,
    write_scope: row?.write_scope ?? 'self',
  };
}

/**
 * Remove `userId` from `tenantId` with every role they hold in its domain — an
 * invited `manager` or custom role too (migration 034's trigger does the same
 * on the table; this updates the live model). Whether a row went.
 */
export async function revokeTenantMembership(
  db: Database,
  tenant: { id: string; slug: string | null },
  userId: string,
): Promise<boolean> {
  const r = await sql`
    DELETE FROM zv_tenant_users WHERE tenant_id = ${tenant.id} AND user_id = ${userId}
    RETURNING id`.execute(db);
  await afterCommit(async () => {
    await (await getEnforcer()).deleteRolesForUser(userId, tenant.id);
    await invalidateUserPermCache(userId);
    if (tenant.slug) await invalidateTenantCache(tenant.slug, tenant.id, userId);
  });
  return r.rows.length > 0;
}

async function currentMembership(db: Database, tenant: string, userId: string) {
  const r = await sql<{ role: TenantRole; valid_to: string | null }>`
    SELECT role, ${iso(sql`valid_to`)} AS valid_to FROM zv_tenant_users
     WHERE tenant_id = ${tenant}::uuid AND user_id = ${userId} FOR UPDATE`.execute(db);
  return r.rows[0] ?? null;
}

async function inForceAnywhere(db: Database, userId: string): Promise<boolean> {
  const r = await sql<{ any: boolean }>`
    SELECT EXISTS (SELECT 1 FROM ${membershipsOf(userId)}
                    WHERE ${activeMembership('tu')}) AS any`.execute(db);
  return r.rows[0]?.any === true;
}

/**
 * An owner or admin of the running tenant — by grade, or by a Casbin grant in
 * its domain, which in the default tenant is an instance admin — is a tenant
 * administrator's to remove or suspend, as to demote: the revoke drops every
 * role in the domain, with or without a membership row.
 */
async function refuseAdministrator(db: Database, userId: string, had: { role: TenantRole } | null) {
  // God from the caller's transaction, as in `mayClaim`.
  const god = async () =>
    (
      await asEngineRole(db, () =>
        sql<{ role: string | null }>`SELECT role FROM "user" WHERE id = ${userId}`.execute(db),
      )
    ).rows[0]?.role === 'god';
  if ((had && !EXTENSION_ROLES.has(had.role)) || (await isTenantAdmin(userId, await god()))) {
    throw new IdentityRefusedError(
      'role_not_allowed',
      `User ${userId} administers this tenant; a tenant administrator changes that.`,
    );
  }
}

/**
 * Make `userId` a `member` or `viewer` of the running tenant, or move them
 * between the two. Dates stay: a membership the business ended is not reopened
 * by provisioning. An `owner` or `admin` is a tenant administrator's to change.
 */
export async function addTenantMember(
  db: Database,
  userId: string,
  role: string,
  actor: string,
): Promise<'added' | 'role_changed' | 'unchanged'> {
  const tenant = runningTenant('addTenantMember');
  if (!EXTENSION_ROLES.has(role)) {
    throw new IdentityRefusedError(
      'role_not_allowed',
      `An extension grants "member" or "viewer", not "${role}".`,
    );
  }
  const user = await asEngineRole(db, () =>
    sql`SELECT 1 FROM "user" WHERE id = ${userId} FOR KEY SHARE`.execute(db),
  );
  if (!user.rows.length) throw new IdentityRefusedError('no_such_user', `No user ${userId}.`);
  const had = await currentMembership(db, tenant, userId);
  if (had && !EXTENSION_ROLES.has(had.role)) {
    throw new IdentityRefusedError(
      'role_not_allowed',
      `User ${userId} is "${had.role}" of this tenant; a tenant administrator changes that.`,
    );
  }
  await grantTenantMembership(
    db,
    { id: tenant, slug: await tenantSlug(db, tenant) },
    userId,
    role as TenantRole,
    { reopen: false },
  );
  await auditLog(db, {
    type: 'tenant.member_added',
    tenantId: tenant,
    resourceId: userId,
    resourceType: 'tenant_member',
    metadata: { actor, tenant_id: tenant, role, previous_role: had?.role ?? null },
  });
  if (!had) return 'added';
  return had.role === role ? 'unchanged' : 'role_changed';
}

/**
 * Remove `userId` from the running tenant. `orphaned`: no tenant holds the
 * account any more and nothing else does (god, instance admin, a grant
 * elsewhere) — deleting it (`deleteUser`, `auth:users`) is then the caller's
 * call. Never true for a user this tenant did not have. `inForceAnywhere`: a
 * membership in force remains somewhere, so a session still opens something.
 */
export async function removeTenantMember(
  db: Database,
  userId: string,
  actor: string,
): Promise<{ removed: boolean; orphaned: boolean; inForceAnywhere: boolean }> {
  const tenant = runningTenant('removeTenantMember');
  // Locked first: two tenants removing the same person serialize here, so the
  // second sees the first's removal and one of them finds the account orphaned.
  const user = await asEngineRole(db, () =>
    sql`SELECT 1 FROM "user" WHERE id = ${userId} FOR UPDATE`.execute(db),
  );
  if (!user.rows.length) return { removed: false, orphaned: false, inForceAnywhere: false };
  await refuseAdministrator(db, userId, await currentMembership(db, tenant, userId));
  const removed = await revokeTenantMembership(
    db,
    { id: tenant, slug: await tenantSlug(db, tenant) },
    userId,
  );
  if (removed) {
    await auditLog(db, {
      type: 'tenant.member_removed',
      tenantId: tenant,
      resourceId: userId,
      resourceType: 'tenant_member',
      metadata: { actor, tenant_id: tenant },
    });
  }
  // Every row, lapsed ones too: another tenant's expired membership is its
  // history, and deleting the account would cascade it away.
  const left = await sql`SELECT 1 FROM ${membershipsOf(userId)} LIMIT 1`.execute(db);
  const hadIt = removed || (tenant === DEFAULT_TENANT_ID && (await isSingleTenantInstance(db)));
  const orphaned =
    hadIt && !left.rows.length && (await notOwnedBy(db, userId, tenant, true)) === null;
  return { removed, orphaned, inForceAnywhere: await inForceAnywhere(db, userId) };
}

/**
 * Set when `userId`'s membership of the running tenant ends: `'now'`, an
 * ISO-8601 instant, or null (open-ended). `ifInForce` changes only a membership
 * in force; `ifValidTo` only one whose end is still exactly that value (as this
 * API returned it) — a date somebody else wrote since wins. Null when the user
 * is no member here.
 */
export async function setTenantMembershipEnd(
  db: Database,
  userId: string,
  validTo: string | null,
  guard: { ifInForce?: boolean; ifValidTo?: string | null } = {},
  actor = 'engine',
): Promise<{
  changed: boolean;
  previousValidTo: string | null;
  validTo: string | null;
  inForceAnywhere: boolean;
} | null> {
  const tenant = runningTenant('setTenantMembershipEnd');
  if (guard.ifValidTo === 'now') {
    throw new IdentityRefusedError('invalid_input', 'ifValidTo takes an instant, not "now".');
  }
  // Postgres judges the instant, under a savepoint: Date.parse accepts some it
  // refuses (year 0, before 4713 BC), whose 22008 aborted the caller's transaction.
  // '±infinity' it takes, but `iso` reads an infinite end back as null — open-ended,
  // in force — so '-infinity' would end a membership forever while saying it had not.
  for (const v of [validTo, guard.ifValidTo]) {
    if (typeof v !== 'string' || v === 'now') continue;
    const ok = await withSavepoint(
      db,
      'zv_membership_end',
      async () => {
        const r = await sql<{ ok: boolean }>`SELECT isfinite(${v}::timestamptz) AS ok`.execute(db);
        return r.rows[0]!.ok === true;
      },
      () => false,
    );
    if (!ok) throw new IdentityRefusedError('invalid_input', `Not an instant: ${v}`);
  }
  const had = await currentMembership(db, tenant, userId);
  if (!had) return null;
  await refuseAdministrator(db, userId, had);
  const end = validTo === 'now' ? sql`now()` : sql`${validTo}::timestamptz`;
  const r = await sql<{ valid_to: string | null }>`
    UPDATE zv_tenant_users tu SET valid_to = ${end}
     WHERE tu.tenant_id = ${tenant}::uuid AND tu.user_id = ${userId}
       AND (${guard.ifInForce === true} IS FALSE OR ${activeMembership('tu')})
       AND (${'ifValidTo' in guard} IS FALSE
            OR tu.valid_to IS NOT DISTINCT FROM ${guard.ifValidTo ?? null}::timestamptz)
    RETURNING ${iso(sql`tu.valid_to`)} AS valid_to`.execute(db);
  const changed = r.rows.length > 0;
  if (changed) {
    const slug = await tenantSlug(db, tenant);
    // After the commit, as for a grant: the sweep it asks for closes the user's
    // sockets and streams in this tenant now, not at the next periodic tick.
    await afterCommit(async () => {
      await invalidateUserPermCache(userId);
      if (slug) await invalidateTenantCache(slug, tenant, userId);
    });
    await auditLog(db, {
      type: 'tenant.member_updated',
      tenantId: tenant,
      resourceId: userId,
      resourceType: 'tenant_member',
      metadata: { actor, tenant_id: tenant, valid_to: r.rows[0]!.valid_to, previous: had.valid_to },
    });
  }
  return {
    changed,
    previousValidTo: had.valid_to,
    validTo: changed ? r.rows[0]!.valid_to : had.valid_to,
    inForceAnywhere: await inForceAnywhere(db, userId),
  };
}
