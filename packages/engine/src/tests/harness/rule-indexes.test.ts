/**
 * An "own records" row rule gets the index its reads need
 * (`lib/data/rule-indexes.ts`), whichever way the rule or its column arrives,
 * and a list as the restricted role seeks by it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager, queueRuleIndexes } from '../../lib/data/index.js';
import { missingRuleIndexes } from '../../lib/data/rule-indexes.js';
import { createRlsPolicy, withTenantIsolation } from '../../lib/tenancy/index.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const COLL = `ruleidx_${Date.now()}`;
const TABLE = `zvd_${COLL}`;

d('row rule indexes (in-process)', () => {
  let db: Database;

  const rule = (
    filter_field: string,
    filter_value_source: string,
    extra: { role?: string; filter_op?: string } = {},
  ) =>
    createRlsPolicy({
      collection: COLL,
      role: '*',
      filter_op: 'eq',
      is_enabled: true,
      filter_field,
      filter_value_source,
      ...extra,
    });

  /** The first two keys of every valid index of the table. */
  const keys = async () =>
    (
      await sql<{ k: string }>`
        SELECT pg_get_indexdef(indexrelid, 1, false) || ',' ||
               coalesce(pg_get_indexdef(indexrelid, 2, false), '') AS k
          FROM pg_index WHERE indrelid = to_regclass(${TABLE}) AND indisvalid`.execute(db)
    ).rows.map((r) => r.k);

  /** The build runs in the DDL queue's worker. */
  async function built(key: string): Promise<boolean> {
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(100)) {
      if ((await keys()).includes(key)) return true;
    }
    return false;
  }

  beforeAll(async () => {
    ({ db } = await getTestApp());
    const field = (name: string, type: string, indexed = false) => ({
      name,
      type,
      required: false,
      unique: false,
      indexed,
    });
    await DDLManager.createCollection(db, {
      name: COLL,
      fields: [
        field('owner_email', 'text'),
        field('region', 'text'),
        field('assignee', 'text', true),
      ],
    } as never);
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zvd_rls_policies WHERE collection = ${COLL}`.execute(db);
    await DDLManager.dropCollection(db, COLL, { force: true });
  });

  it('asks for none where no rule names the caller', async () => {
    await rule('region', 'user_role');
    await rule('region', 'static:north', { role: 'member' });
    await rule('created_by', 'user_id', { role: 'member', filter_op: 'neq' });
    expect(await missingRuleIndexes(db, COLL)).toEqual([]);
  });

  it('does not double the index of an indexed field', async () => {
    await rule('assignee', 'user_id');
    expect(await missingRuleIndexes(db, COLL)).toEqual([]);
  });

  it('builds one for the caller id and one, folded, for the email', async () => {
    await rule('created_by', 'user_id');
    await rule('owner_email', 'user_email');
    expect((await missingRuleIndexes(db, COLL)).length).toBe(2);

    await queueRuleIndexes(db, COLL);
    expect(await built('created_by,tenant_id')).toBe(true);
    expect(await built('lower(owner_email),tenant_id')).toBe(true);
    expect(await missingRuleIndexes(db, COLL)).toEqual([]);
  }, 40_000);

  it("waits for nobody else's transaction, so a schema change beside it does not deadlock", async () => {
    await sql`DROP INDEX ${sql.id(`idx_${TABLE}_rule_created_by`)}`.execute(db);
    await db.transaction().execute(async (other) => {
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`.execute(other);
      await sql`SELECT count(*) FROM zvd_collections`.execute(other);
      await queueRuleIndexes(db, COLL);
      expect(await built('created_by,tenant_id')).toBe(true);
    });
  }, 40_000);

  it('a renamed column keeps its index', async () => {
    await sql`ALTER TABLE ${sql.id(TABLE)} RENAME COLUMN owner_email TO mail`.execute(db);
    await sql`UPDATE zvd_rls_policies SET filter_field = 'mail'
               WHERE collection = ${COLL} AND filter_field = 'owner_email'`.execute(db);
    expect(await missingRuleIndexes(db, COLL)).toEqual([]);
    await sql`ALTER TABLE ${sql.id(TABLE)} RENAME COLUMN mail TO owner_email`.execute(db);
    await sql`UPDATE zvd_rls_policies SET filter_field = 'owner_email'
               WHERE collection = ${COLL} AND filter_field = 'mail'`.execute(db);
  });

  it("a person's page seeks by it", async () => {
    const tenant = (
      await sql<{ id: string }>`SELECT id FROM zv_tenants ORDER BY created_at LIMIT 1`.execute(db)
    ).rows[0]!.id;
    // As the engine, past the owner's foreign key: 200 people, 100 records each.
    await db.transaction().execute(async (trx) => {
      await sql`ALTER TABLE ${sql.id(TABLE)} DROP CONSTRAINT IF EXISTS ${sql.id(`${TABLE}_created_by_fkey`)}`.execute(
        trx,
      );
      await sql`SELECT set_config('zveltio.current_tenant', ${tenant}, true),
                       set_config('zveltio.visible_tenants', ${tenant}, true)`.execute(trx);
      await sql`INSERT INTO ${sql.id(TABLE)} (tenant_id, created_by, created_at)
        SELECT ${tenant}::uuid, 'person-' || (g % 200), now() + g * interval '1 ms'
          FROM generate_series(1, 20000) g`.execute(trx);
    });
    await sql`ANALYZE ${sql.id(TABLE)}`.execute(db);
    const plan = await withTenantIsolation(
      tenant,
      async (trx) =>
        JSON.stringify(
          (
            await sql`EXPLAIN (FORMAT JSON) SELECT * FROM ${sql.id(TABLE)}
              WHERE tenant_id = ${sql.lit(tenant)} AND created_by = 'person-7'
              ORDER BY created_at DESC, id DESC LIMIT 20`.execute(trx)
          ).rows,
        ),
      {
        userId: 'person-7',
        identity: {
          userId: 'person-7',
          email: '',
          role: 'member',
          roles: ['member'],
          bypass: false,
        },
      },
    );
    expect(plan).toContain(`idx_${TABLE}_rule_created_by`);
  });
});
