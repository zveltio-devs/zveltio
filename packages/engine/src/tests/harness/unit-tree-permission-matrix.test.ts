/**
 * Who reaches a row of another unit, every combination in one table: the
 * member's `read_scope` and `write_scope`, the collection's `readReach` and
 * `writeReach`, the operation, and where the row lives. The regression net for
 * every change of the tenancy policies (ADR 0074, 0075 decision 9).
 *
 * Each cell is asked twice: in SQL as the caller, where the policies alone decide
 * and a write scope gives nothing (it is the request layer's), and through the
 * data API as that person. `MATRIX` is the expectation; no code derives it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { withTenantIsolation } from '../../lib/tenancy/index.js';
import {
  asTenant,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const SFX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

/**
 * Where the row lives, seen from the caller's unit, in the order of a cell's five
 * marks: own, child, sibling, parent, a unit of another tree.
 */
const UNITS = ['own', 'child', 'sibling', 'parent', 'foreign'] as const;
type Where = (typeof UNITS)[number];
const OPS = ['read', 'insert', 'update', 'delete'] as const;
type Op = (typeof OPS)[number];

/** `member/member` and the like: `readReach/writeReach`. Writing the tree needs reading it. */
const REACHES = ['member/member', 'tree/member', 'tree/tree'] as const;
type Reach = (typeof REACHES)[number];

/** One letter for each unit the operation reaches, a dot for each it does not. */
type Row = Record<Op, string>;
const MATRIX: Record<string, Record<Reach, { sql: Row; api: Row }>> = {
  // read_scope/write_scope
  'self/self': {
    'member/member': {
      sql: { read: 'o....', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'o....', insert: 'o....', update: 'o....', delete: 'o....' },
    },
    'tree/member': {
      sql: { read: 'ocsp.', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocsp.', insert: 'o....', update: 'o....', delete: 'o....' },
    },
    'tree/tree': {
      sql: { read: 'ocsp.', insert: 'o....', update: 'ocsp.', delete: 'o....' },
      api: { read: 'ocsp.', insert: 'o....', update: 'ocsp.', delete: 'o....' },
    },
  },
  'subtree/self': {
    'member/member': {
      sql: { read: 'oc...', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'oc...', insert: 'o....', update: 'o....', delete: 'o....' },
    },
    'tree/member': {
      sql: { read: 'ocsp.', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocsp.', insert: 'o....', update: 'o....', delete: 'o....' },
    },
    'tree/tree': {
      sql: { read: 'ocsp.', insert: 'o....', update: 'ocsp.', delete: 'o....' },
      api: { read: 'ocsp.', insert: 'o....', update: 'ocsp.', delete: 'o....' },
    },
  },
  'subtree/subtree': {
    'member/member': {
      sql: { read: 'oc...', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'oc...', insert: 'oc...', update: 'oc...', delete: 'oc...' },
    },
    'tree/member': {
      sql: { read: 'ocsp.', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocsp.', insert: 'oc...', update: 'oc...', delete: 'oc...' },
    },
    'tree/tree': {
      sql: { read: 'ocsp.', insert: 'o....', update: 'ocsp.', delete: 'o....' },
      api: { read: 'ocsp.', insert: 'oc...', update: 'ocsp.', delete: 'oc...' },
    },
  },
  // `org` is every unit of the instance, other trees too: only god grants it.
  'org/self': {
    'member/member': {
      sql: { read: 'ocspf', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocspf', insert: 'o....', update: 'o....', delete: 'o....' },
    },
    'tree/member': {
      sql: { read: 'ocspf', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocspf', insert: 'o....', update: 'o....', delete: 'o....' },
    },
    'tree/tree': {
      sql: { read: 'ocspf', insert: 'o....', update: 'ocspf', delete: 'o....' },
      api: { read: 'ocspf', insert: 'o....', update: 'ocspf', delete: 'o....' },
    },
  },
  'org/subtree': {
    'member/member': {
      sql: { read: 'ocspf', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocspf', insert: 'oc...', update: 'oc...', delete: 'oc...' },
    },
    'tree/member': {
      sql: { read: 'ocspf', insert: 'o....', update: 'o....', delete: 'o....' },
      api: { read: 'ocspf', insert: 'oc...', update: 'oc...', delete: 'oc...' },
    },
    'tree/tree': {
      sql: { read: 'ocspf', insert: 'o....', update: 'ocspf', delete: 'o....' },
      api: { read: 'ocspf', insert: 'oc...', update: 'ocspf', delete: 'oc...' },
    },
  },
};

const LETTER: Record<Where, string> = {
  own: 'o',
  child: 'c',
  sibling: 's',
  parent: 'p',
  foreign: 'f',
};
const unit = (k: string) => ({
  id: crypto.randomUUID(),
  slug: `t366-${k}-${SFX.replace('_', '-')}`,
});
const AT = Object.fromEntries(UNITS.map((w) => [w, unit(w)])) as Record<
  Where,
  { id: string; slug: string }
>;
const collectionOf = (r: Reach) => `t366_${r.replace('/', '_')}_${SFX}`;
type Member = { cookie: string; userId: string };

d('the permission matrix of the unit tree', () => {
  let app: Hono;
  let db: Database;
  const people: Record<string, Member> = {};

  /** A row of its own for each cell: an allowed write changes or deletes it. */
  const seed = async (reach: Reach, where: Where): Promise<string> => {
    const r = await asTenant(db, AT[where].id, (trx) =>
      sql<{ id: string }>`INSERT INTO ${sql.table(`zvd_${collectionOf(reach)}`)} (name, tenant_id)
                          VALUES ('seed', ${AT[where].id}::uuid) RETURNING id`.execute(trx),
    );
    return r.rows[0]!.id;
  };

  /** As `who`, in their unit, with every collection grant: the tenancy policies alone decide. */
  const inSql = async (who: Member, reach: Reach, op: Op, where: Where): Promise<boolean> => {
    const table = sql.table(`zvd_${collectionOf(reach)}`);
    const id = await seed(reach, where);
    const statement = {
      read: sql`SELECT id FROM ${table} WHERE id = ${id}`,
      insert: sql`INSERT INTO ${table} (name, tenant_id) VALUES ('new', ${AT[where].id}::uuid)`,
      update: sql`UPDATE ${table} SET name = 'changed' WHERE id = ${id}`,
      delete: sql`DELETE FROM ${table} WHERE id = ${id}`,
    }[op];
    try {
      const r = await withTenantIsolation(AT.own.id, (trx) => statement.execute(trx), {
        userId: who.userId,
        identity: {
          userId: who.userId,
          email: '',
          role: 'member',
          roles: ['member'],
          bypass: false,
          collectionAll: true,
          columnsAll: true,
        },
      });
      return op === 'read' ? r.rows.length === 1 : Number(r.numAffectedRows) === 1;
    } catch (err) {
      // `new row violates row-level security policy`, and no other failure.
      expect(String((err as { errno?: string }).errno ?? err)).toBe('42501');
      return false;
    }
  };

  const inApi = async (who: Member, reach: Reach, op: Op, where: Where): Promise<boolean> => {
    const id = op === 'insert' ? '' : `/${await seed(reach, where)}`;
    const method = { read: 'GET', insert: 'POST', update: 'PATCH', delete: 'DELETE' }[op];
    const body = { insert: { name: 'new', tenant_id: AT[where].id }, update: { name: 'changed' } }[
      op as string
    ];
    const res = await app.request(`/api/data/${collectionOf(reach)}${id}`, {
      method,
      headers: {
        cookie: who.cookie,
        'x-tenant-slug': AT.own.slug,
        'content-type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === (op === 'insert' ? 201 : 200)) return true;
    expect({ op, status: res.status, body: await res.text() }).toMatchObject({
      status: op === 'insert' ? 403 : 404,
    });
    return false;
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    const parentOf: Partial<Record<Where, Where>> = {
      own: 'parent',
      sibling: 'parent',
      child: 'own',
    };
    for (const where of ['parent', 'own', 'sibling', 'child', 'foreign'] as const) {
      const above = parentOf[where];
      await sql`INSERT INTO zv_tenants (id, slug, name, status, parent_id)
                VALUES (${AT[where].id}::uuid, ${AT[where].slug}, ${AT[where].slug}, 'active',
                        ${above ? AT[above].id : null}::uuid)`.execute(db);
    }
    for (const reach of REACHES) {
      const [readReach, writeReach] = reach.split('/');
      await DDLManager.createCollection(db, {
        name: collectionOf(reach),
        readReach,
        writeReach,
        fields: [{ name: 'name', type: 'text', required: false, unique: false, indexed: false }],
      } as never);
    }
    const grants = REACHES.map((reach) => ({
      collection: collectionOf(reach),
      actions: ['read', 'create', 'update', 'delete'],
    }));
    for (const scopes of Object.keys(MATRIX)) {
      const [read, write] = scopes.split('/');
      const m = await createMemberSession(app, db, { grants });
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, read_scope, write_scope)
                VALUES (${AT.own.id}::uuid, ${m.userId}, 'member', ${read}, ${write})`.execute(db);
      people[scopes] = m;
    }
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    for (const reach of REACHES) await dropTestCollection(db, collectionOf(reach)).catch(() => {});
    const ids = UNITS.map((w) => AT[w].id);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ANY(${ids}::uuid[])`.execute(db);
    for (const where of ['child', 'own', 'sibling', 'parent', 'foreign'] as const) {
      await sql`DELETE FROM zv_tenants WHERE id = ${AT[where].id}::uuid`.execute(db);
    }
  });

  for (const [scopes, byReach] of Object.entries(MATRIX)) {
    for (const reach of REACHES) {
      it(`read_scope/write_scope ${scopes} on readReach/writeReach ${reach}`, async () => {
        const answers = async (ask: typeof inSql): Promise<Row> => {
          const row = {} as Row;
          for (const op of OPS) {
            row[op] = '';
            for (const where of UNITS) {
              row[op] += (await ask(people[scopes]!, reach, op, where)) ? LETTER[where] : '.';
            }
          }
          return row;
        };
        expect({ sql: await answers(inSql), api: await answers(inApi) }).toEqual(byReach[reach]);
      });
    }
  }

  it('the combinations left out cannot be stored', async () => {
    const { userId } = people['self/self']!;
    const wide = sql`UPDATE zv_tenant_users SET write_scope = 'subtree' WHERE user_id = ${userId}`;
    expect(wide.execute(db)).rejects.toThrow(/zv_tenant_users_write_scope_check/);
    const collection = sql`UPDATE zvd_collections SET write_reach = 'tree'
                            WHERE name = ${collectionOf('member/member')}`;
    expect(collection.execute(db)).rejects.toThrow(/check constraint/);
  });
});
