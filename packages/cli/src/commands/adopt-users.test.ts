import { describe, expect, it } from 'bun:test';
import { importableHash, runAdoptUsers, type SrcUser } from './adopt-users.js';

const BCRYPT = `$2a$10$${'a'.repeat(53)}`;
const ARGON = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21l$aGFzaGhhc2hoYXNoaGFzaA';

const reply = (status: number, json: unknown) => ({
  status,
  json: json as never,
  text: JSON.stringify(json),
});

/** An engine with a user table, a key map, one tenant and memberships, behind the two call handles. */
function engine(
  existing: Record<string, string> = {},
  members: string[] = [],
  mapped: [string, string][] = [],
  onSecondImport?: (users: Map<string, string>) => void,
) {
  const users = new Map(Object.entries(existing)); // email -> id
  const banned = new Map<string, string | null>(); // id -> banned_until
  const km: { collection: string; source_key: string; record_id: string }[] = mapped.map(
    ([source_key, record_id]) => ({ collection: 'auth.users', source_key, record_id }),
  );
  const member = new Set(members);
  const imports: any[][] = [];
  const added: string[] = [];
  const joinedMeanwhile = new Set<string>();
  let n = 0;
  const admin = async (method: string, path: string, body?: any) => {
    if (path === '/api/tenants') return reply(200, { tenants: [{ id: 'tid', slug: 'acme' }] });
    if (path === '/api/tenants/tid/members' && method === 'GET')
      return reply(200, { members: [...member].map((user_id) => ({ user_id })) });
    if (path === '/api/tenants/tid/members') {
      expect(body.if_absent).toBe(true);
      const id = users.get(body.user_email)!;
      if (joinedMeanwhile.has(id)) return reply(200, { success: true, role: 'admin' });
      added.push(body.user_email);
      member.add(id);
      return reply(201, { success: true });
    }
    if (path.startsWith('/api/users?')) {
      const p = new URL(`http://x${path}`).searchParams;
      const all = [...users].map(([email, id]) => ({
        id,
        email,
        banned: banned.has(id),
        banned_until: banned.get(id) ?? null,
      }));
      const lim = Number(p.get('limit'));
      return reply(200, {
        users: all.slice((Number(p.get('page')) - 1) * lim, Number(p.get('page')) * lim),
      });
    }
    if (path === '/api/users/import') {
      imports.push(body.users);
      if (imports.length === 2) onSecondImport?.(users); // a concurrent import wins an address
      if (body.users.some((u: any) => [...users.keys()].some((e) => e.toLowerCase() === u.email))) {
        return reply(409, { detail: 'taken' });
      }
      return reply(201, {
        users: body.users.map((u: any) => {
          users.set(u.email, `E${++n}`);
          if (u.banned) banned.set(`E${n}`, u.banned_until ?? null);
          return { id: users.get(u.email), email: u.email };
        }),
      });
    }
    return reply(404, {});
  };
  const call = async (method: string, _path: string, body?: any) => {
    if (method === 'GET')
      return reply(200, {
        records: km,
      });
    km.push(...body.records);
    return reply(201, { records: [] });
  };
  return { admin, call, users, km, imports, added, banned, joinedMeanwhile };
}
const user = (key: string, email: string | null, hash: string | null = BCRYPT): SrcUser => ({
  key,
  email,
  hash,
  name: null,
  verified: false,
  blocked: false,
  until: null,
});
const srcOf = (all: SrcUser[]) => ({
  async page(after: string | null, limit: number) {
    return all.filter((u) => after === null || u.key > after).slice(0, limit);
  },
});
const go = (e: ReturnType<typeof engine>, all: SrcUser[], extra: object = {}) =>
  runAdoptUsers({
    call: e.call,
    admin: e.admin,
    src: srcOf(all),
    key: 'auth.users',
    batch: 2,
    ...extra,
  });

describe('adopt users', () => {
  it('accepts the hashes the engine verifies and no others', () => {
    expect(importableHash(BCRYPT)).toBe(true);
    expect(importableHash(ARGON)).toBe(true);
    expect(importableHash(`$2a$16$${'a'.repeat(53)}`)).toBe(false); // cost
    expect(
      importableHash('$argon2id$v=19$m=4194304,t=3,p=4$c29tZXNhbHRzb21l$aGFzaGhhc2hoYXNoaGFzaA'),
    ).toBe(false); // 4 GiB
    expect(importableHash('$6$salt$hash')).toBe(false);
    expect(importableHash('plaintext')).toBe(false);
  });

  it('imports with the hash kept, writes the key map; a re-run creates nobody twice', async () => {
    const e = engine();
    const all = [user('1', 'A@x.io', ARGON), user('2', 'b@x.io'), user('3', 'c@x.io', null)];
    const first = await go(e, all);
    expect(first).toMatchObject({ imported: 3, mapped: 0, failed: false });
    expect(e.imports.flat().map((u: any) => u.password_hash)).toEqual([ARGON, BCRYPT, undefined]);
    expect(e.imports.flat()[0].email).toBe('a@x.io');
    expect(e.km.map((r) => [r.collection, r.source_key])).toEqual([
      ['auth.users', '1'],
      ['auth.users', '2'],
      ['auth.users', '3'],
    ]);
    const again = await go(e, all);
    expect(again).toMatchObject({ imported: 0, skipped: 3 });
    expect(e.imports.length).toBe(2); // 3 users, batch 2: two requests, none on the re-run
    expect(e.km.length).toBe(3);
  });

  it('maps an address the engine already has instead of failing, and imports the rest', async () => {
    const e = engine({ 'b@x.io': 'OLD' });
    const rep = await go(e, [user('1', 'a@x.io'), user('2', 'B@x.io')], { batch: 10 });
    expect(rep).toMatchObject({ imported: 1, mapped: 1, failed: false });
    expect(e.km.find((r) => r.source_key === '2')!.record_id).toBe('OLD');
    expect(e.users.size).toBe(2);
  });

  it('imports a barred user banned, after the rest: an active user with the same address keeps it', async () => {
    const e = engine();
    const barred = (key: string, email: string, hash = BCRYPT) => ({
      ...user(key, email, hash),
      blocked: true,
    });
    const rep = await go(
      e,
      [
        barred('1', 'a@x.io', ARGON),
        barred('2', 'b@x.io'),
        user('3', 'a@x.io'),
        barred('4', 'a@x.io'),
      ],
      {
        batch: 10,
      },
    );
    // The active user first, then the barred one alone; '4' shares '3''s hash, so its account.
    expect(e.imports).toEqual([
      [{ email: 'a@x.io', email_verified: false, password_hash: BCRYPT }],
      [{ email: 'b@x.io', email_verified: false, password_hash: BCRYPT, banned: true }],
    ]);
    expect(rep).toMatchObject({ imported: 2, mapped: 1, failed: true });
    expect(rep.refused).toEqual([
      '1: same address as 3 with a different password hash, not mapped to that account',
    ]);
    expect(e.km.map((r) => r.source_key).sort()).toEqual(['2', '3', '4']);
  });

  it('never maps an active user onto an account a previous run imported banned', async () => {
    const e = engine();
    const barred = { ...user('1', 'a@x.io'), blocked: true };
    expect(await go(e, [barred], { batch: 10 })).toMatchObject({ imported: 1, failed: false });
    const rep = await go(e, [barred, user('2', 'a@x.io'), user('3', 'b@x.io')], { batch: 10 });
    expect(rep.refused).toEqual([
      '2: a@x.io belongs to an engine account that is banned, not mapped to it',
    ]);
    expect(rep).toMatchObject({ imported: 1, skipped: 1, failed: true });
    expect(e.km.map((r) => r.source_key).sort()).toEqual(['1', '3']);
  });

  it('sends the end of a ban that ends; an account whose ban has lapsed takes an active user', async () => {
    const e = engine();
    const end = '2999-01-01T00:00:00.000Z';
    const barred = { ...user('1', 'a@x.io'), blocked: true, until: end };
    expect(await go(e, [barred], { batch: 10 })).toMatchObject({ imported: 1, failed: false });
    expect(e.imports).toEqual([
      [
        {
          email: 'a@x.io',
          email_verified: false,
          password_hash: BCRYPT,
          banned: true,
          banned_until: end,
        },
      ],
    ]);
    // Still running: an active source user with that address is not mapped onto it.
    const running = await go(e, [barred, user('2', 'a@x.io')], { batch: 10 });
    expect(running.refused).toEqual([
      '2: a@x.io belongs to an engine account that is banned, not mapped to it',
    ]);
    // Lapsed: the account signs in again, so the active user maps to it.
    e.banned.set('E1', '2001-01-01T00:00:00.000Z');
    const lapsed = await go(e, [barred, user('2', 'a@x.io')], { batch: 10 });
    expect(lapsed).toMatchObject({ mapped: 1, failed: false });
    expect(e.km.find((r) => r.source_key === '2')!.record_id).toBe('E1');
  });

  it('refuses a user whose hash the engine cannot verify, by source id, and imports the rest', async () => {
    const e = engine();
    const rep = await go(e, [user('1', 'a@x.io', '$6$salt$hash'), user('2', 'b@x.io')], {
      batch: 10,
    });
    expect(rep.imported).toBe(1);
    expect(rep.refused[0]).toContain('1: password hash');
    expect(rep.failed).toBe(true);
    expect(e.users.has('a@x.io')).toBe(false);
  });

  it('adds every user to the tenant as a plain member, and leaves an existing member alone', async () => {
    const e = engine({ 'b@x.io': 'OLD' }, ['OLD']);
    const all = [user('1', 'a@x.io'), user('2', 'b@x.io')];
    const rep = await go(e, all, { batch: 10, tenant: 'acme' });
    expect(e.added).toEqual(['a@x.io']);
    expect(rep.members).toBe(1);
    const again = await go(e, all, { batch: 10, tenant: 'acme' });
    expect(again.members).toBe(0);
    expect(e.added.length).toBe(1);
  });

  it('counts nobody who became a member while it ran, and changes no role', async () => {
    const e = engine({ 'a@x.io': 'OLD' });
    e.joinedMeanwhile.add('OLD');
    const rep = await go(e, [user('1', 'a@x.io')], { batch: 10, tenant: 'acme' });
    expect(rep).toMatchObject({ members: 0, mapped: 1, failed: false });
  });

  it('a barred user mapped to an account of the engine gets no place in the tenant', async () => {
    const e = engine({ 'a@x.io': 'OLD' });
    const rep = await go(e, [{ ...user('1', 'a@x.io'), blocked: true }, user('2', 'b@x.io')], {
      batch: 10,
      tenant: 'acme',
    });
    expect(e.added).toEqual(['b@x.io']);
    expect(e.km.find((r) => r.source_key === '1')!.record_id).toBe('OLD');
    expect(rep.notes).toEqual([
      '1: barred in the source and mapped to an account that is not, not added to acme',
    ]);
    expect(rep.failed).toBe(false);
  });

  it('a single sign-on user and a password user of one confirmed address are one account', async () => {
    const sso = { ...user('1', 'a@x.io', null), verified: true };
    const withPassword = { ...user('2', 'A@x.io', ARGON), verified: true };
    for (const all of [
      [sso, withPassword],
      [
        { ...withPassword, key: '1' },
        { ...sso, key: '2' },
      ],
    ]) {
      const e = engine();
      expect(await go(e, all, { batch: 10 })).toMatchObject({
        imported: 1,
        mapped: 1,
        failed: false,
      });
      expect(e.imports[0]![0].password_hash).toBe(ARGON);
      expect(e.km[0].record_id).toBe(e.km[1].record_id);
      // Another password is still somebody else.
      const third = { ...user('3', 'a@x.io', BCRYPT), verified: true };
      expect((await go(engine(), [...all, third], { batch: 10 })).refused).toHaveLength(1);
    }
    // Across pages the account is there already, without a password.
    const late = await go(engine(), [sso, withPassword], { batch: 1 });
    expect(late.notes[0]).toContain('without a password');
    // An address one of them never confirmed may be somebody else's.
    const unproven = await go(engine(), [sso, { ...withPassword, verified: false }], { batch: 10 });
    expect(unproven.refused).toHaveLength(1);
  });

  it('refuses an unknown tenant before importing anything', async () => {
    const e = engine();
    const rep = await go(e, [user('1', 'a@x.io')], { tenant: 'nope' });
    expect(rep.failed).toBe(true);
    expect(e.imports).toEqual([]);
  });

  it('refuses a second source user with the same address and another hash; the same hash is one account', async () => {
    const e = engine();
    const rep = await go(
      e,
      [user('1', 'a@x.io', ARGON), user('2', 'A@x.io', BCRYPT), user('3', 'a@x.io', ARGON)],
      { batch: 2 },
    );
    expect(rep.imported).toBe(1);
    expect(rep.refused).toHaveLength(1);
    expect(rep.refused[0]).toContain('2: same address as 1');
    expect(e.km.map((r) => r.source_key)).toEqual(['1', '3']); // 3 shares 1's account, across pages
    expect(e.km[0].record_id).toBe(e.km[1].record_id);
  });

  it('matches an existing account whatever the case of its stored address', async () => {
    const e = engine({ 'Bob@X.io': 'OLD' });
    const rep = await go(e, [user('1', 'bob@x.io')], { batch: 10 });
    expect(rep).toMatchObject({ imported: 0, mapped: 1, failed: false });
    expect(e.km[0].record_id).toBe('OLD');
  });

  it('a concurrent import that wins the last address does not stop the run', async () => {
    const e = engine({ 'a@x.io': 'A' }, [], [], (u) => u.set('b@x.io', 'B'));
    const rep = await go(e, [user('1', 'a@x.io'), user('2', 'b@x.io')], {
      batch: 10,
      tenant: 'acme',
    });
    expect(rep).toMatchObject({ mapped: 2, failed: false });
    expect(e.km.map((r) => r.record_id)).toEqual(['A', 'B']);
    expect(e.added).toEqual(['a@x.io', 'b@x.io']); // membership was not skipped
  });

  it('adds a member by the address the engine holds now, not the source one', async () => {
    const e = engine({ 'new@x.io': 'OLD' }, [], [['1', 'OLD']]);
    const rep = await go(e, [user('1', 'old@x.io')], { batch: 10, tenant: 'acme' });
    expect(e.added).toEqual(['new@x.io']);
    expect(rep.members).toBe(1);
  });

  it('refuses only the user whose address the engine would reject', async () => {
    const e = engine();
    const rep = await go(e, [user('1', 'not an address'), user('2', 'b@x.io')], { batch: 10 });
    expect(rep.imported).toBe(1);
    expect(rep.refused[0]).toContain('1: not an address is not an address the engine accepts');
    expect(rep.failed).toBe(true);
  });
});
