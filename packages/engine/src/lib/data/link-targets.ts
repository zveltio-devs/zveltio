/**
 * ADR 0102: a new link needs a target its writer can read.
 *
 * The foreign key asks only whether the target exists, and row level security
 * does not bind it. So a write asks first, through the gate `?expand=` reads
 * the target by (`readableRows`), and an unreadable target gets the answer of
 * a missing one. `m2o` and `reference` fields.
 */

import type { Database } from '../../db/index.js';
import { type FieldError, problem } from '../problem.js';
import { entityAccessRegistry, isRoleSubject } from '../tenancy/index.js';
import { DDLManager } from './ddl-manager.js';
import type { FieldConfig } from './field-type-registry.js';
import { readableRows } from './read-scope.js';
import { relationKey } from './relations.js';
import { normalizeFields } from './shape.js';
import type { CollectionDef, RequestUser } from './types.js';
import { dbRefusal, missingTarget } from './write-pipeline.js';

type Row = Record<string, unknown>;

/** Who writes, and what they may read of the collection they write. */
export interface LinkWriter {
  user: RequestUser;
  authType: Parameters<typeof readableRows>[4];
  canRead: boolean;
}

/** The fields of `def` whose column holds the id of a record of another collection. */
export const linkFields = (def: CollectionDef | null | undefined): FieldConfig[] =>
  normalizeFields(def).filter(
    (f) => (f.type === 'm2o' || f.type === 'reference') && f.options?.related_collection,
  );

/** Those of `plain` that a relation made on an existing field uses as its key. */
async function keyedFields(
  db: Database,
  collection: string,
  plain: FieldConfig[],
): Promise<FieldConfig[]> {
  const relations = await db
    .selectFrom('zvd_relations')
    .select(['type', 'source_collection', 'source_field', 'target_collection', 'target_field'])
    .where((eb) =>
      eb.or([
        eb.and([eb('type', '=', 'm2o'), eb('source_collection', '=', collection)]),
        eb.and([eb('type', '=', 'o2m'), eb('target_collection', '=', collection)]),
      ]),
    )
    .execute();
  return plain.flatMap((f) => {
    const key = relations.map(relationKey).find((k) => k?.column === f.name);
    return key ? [{ ...f, options: { ...f.options, related_collection: key.parent } }] : [];
  });
}

/**
 * No person stands behind the write: a flow or a trigger as its role, or an
 * extension's job run for nobody. Existence only, so the foreign key answers.
 * `null`, not absent: a principal that does not say whose it is, is asked.
 */
const nobodyWrites = (user: RequestUser): boolean =>
  isRoleSubject(user.id) || (user.id.startsWith('apikey:job:') && user.authorUserId === null);

/**
 * The id as the database stores it, from any spelling its `uuid` type takes
 * (upper case, braces, other hyphens), so that no spelling passes unasked.
 * `undefined`: a text it refuses itself. `null`: no text, so no id.
 */
function recordId(value: unknown): string | null | undefined {
  if (typeof value !== 'string') return null;
  const hex = /^(?:\{(.*)\}|(.*))$/s.exec(value);
  const id = hex?.[1] ?? hex?.[2] ?? '';
  if (!/^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/i.test(id)) return undefined;
  return id
    .replaceAll('-', '')
    .toLowerCase()
    .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/**
 * The question, for every row one request writes to `def`. `sent` are those
 * rows as they came, so that all their targets are read at once; the rows are
 * then judged one by one, on the values the hooks left.
 */
export function linkTargets(
  db: Database,
  def: CollectionDef | null | undefined,
  writer: LinkWriter,
  sent: Row[],
) {
  const { user, canRead } = writer;
  const asks = !nobodyWrites(user);
  const fields = asks ? linkFields(def) : [];
  /** `uuid` fields a relation may be keyed on: read from the relations when one is written. */
  let plain = asks ? normalizeFields(def).filter((f) => f.type === 'uuid') : [];
  const addKeyed = async (): Promise<void> => {
    const keyed = await keyedFields(db, def!.name!, plain);
    plain = [];
    fields.push(...keyed);
  };
  /** Per target collection, whether each id asked about is readable; null: not asked of it. */
  const answers = new Map<string, Map<string, boolean> | null>();

  const answersOf = async (target: string): Promise<Map<string, boolean> | null> => {
    let known = answers.get(target);
    if (known === undefined) {
      const targetDef = (await DDLManager.getCollection(db, target)) as CollectionDef | null;
      // No table of the engine's own to read: the database decides, as before.
      known = targetDef && targetDef.source_type !== 'virtual' ? new Map() : null;
      answers.set(target, known);
    }
    return known;
  };

  const ask = async (target: string, id: string, known: Map<string, boolean>): Promise<void> => {
    const ids = new Set([id]);
    for (const f of fields) {
      if (f.options!.related_collection !== target) continue;
      for (const row of sent) {
        const other = recordId(row?.[f.name]);
        if (other && !known.has(other)) ids.add(other);
      }
    }
    const read = await readableRows(db, target, [...ids], user, writer.authType, true);
    for (const asked of ids) known.set(asked, false);
    for (const row of read?.rows ?? []) known.set(String(row.id), true);
  };

  /**
   * Whether the writer may see the stored row, found by its row rules and alters.
   * Not its columns: a hidden one is refused to its writer before this.
   */
  const shows = async (before: Row): Promise<boolean> =>
    canRead &&
    (await entityAccessRegistry.isAllowed(
      DDLManager.getTableName(def!.name!),
      before,
      user,
      'view',
    ));

  /**
   * One row's final values against `before`, the row it changes (null: a new
   * one). `own` (`ownIds`): rows the statement itself writes, which no read
   * finds yet. `held`: the fields sent back as they are. They were not
   * asked about, so the caller leaves them out of its statement: another
   * writer may have changed the row since it was read.
   */
  return async (
    values: Row,
    before: Row | null = null,
    own: ReadonlySet<string | null | undefined> = new Set(),
  ): Promise<{ refused: FieldError[]; held: string[] }> => {
    const refused: FieldError[] = [];
    const held: string[] = [];
    if (plain.some((f) => values[f.name] != null)) await addKeyed();
    for (const { name, options } of fields) {
      const value = values[name];
      if (value === undefined || value === null) continue;
      const id = recordId(value);
      if (id === undefined) continue;
      const target = String(options!.related_collection);
      const known = await answersOf(target);
      if (!known) continue;
      if (id !== null) {
        // Only one who may see the stored value is told it is the same.
        if (before && recordId(before[name]) === id && (await shows(before))) {
          held.push(name);
          continue;
        }
        if (target === def!.name && own.has(id)) continue;
        if (!known.has(id)) await ask(target, id, known);
        if (known.get(id)) continue;
      }
      refused.push(missingTarget(name));
    }
    return { refused, held };
  };
}

/** The ids of the rows a statement writes, for `linkTargets`. */
export const ownIds = (ids: unknown[]) => new Set(ids.map(recordId));

/** `values` without the links sent back as they are. */
export const withoutHeld = (values: Row, held: string[]): Row =>
  held.length === 0
    ? values
    : Object.fromEntries(Object.entries(values).filter(([k]) => !held.includes(k)));

/** The 422 of a single write: the body `mapPgError` makes of a missing target. */
export const missingTargetBody = (refused: FieldError[]) => ({
  ...dbRefusal('foreign_key_violation', refused[0]!.detail, null, '23503'),
  errors: refused,
});

/** The same refusal thrown, where the write answers per operation (sync push). */
export const missingTargetProblem = (refused: FieldError[]) =>
  problem('foreign_key_violation', 422, refused[0]!.detail, refused);
