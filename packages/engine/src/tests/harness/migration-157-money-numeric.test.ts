/**
 * Migration 157: a `money` field's column was Postgres `money`. The columns that
 * exist become `numeric` with their amounts, their default, their unique key and
 * NOT NULL, and the copies printed as "$1,250.50" become plain amounts.
 *
 * Run in a transaction that is rolled back, over a collection put in its old
 * shape.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { parseMigrationFile, splitSqlStatements } from '../../db/migrations/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import { sealColumns } from '../../lib/data/sealed-columns.js';
import { dropTestCollection, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const ROLLBACK = new Error('rollback');
const C = `m157_${String(Date.now()).slice(-7)}`;
const T = sql.id(`zvd_${C}`);
const V = sql.id(`zvv_${C}`);

const migrate = async (trx: Database) => {
  const { up } = parseMigrationFile(
    await Bun.file(
      new URL('../../db/migrations/sql/157_money_to_numeric.sql', import.meta.url),
    ).text(),
  );
  for (const stmt of splitSqlStatements(up)) await sql.raw(stmt).execute(trx);
};

d('migration 157: money columns become numeric', () => {
  let db: Database;

  beforeAll(async () => {
    ({ db } = await getTestApp());
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'price', type: 'money', required: true, unique: true },
        { name: 'fee', type: 'money', defaultValue: 5.5 },
        { name: 'note', type: 'text' },
      ],
    });
  });

  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  /** The collection as a build before 157 left it, then `fn`, then a rollback. */
  const inOldShape = async (fn: (trx: Database) => Promise<void>) => {
    const run = db.transaction().execute(async (trx) => {
      await sql`DROP VIEW IF EXISTS ${V}`.execute(trx);
      await sql`SET LOCAL lc_monetary = 'C'`.execute(trx);
      await sql`ALTER TABLE ${T} ALTER COLUMN price TYPE money USING price::money,
                                 ALTER COLUMN fee DROP DEFAULT`.execute(trx);
      await sql`ALTER TABLE ${T} ALTER COLUMN fee TYPE money USING fee::money`.execute(trx);
      await sql`ALTER TABLE ${T} ALTER COLUMN fee SET DEFAULT '$1,005.50'`.execute(trx);
      await sql`UPDATE zvd_collections
                   SET fields = jsonb_set(fields, '{1,defaultValue}', '"$1,005.50"')
                 WHERE name = ${C}`.execute(trx);
      await sealColumns(trx, C);
      await fn(trx);
      throw ROLLBACK;
    });
    await expect(run).rejects.toBe(ROLLBACK);
  };

  it('keeps the amounts, the default, the key and the copies, twice', async () => {
    let seen: Record<string, unknown> = {};
    await inOldShape(async (trx) => {
      await sql`SELECT set_config('zveltio.current_tenant', ${DEFAULT_TENANT_ID}, true),
                       set_config('zveltio.visible_tenants', ${DEFAULT_TENANT_ID}, true)`.execute(
        trx,
      );
      await sql`INSERT INTO ${T} (price, fee) VALUES ('1250.50', '-3.25'), ('-12.50', NULL)`.execute(
        trx,
      );
      await sql`INSERT INTO zv_revisions (collection, record_id, action, data, delta)
                  VALUES (${C}, 'a', 'update',
                          '{"price": "$1,234,250.50", "fee": "-$12.50", "note": "$7.00"}', '{"price": 9.5}'),
                         (${C}, 'b', 'update', '{"price": "1.250,50 RON", "fee": null}', '{"price": "$3.00"}')`.execute(
        trx,
      );
      // As the runner calls it: no tenant is published.
      const as = (id: string) =>
        sql`SELECT set_config('zveltio.current_tenant', ${id}, true),
                   set_config('zveltio.visible_tenants', ${id}, true)`.execute(trx);
      await as('');
      await migrate(trx);
      await migrate(trx);
      await as(DEFAULT_TENANT_ID);
      const columns = await sql<{ name: string; type: string; required: boolean; def: string }>`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
               pg_get_expr(ad.adbin, ad.adrelid) AS def
          FROM pg_attribute a LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
         WHERE a.attrelid = ${`zvd_${C}`}::regclass AND a.attname IN ('price', 'fee')
         ORDER BY a.attnum`.execute(trx);
      const stored = await sql<{ value: string }>`
        SELECT fields->1->>'defaultValue' AS value FROM zvd_collections WHERE name = ${C}`.execute(
        trx,
      );
      await sql`INSERT INTO ${T} (price) VALUES (7)`.execute(trx);
      const rows = await sql<{ price: string; fee: string | null }>`
          SELECT price::text, fee::text FROM ${T} ORDER BY ${T}.price`.execute(trx);
      const revisions = await sql<{ data: unknown; delta: unknown }>`
          SELECT data, delta FROM zv_revisions WHERE collection = ${C} ORDER BY record_id`.execute(
        trx,
      );
      seen = {
        columns: columns.rows,
        stored: stored.rows[0]?.value,
        rows: rows.rows,
        revisions: revisions.rows,
      };
      await sealColumns(trx, C);
      await sql`SAVEPOINT twin`.execute(trx);
      await expect(sql`INSERT INTO ${T} (price) VALUES (1250.5)`.execute(trx)).rejects.toThrow(
        /duplicate key/,
      );
      await sql`ROLLBACK TO SAVEPOINT twin`.execute(trx);
    });
    expect(seen).toEqual({
      columns: [
        { name: 'price', type: 'numeric', required: true, def: null },
        { name: 'fee', type: 'numeric', required: false, def: '1005.50' },
      ],
      stored: '1005.50',
      rows: [
        { price: '-12.50', fee: null },
        { price: '7', fee: '1005.50' },
        { price: '1250.50', fee: '-3.25' },
      ],
      revisions: [
        { data: { price: '1234250.50', fee: '-12.50', note: '$7.00' }, delta: { price: 9.5 } },
        { data: { price: '1.250,50 RON', fee: null }, delta: { price: '3.00' } },
      ],
    });
  }, 60_000);

  it('names what stops it: a view made by hand', async () => {
    await inOldShape(async (trx) => {
      await sql`CREATE VIEW ${sql.id(`m157_view_${C}`)} AS SELECT price FROM ${T}`.execute(trx);
      await sql`SAVEPOINT before`.execute(trx);
      await expect(migrate(trx)).rejects.toThrow(/could not be converted to numeric.*Drop what/);
      await sql`ROLLBACK TO SAVEPOINT before`.execute(trx);
    });
  }, 60_000);
});
