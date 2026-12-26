/**
 * How the database reads and writes a `money` value.
 *
 * Postgres reads `money` in the format of `lc_monetary`, which `initdb` takes
 * from the server's own locale. The API takes `1250.5`, and under `ro_RO` the
 * dot separates thousands: it was stored as 12505.00, ten times the amount,
 * with no error. Every reader here (`moneyNumber` in the validation engine,
 * Studio) reads the `C` format too. So the engine keeps its database on `C`.
 */
import { sql } from 'kysely';
import { recycleActivePool } from './bun-sql-dialect.js';
import type { Database } from './index.js';

/** The one `lc_monetary` the engine uses; a backup's archive names it for its restore. */
export const MONEY_LOCALE = 'C';

async function readsMoney(db: Database): Promise<boolean> {
  const r = await sql<{ v: string }>`SELECT '1250.5'::money::text AS v`.execute(db);
  return r.rows[0]?.v === '$1,250.50';
}

/**
 * At boot. Tried rather than read from `lc_monetary`: `en_US` is as good as `C`,
 * and a value stored on the login role wins over the database's. A database that
 * still misreads an amount is refused when a `money` column is in it, since every
 * write to one would store another amount; without one it is said.
 */
export async function ensureMoneyFormat(
  db: Database,
  recycle: () => Promise<void> = recycleActivePool,
): Promise<void> {
  if (await readsMoney(db)) return;
  let why = 'the login role has its own lc_monetary (ALTER ROLE <role> RESET lc_monetary)';
  try {
    await sql
      .raw(
        `DO $$ BEGIN
           EXECUTE pg_catalog.format('ALTER DATABASE %I SET lc_monetary TO %L', current_database(), '${MONEY_LOCALE}');
         END $$`,
      )
      .execute(db);
    // A connection takes the database's settings when it opens.
    await recycle();
  } catch (err) {
    why = err instanceof Error ? err.message : String(err);
  }
  if (await readsMoney(db)) {
    console.log("✅ The database reads amounts as '1250.50' now (lc_monetary set to C)");
    return;
  }
  const problem =
    `The database reads the amount 1250.5 as another one, and lc_monetary could not be set (${why}). ` +
    "Run ALTER DATABASE <db> SET lc_monetary = 'C' as its owner.";
  const used = await sql<{ n: number }>`
    SELECT count(*)::int AS n
      FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
     WHERE a.atttypid = 'money'::regtype AND a.attnum > 0 AND NOT a.attisdropped
       AND c.relkind IN ('r', 'p') AND c.relname LIKE 'zvd\\_%'`.execute(db);
  if ((used.rows[0]?.n ?? 0) > 0) throw new Error(problem);
  console.warn(`⚠️  ${problem} A money field would store wrong amounts until then.`);
}
