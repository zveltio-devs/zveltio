/**
 * Every unique key on a collection table includes `tenant_id` — checked at each
 * boot, not once by a migration.
 *
 * Builds before this one wrote a `unique` field as a column-level `UNIQUE`, and
 * every collection table holds every tenant's rows: tenant B could not store a
 * value tenant A held, and the refusal confirmed the value existed in a row B
 * cannot see. The builders now write `UNIQUE (tenant_id, <field>)`
 * (`getUniqueKeyDDL`); this widens the keys already out there, and any that a
 * restored dump or a hand-run `ALTER` brings back later.
 *
 * Selected: a single-column unique constraint or unique index (not partial, not
 * an expression, not the primary key, not on `tenant_id`) on the table of a
 * registered collection whose `tenant_id` is NOT NULL and that does not read
 * the tree (ADR 0074 §6: its keys are instance-wide). Not touched:
 * extension-owned `zvd_*` tables (their keys are the extension's, often the
 * target of an `ON CONFLICT` a wider key would turn into 42P10), and a key some
 * foreign key references — that one cannot be dropped (2BP01), so it is
 * reported and left.
 *
 * Per key, without blocking writes for the length of a build: the new index is
 * built `CONCURRENTLY` outside any transaction, then one short transaction with
 * a lock timeout attaches it as the constraint and drops the old key. No row can
 * violate it: `(tenant_id, x)` is unique wherever `(x)` was.
 */
import { sql } from 'kysely';
import { sqlState } from '../../db/bun-sql-quirks.js';
import { tryAdvisoryLock } from '../../db/advisory-lock.js';
import type { Database } from '../../db/index.js';
import { pgIdentifier } from '../pg-identifier.js';

export interface UniqueKeyReconcileResult {
  /** `<table>.<column>` whose key is now `(tenant_id, column)`. */
  fixed: string[];
  /** Keys left global, and why. Each is also printed as one warning. */
  skipped: { key: string; reason: string }[];
}

interface Candidate {
  tbl: string;
  col: string;
  old_index: string;
  old_constraint: string | null;
  referenced: boolean;
  widened: boolean;
}

/**
 * Returns null when another instance holds the lock — it is doing this work.
 * The builds run on the pool beside the lock's holder (`tryAdvisoryLock`):
 * `CREATE INDEX CONCURRENTLY` refuses a transaction.
 */
export async function reconcileUniqueKeys(db: Database): Promise<UniqueKeyReconcileResult | null> {
  return tryAdvisoryLock(db, 'zveltio:unique-key-reconcile', () => reconcileLocked(db));
}

async function reconcileLocked(db: Database): Promise<UniqueKeyReconcileResult> {
  const result: UniqueKeyReconcileResult = { fixed: [], skipped: [] };
  const { rows } = await sql<Candidate>`
    SELECT c.relname AS tbl, a.attname AS col, ix.relname AS old_index,
           k.conname AS old_constraint,
           EXISTS (SELECT 1 FROM pg_constraint f
                    WHERE f.contype = 'f' AND f.conindid = i.indexrelid) AS referenced,
           EXISTS (SELECT 1 FROM pg_constraint w
                    WHERE w.conrelid = c.oid AND w.contype IN ('u', 'p')
                      AND w.conkey = ARRAY[t.attnum, a.attnum]) AS widened
      FROM zvd_collections zc
      JOIN pg_class c ON c.oid = to_regclass(quote_ident('zvd_' || zc.name))
      JOIN pg_attribute t ON t.attrelid = c.oid AND t.attname = 'tenant_id'
                         AND t.attnotnull AND NOT t.attisdropped
      JOIN pg_index i ON i.indrelid = c.oid AND i.indisunique AND NOT i.indisprimary
                     AND i.indisvalid AND i.indnatts = 1
                     AND i.indexprs IS NULL AND i.indpred IS NULL
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
      JOIN pg_class ix ON ix.oid = i.indexrelid
      LEFT JOIN pg_constraint k ON k.conindid = i.indexrelid AND k.conrelid = c.oid
                               AND k.contype = 'u'
     WHERE a.attname <> 'tenant_id' AND zc.read_reach <> 'tree'
     ORDER BY 1, 2
  `.execute(db);

  for (const r of rows) {
    const key = `${r.tbl}.${r.col}`;
    const skip = (reason: string) => {
      result.skipped.push({ key, reason });
      console.warn(`⚠️  [unique-keys] ${key} keeps its tenant-wide unique key: ${reason}`);
    };
    if (r.referenced) {
      skip('a foreign key references it');
      continue;
    }
    // Postgres' own name for `UNIQUE (tenant_id, <col>)` — what the builders give
    // a new table — kept unique past 63 bytes.
    const name = pgIdentifier(`${r.tbl}_tenant_id_${r.col}_key`);
    try {
      // The per-tenant key may already sit beside the old one; then only drop.
      if (!r.widened) await buildTenantUniqueIndex(db, r.tbl, r.col, name);
      await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL lock_timeout = '2s'`.execute(trx);
        if (!r.widened) {
          await sql`
            ALTER TABLE ${sql.id(r.tbl)} ADD CONSTRAINT ${sql.id(name)} UNIQUE USING INDEX ${sql.id(name)}
          `.execute(trx);
        }
        await (r.old_constraint
          ? sql`ALTER TABLE ${sql.id(r.tbl)} DROP CONSTRAINT ${sql.id(r.old_constraint)}`
          : sql`DROP INDEX ${sql.id(r.old_index)}`
        ).execute(trx);
      });
      result.fixed.push(key);
    } catch (err) {
      skip(`${sqlState(err)} ${(err as Error).message}`.trim());
    }
  }
  return result;
}

/**
 * The valid unique index on exactly `(tenant_id, …cols)` — `(…cols)` when not
 * `scoped`, a tree collection's (ADR 0074 §6) — and the constraint attached to
 * it if any. Found by definition, never by name: a renamed column keeps the key
 * named after its old name, and that name may be free again.
 */
export async function findTenantUniqueIndex(
  db: Database,
  tbl: string,
  cols: string | readonly string[],
  scoped = true,
): Promise<{ index: string; constraint: string | null } | undefined> {
  const list = typeof cols === 'string' ? [cols] : cols;
  const key = (scoped ? ['tenant_id', ...list] : list).join(',');
  const { rows } = await sql<{ index: string; constraint: string | null }>`
    SELECT ix.relname AS index, k.conname AS constraint
      FROM pg_index i
      JOIN pg_class ix ON ix.oid = i.indexrelid
      LEFT JOIN pg_constraint k ON k.conindid = i.indexrelid AND k.conrelid = i.indrelid
                               AND k.contype IN ('u', 'p')
     WHERE i.indrelid = to_regclass(quote_ident(${tbl})) AND i.indisunique AND i.indisvalid
       AND i.indexprs IS NULL AND i.indpred IS NULL
       AND array_to_string(ARRAY(
             SELECT a.attname FROM unnest(i.indkey::int2[]) WITH ORDINALITY u(n, o)
               JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.n
              ORDER BY u.o), ',') = ${key}
     ORDER BY k.conname IS NULL
     LIMIT 1
  `.execute(db);
  return rows[0];
}

/** Builds `name` as a unique index on `(tenant_id, …cols)` (`(…cols)` unscoped), CONCURRENTLY. */
export async function buildTenantUniqueIndex(
  db: Database,
  tbl: string,
  cols: string | readonly string[],
  name: string,
  scoped = true,
): Promise<void> {
  const list = typeof cols === 'string' ? [cols] : cols;
  const key = scoped ? ['tenant_id', ...list] : [...list];
  // A CONCURRENTLY build that died (cancelled, killed, lock timeout) leaves
  // an INVALID index that `IF NOT EXISTS` would happily keep.
  const prior = await sql<{ valid: boolean }>`
    SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass(quote_ident(${name}))
  `.execute(db);
  if (prior.rows[0] && !prior.rows[0].valid) {
    await sql`DROP INDEX CONCURRENTLY IF EXISTS ${sql.id(name)}`.execute(db);
  } else if (
    prior.rows[0] &&
    (await findTenantUniqueIndex(db, tbl, list, scoped))?.index !== name
  ) {
    // `IF NOT EXISTS` checks the name only: the key of a column renamed from
    // `col` would be kept, and then attached, as this column's key.
    throw new Error(`"${name}" already names an index that is not (${key.join(', ')})`);
  }
  await sql`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${sql.id(name)}
      ON ${sql.id(tbl)} (${scoped ? sql`tenant_id, ` : sql``}${sql.join(list.map((c) => sql.id(c)))})
  `.execute(db);
}
