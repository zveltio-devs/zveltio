import type { Database } from '../../db/index.js';
import { problem } from '../problem.js';

/**
 * Refuse a rule, a webhook or a policy that names a collection which does not
 * exist: it was stored, listed as enabled, and did nothing. The sign-in tables
 * (`user`, `session`, `account`) are not collections either. `*` is the caller's
 * to allow; a virtual collection is a collection. An edit passes what the row
 * already names as `kept`: dropping a collection leaves its name in a webhook,
 * and refusing it there closed every other field of that webhook to an edit.
 */
export async function requireCollections(
  db: Database,
  names: readonly string[],
  field: string,
  status = 400,
  kept: readonly string[] = [],
): Promise<void> {
  if (names.every((n) => kept.includes(n))) return;
  const found = await db
    .selectFrom('zvd_collections')
    .select('name')
    .where('name', 'in', [...names])
    .execute();
  const known = new Set(found.map((r) => r.name));
  const unknown = names.filter((n) => !known.has(n) && !kept.includes(n));
  if (unknown.length === 0) return;
  const detail = `No collection ${unknown.map((n) => `"${n}"`).join(', ')}.`;
  throw problem('collection_not_found', status, detail, [
    { pointer: `/${field}`, detail, code: 'collection_not_found' },
  ]);
}
