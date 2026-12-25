/**
 * Whether a table can be made of a collection's fields, asked before the create
 * job is queued: the job answers 202 first, so a default that is not a date or a
 * unique point failed after it, and left a collection with no table in the list.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { type FieldError, fieldError } from '../problem.js';
import {
  ALL_RELATION_TYPES,
  type CollectionDefinition,
  DDLManager,
  ensurePgExtensions,
} from './ddl-manager.js';
import { type FieldConfig, fieldTypeRegistry } from './field-type-registry.js';

const UNDO = Symbol('undo');

/** The first field PostgreSQL would refuse, or whose target is not there; null when none is. */
export async function definitionRefusal(
  db: Database,
  def: CollectionDefinition,
): Promise<FieldError | null> {
  const fields = def.fields as FieldConfig[];
  for (const [i, field] of fields.entries()) {
    const target = field.options?.related_collection;
    if (!ALL_RELATION_TYPES.has(field.type) || !target || target === def.name) continue;
    if (!(await DDLManager.tableExists(db, String(target)))) {
      return fieldError(
        ['fields', i, 'options', 'related_collection'],
        `Target collection '${target}' not found`,
      );
    }
  }

  // Each column on a table that is never committed: PostgreSQL knows which
  // defaults, keys and indexes a type takes, and a list of them here would not.
  let at = 0;
  const table = `zvt_${crypto.randomUUID().replaceAll('-', '')}`;
  try {
    await ensurePgExtensions(db, fields);
    await db.transaction().execute(async (trx) => {
      const run = (ddl: string) => sql.raw(ddl).execute(trx);
      await run(`CREATE TABLE ${table} (tenant_id uuid)`);
      // A formula reads the other columns, so those are there first.
      const order = [...fields.entries()].sort(
        (a, b) => Number(a[1].type === 'computed') - Number(b[1].type === 'computed'),
      );
      for (const [i, field] of order) {
        at = i;
        if (ALL_RELATION_TYPES.has(field.type)) continue;
        const column = fieldTypeRegistry.getColumnDDL(field, fields);
        if (!column) continue;
        await run(`ALTER TABLE ${table} ADD COLUMN ${column}`);
        const key = fieldTypeRegistry.getUniqueKeyDDL(field);
        if (key) await run(`ALTER TABLE ${table} ADD ${key}`);
        const index = fieldTypeRegistry.getIndexDDL(table, field);
        if (index) await run(index);
      }
      throw UNDO;
    });
  } catch (err) {
    if (err === UNDO) return null;
    return fieldError(['fields', at], err instanceof Error ? err.message : String(err));
  }
  return null;
}
