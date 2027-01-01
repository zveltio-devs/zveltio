import { readPostgres, type UsersTable } from './adopt.js';
import { engineFetch, engineUrlOf } from '../lib/engine-session.js';
import { type Call, KEY_MAP, loadKeyMap, makeCall, openRun, why } from './adopt-data.js';

/**
 * `zveltio adopt users` (ADR 0054 slice 3b2): copy the users of a Supabase
 * `auth.users` or Directus `directus_users` table into the engine through
 * `POST /api/users/import`, keeping each password hash as it is. The key map
 * (`byod_key_map`, collection = the source users table) holds source id ->
 * engine user id, so a re-run creates nobody twice and `adopt data` resolves
 * user references. The source is read only.
 *
 * `/api/users/*` and `/api/tenants/*` answer a signed-in instance administrator
 * only (a key gets 403): those calls use the session of `zveltio login`; the
 * key map is written through the data API with ZVELTIO_API_KEY.
 */

// ── Pure parts ──────────────────────────────────────────────────────────────

// Mirror of `importableHash` in packages/engine/src/lib/identity.ts (the CLI cannot import the engine);
// the engine's `cli-adopt-users-mirror.test.ts` holds this and the address rule below to its own.
const BCRYPT_HASH = /^\$2[aby]\$(0[4-9]|1[0-5])\$[./A-Za-z0-9]{53}$/;
const ARGON2_HASH =
  /^\$argon2(?:id|i|d)\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$[A-Za-z0-9+/]{11,64}\$[A-Za-z0-9+/]{16,128}$/;
export function importableHash(hash: string): boolean {
  if (BCRYPT_HASH.test(hash)) return true;
  const m = ARGON2_HASH.exec(hash);
  if (!m) return false;
  const [mem, t, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return p >= 1 && p <= 16 && mem >= 8 * p && mem <= 1_048_576 && t >= 1 && t <= 20;
}

// Mirror of zod 4's `z.string().email()` regex, which is what the import route validates with.
export const ENGINE_EMAIL =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

export interface SrcUser {
  key: string;
  email: string | null;
  hash: string | null;
  name: string | null;
  verified: boolean;
  /** The source bars this user from signing in: imported banned, so the engine does not let them back in. */
  blocked: boolean;
  /** When that ban ends (ISO 8601), or null: it never does. */
  until: string | null;
}
export interface UserSrc {
  /** Users with a key after `after`, ordered by key text. */
  page(after: string | null, limit: number): Promise<SrcUser[]>;
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

export function pgUserSource(tx: Bun.SQL, u: UsersTable): UserSrc {
  return {
    async page(after, limit) {
      const sel = [
        `${q(u.idCol)}::text AS k`,
        `${q(u.emailCol)}::text AS email`,
        // Supabase writes '' for a user with no password (OAuth, SSO, magic link).
        `nullif(${q(u.hashCol)}::text, '') AS hash`,
        `${u.nameExpr ?? 'NULL'}::text AS name`,
        `coalesce(${u.verifiedExpr ?? 'false'}, false) AS verified`,
        `coalesce(${u.blockedExpr ?? 'false'}, false) AS blocked`,
        `to_json((${u.untilExpr ?? 'NULL'})::timestamptz) #>> '{}' AS until`,
      ].join(', ');
      const where = after === null ? '' : `WHERE ${q(u.idCol)}::text > $1`;
      const rows = (await tx.unsafe(
        `SELECT ${sel} FROM ${q(u.schema)}.${q(u.table)} ${where} ORDER BY ${q(u.idCol)}::text LIMIT ${limit}`,
        after === null ? [] : [after],
      )) as {
        k: string;
        email: string | null;
        hash: string | null;
        name: string | null;
        verified: boolean;
        blocked: boolean;
        until: string | null;
      }[];
      return rows.map((r) => ({
        key: r.k,
        ...r,
        until: r.until && new Date(r.until).toISOString(),
      }));
    },
  };
}

// ── The run ─────────────────────────────────────────────────────────────────

export interface UsersReport {
  imported: number;
  /** An address the engine already had: mapped to that user, nobody created. */
  mapped: number;
  skipped: number;
  members: number;
  refused: string[];
  notes: string[];
  failed: boolean;
}
interface Opts {
  /** The data API (key map), in the base tenant. */
  call: Call;
  /** `/api/users` and `/api/tenants`, as a signed-in instance administrator. */
  admin: Call;
  src: UserSrc;
  /** The source users table's name in the key map: `auth.users`. */
  key: string;
  batch: number;
  /** Add every user to this tenant (slug or id) as a plain member. */
  tenant?: string;
}

const MEMBERS = (id: string) => `/api/tenants/${encodeURIComponent(id)}/members`;

export async function runAdoptUsers(o: Opts): Promise<UsersReport> {
  const rep: UsersReport = {
    imported: 0,
    mapped: 0,
    skipped: 0,
    members: 0,
    refused: [],
    notes: [],
    failed: false,
  };
  const stop = (m: string): UsersReport => {
    rep.notes.push(m);
    rep.failed = true;
    return rep;
  };

  // The tenant and who is already in it, before any write.
  let tenantId = '';
  const members = new Set<string>();
  /** Barred users of the source that map to an account already there. */
  const barredOnto = new Set<string>();
  if (o.tenant) {
    const t = await o.admin('GET', '/api/tenants');
    if (t.status !== 200) return stop(`cannot list the tenants: ${why(t)}`);
    const found = (
      (t.json as unknown as { tenants?: { id: string; slug: string }[] })?.tenants ?? []
    ).find((x) => x.id === o.tenant || x.slug === o.tenant);
    if (!found) return stop(`${o.tenant} is not a tenant (id or slug)`);
    tenantId = found.id;
    const m = await o.admin('GET', MEMBERS(tenantId));
    if (m.status !== 200) return stop(`cannot list the members of ${o.tenant}: ${why(m)}`);
    for (const x of (m.json as unknown as { members?: { user_id: string }[] })?.members ?? [])
      members.add(x.user_id);
  }

  const keymap = await loadKeyMap(o.call, o.key);

  // Every engine account, read once when first needed. `GET /api/users?search=` is a case-sensitive
  // LIKE and accounts may hold a mixed-case address, so the match is made here, exactly, ignoring case.
  let dir: { byEmail: Map<string, string>; byId: Map<string, string>; banned: Set<string> } | null =
    null;
  const directory = async (fresh = false) => {
    if (dir && !fresh) return dir;
    const d = {
      byEmail: new Map<string, string>(),
      byId: new Map<string, string>(),
      banned: new Set<string>(),
    };
    for (let page = 1; ; page++) {
      const r = await o.admin(
        'GET',
        `/api/users?${new URLSearchParams({ page: String(page), limit: '200' })}`,
      );
      if (r.status !== 200) throw new Error(`cannot list the users: ${why(r)}`);
      const users =
        (
          r.json as unknown as {
            users?: {
              id: string;
              email: string;
              banned?: boolean | null;
              banned_until?: string | null;
            }[];
          }
        )?.users ?? [];
      for (const u of users) {
        d.byEmail.set(u.email.toLowerCase(), u.id);
        d.byId.set(u.id, u.email);
        // The engine's rule (`zveltio_user_barred`): a ban whose end has passed bars nobody.
        if (u.banned && !(u.banned_until && Date.parse(u.banned_until) <= Date.now()))
          d.banned.add(u.id);
      }
      if (users.length < 200) break;
    }
    dir = d;
    return d;
  };
  /** Engine account of an address made or mapped in this run, and its address as the engine holds it. */
  const runEmail = new Map<string, string>(); // lowercase email -> id
  const engineEmail = new Map<string, string>(); // id -> address
  const withoutPassword = new Set<string>(); // addresses this run imported without one
  /** The first source user seen with an address: a second one must carry the same hash. */
  const seen = new Map<string, SrcUser>();

  // One page: accounts imported or mapped, key map written, members added. A report when the run stops.
  const settle = async (rows: SrcUser[]): Promise<UsersReport | null> => {
    // Who is imported this page, one account per address (the engine refuses a repeat).
    const todo = new Map<string, SrcUser[]>(); // lowercase email -> source users
    const ids = new Map<string, string>(); // source key -> engine id
    for (const u of rows) {
      const email = u.email?.trim().toLowerCase();
      // One account per address: a second source user is refused unless it has the same password.
      const first = email ? seen.get(email) : undefined;
      // Or one of the two has no password (single sign-on) and the source confirmed the address of
      // both: the same person, who signs in with the password the other one has.
      if (
        email &&
        first &&
        first.key !== u.key &&
        (first.hash ?? null) !== (u.hash ?? null) &&
        !((first.hash === null || u.hash === null) && first.verified && u.verified)
      ) {
        rep.refused.push(
          `${u.key}: same address as ${first.key} with a different password hash, not mapped to that account`,
        );
        continue;
      }
      if (email && (!first || (first.hash === null && u.hash !== null))) seen.set(email, u);
      const have = keymap.get(u.key);
      if (have) {
        rep.skipped++;
        ids.set(u.key, have);
        continue;
      }
      if (!email) {
        rep.refused.push(`${u.key}: no email address, not imported`);
      } else if (!ENGINE_EMAIL.test(email) || email.length > 254) {
        rep.refused.push(`${u.key}: ${email} is not an address the engine accepts, not imported`);
      } else if (u.hash && !importableHash(u.hash)) {
        rep.refused.push(
          `${u.key}: password hash is not a bcrypt or argon2 (v19) hash the engine can verify, not imported`,
        );
      } else if (runEmail.has(email)) {
        ids.set(u.key, runEmail.get(email)!); // an account made or mapped earlier in this run
        rep.mapped++;
        if (u.blocked) barredOnto.add(u.key);
        if (u.hash && withoutPassword.has(email))
          rep.notes.push(
            `${u.key}: ${email} was imported before without a password, and keeps none: a reset sets one`,
          );
      } else todo.set(email, [...(todo.get(email) ?? []), u]);
    }

    // An address the engine has: map it, create nobody. The rest are imported (a second pass at most).
    for (let pass = 0; todo.size && pass < 2; pass++) {
      const pending = [...todo.entries()];
      const res = await o.admin('POST', '/api/users/import', {
        users: pending.map(([email, us]) => {
          const u = us.find((x) => x.hash) ?? us[0];
          return {
            email,
            ...(u.name ? { name: u.name.slice(0, 255) } : {}),
            email_verified: u.verified,
            ...(u.hash ? { password_hash: u.hash } : {}),
            ...(u.blocked ? { banned: true, ...(u.until ? { banned_until: u.until } : {}) } : {}),
          };
        }),
      });
      if (res.status === 201) {
        const out = (res.json as unknown as { users: { id: string; email: string }[] }).users;
        pending.forEach(([email, us], i) => {
          for (const u of us) ids.set(u.key, out[i].id);
          runEmail.set(email, out[i].id);
          engineEmail.set(out[i].id, email);
          if (!us.some((u) => u.hash)) withoutPassword.add(email);
          rep.imported++;
          rep.mapped += us.length - 1; // the same address twice in the source: one account
          todo.delete(email);
        });
        break;
      }
      if (res.status !== 409) {
        const names = pending.flatMap(([, us]) => us.map((u) => u.key));
        return stop(
          `batch refused (${why(res)}); source ids: ${names.join(', ')}. Nothing of this batch was imported; fix or remove them and re-run.`,
        );
      }
      // 409: some addresses exist in the engine. Look each up; those become mappings.
      const d = await directory(pass === 1); // a second 409 means a concurrent import: read again
      for (const [email, us] of pending) {
        const id = d.byEmail.get(email);
        if (!id) continue;
        // A barred account (an earlier run's barred user, or banned in the engine) never takes an
        // active source user: mapped there, they could not sign in.
        if (d.banned.has(id) && us.some((u) => !u.blocked)) {
          for (const u of us)
            rep.refused.push(
              `${u.key}: ${email} belongs to an engine account that is banned, not mapped to it`,
            );
          todo.delete(email);
          continue;
        }
        for (const u of us) {
          ids.set(u.key, id);
          if (u.blocked && !d.banned.has(id)) barredOnto.add(u.key);
        }
        runEmail.set(email, id);
        engineEmail.set(id, d.byId.get(id)!);
        rep.mapped += us.length;
        todo.delete(email);
      }
      if (pass === 1 && todo.size) return stop(`the engine keeps refusing: ${why(res)}`);
    }
    if (todo.size) return stop('could not settle the addresses of this batch');

    // Key map: every source user that now has an engine id and no row yet.
    const fresh = rows.filter((u) => ids.has(u.key) && !keymap.has(u.key));
    if (fresh.length) {
      const km = await o.call('POST', `/api/data/${KEY_MAP}/bulk`, {
        records: fresh.map((u) => ({
          collection: o.key,
          source_key: u.key,
          record_id: ids.get(u.key),
        })),
      });
      // Not fatal to the users: a re-run finds their addresses (409) and maps them again.
      if (km.status !== 201)
        return stop(`key map write failed (${why(km)}); the users exist, re-run to map them`);
      for (const u of fresh) keymap.set(u.key, ids.get(u.key)!);
    }

    // Membership: a plain member, never admin; one that exists is left as it is.
    if (o.tenant)
      for (const u of rows) {
        const id = ids.get(u.key);
        if (!id || members.has(id)) continue;
        // The source bars this user, the account is somebody's who was here before: their rows are
        // that account's, a place in the tenant is not given.
        if (barredOnto.has(u.key)) {
          rep.notes.push(
            `${u.key}: barred in the source and mapped to an account that is not, not added to ${o.tenant}`,
          );
          continue;
        }
        // The address the engine holds now (an account mapped earlier may have changed it).
        const email = engineEmail.get(id) ?? (await directory()).byId.get(id);
        if (!email) {
          rep.refused.push(
            `${u.key}: engine user ${id} no longer exists, not added to ${o.tenant}`,
          );
          continue;
        }
        const r = await o.admin('POST', MEMBERS(tenantId), {
          user_email: email,
          if_absent: true, // someone may have made them a member, with a role, since the list was read
        });
        if (r.status === 200) {
          members.add(id);
          continue;
        }
        if (r.status !== 201) return stop(`cannot add ${u.key} to ${o.tenant}: ${why(r)}`);
        members.add(id);
        rep.members++;
      }
    return null;
  };

  // A user the source bars from signing in comes in banned, after every other user: an active
  // user with the same address keeps it, and the barred one maps to that account only with the
  // same password hash (in this run; an address the engine already has maps by address, and an
  // active user never onto a banned account). Without an account, rows referencing them in `adopt data` could not map.
  const barred: SrcUser[] = []; // ponytail: held in memory; a few per mille of the users in practice
  let after: string | null = null;
  for (;;) {
    const rows = await o.src.page(after, o.batch);
    if (!rows.length) break;
    after = rows[rows.length - 1].key;
    const now = rows.filter((u) => !u.blocked || keymap.has(u.key));
    barred.push(...rows.filter((u) => !now.includes(u)));
    const stopped = await settle(now);
    if (stopped) return stopped;
    if (rows.length < o.batch) break;
  }
  for (let i = 0; i < barred.length; i += o.batch) {
    const stopped = await settle(barred.slice(i, i + o.batch));
    if (stopped) return stopped;
  }
  if (rep.refused.length) rep.failed = true;
  return rep;
}

export async function adoptUsersCommand(opts: {
  source?: string;
  schema?: string;
  url?: string;
  tenant?: string;
  batch?: string | number;
}) {
  const fail = (m: string): never => {
    console.error(m);
    process.exit(1);
  };
  const source = opts.source || process.env.ZVELTIO_ADOPT_SOURCE || '';
  if (!source) fail('adopt users needs --source <postgres://…>, or ZVELTIO_ADOPT_SOURCE');
  if (!/^postgres(ql)?:\/\//i.test(source))
    fail(
      'adopt users reads PostgreSQL sources only (Supabase auth.users, Directus directus_users); SQLite has no standard users table.',
    );
  const batch = Number(opts.batch ?? 100);
  if (!Number.isInteger(batch) || batch < 1 || batch > 100) fail('--batch must be 1..100');

  const url = engineUrlOf(opts.url);
  const call = makeCall(url, process.env.ZVELTIO_API_KEY || '', opts.tenant);
  const target = { url };
  const admin: Call = async (method, path, body) => {
    const res = await engineFetch(target, path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };
  const probe = await call('GET', `/api/data/${KEY_MAP}?limit=1`);
  if (probe.status === 404)
    fail(`The ${KEY_MAP} collection does not exist: install developer/byod 2.1.0 or later.`);
  if (probe.status !== 200) fail(`Cannot read ${KEY_MAP}: ${why(probe)}`);
  const finish = await openRun(call, 'users', `postgres:${opts.schema || 'public'}`, fail);

  let rep: UsersReport;
  try {
    const intro = await readPostgres(source, opts.schema || 'public');
    const users = intro.users;
    if (!users)
      return fail('No Supabase auth.users or Directus directus_users table found in the source.');
    if (users.count === null) return fail(`${users.key} exists but this login cannot read it.`);
    const root = new Bun.SQL(source);
    try {
      rep = await root.begin('read only', (tx) =>
        runAdoptUsers({
          call,
          admin,
          src: pgUserSource(tx, users),
          key: users.key,
          batch,
          tenant: opts.tenant,
        }),
      );
    } finally {
      await root.close();
    }
  } catch (e) {
    // A PostgreSQL error can carry the host or the DSN: print its code only.
    const m =
      e instanceof Error && !(e as { code?: string }).code
        ? e.message
        : String((e as { code?: string })?.code ?? 'error');
    await finish(null, m);
    return fail(`adopt users failed: ${m}`);
  }
  await finish([rep]);
  console.log(
    `users: imported ${rep.imported}, mapped to existing accounts ${rep.mapped}, skipped (already mapped) ${rep.skipped}, refused ${rep.refused.length}${opts.tenant ? `, added to ${opts.tenant} ${rep.members}` : ''}`,
  );
  for (const n of rep.notes) console.log(`  ${n}`);
  for (const x of rep.refused.slice(0, 50)) console.log(`  refused ${x}`);
  if (rep.refused.length > 50) console.log(`  ... ${rep.refused.length - 50} more`);
  if (rep.failed) process.exit(1);
}
