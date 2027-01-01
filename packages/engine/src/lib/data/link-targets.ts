/**
 * ADR 0102: a new link needs a target its writer can read.
 *
 * The foreign key asks only whether the target exists, and row level security
 * does not bind it. So a write asks first, through the gate `?expand=` reads
 * the target by (`readableRows`), and an unreadable target gets the answer of
 * a missing one. `m2o`, `reference` and `m2a` fields are judged on the row's
 * values (`judge`), an `m2m` field's links by `writeLinks`, which knows which
 * of them are new (`unlinkable`).
 *
 * A field an administrator permits (`link_unreadable`) is asked for existence
 * only. The permit is read when a target is refused, so a write whose targets
 * its writer reads never pays for it.
 */

import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { strangersRunOf } from '../flow-chain.js';
import { type FieldError, fieldError, fieldErrorText, problem } from '../problem.js';
import {
  ANONYMOUS_SUBJECT,
  asIdentityOn,
  entityAccessRegistry,
  getCurrentTenantTrx,
  getCurrentTrxTenant,
  inWriteUnit,
  isRoleSubject,
  publicRlsIdentity,
  withCollectionRead,
} from '../tenancy/index.js';
import { DDLManager } from './ddl-manager.js';
import { hasFieldPermit } from './field-permits.js';
import type { FieldConfig } from './field-type-registry.js';
import { type AnyLink, existing, parseAnyLinks } from './m2a.js';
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
  /**
   * What the run that writes created itself (`<collection>:<id>`): it may link
   * these whoever may read them (ADR 0102 d5).
   */
  created?: ReadonlySet<string>;
}

/** A function: this module can load before `ANONYMOUS_SUBJECT` does. */
const anyone = (): RequestUser => ({
  id: ANONYMOUS_SUBJECT,
  name: 'anonymous',
  role: ANONYMOUS_SUBJECT,
});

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
  const keys = await relationKeys(db, collection);
  return plain.flatMap((f) => {
    const key = keys.find((k) => k.column === f.name);
    return key ? [{ ...f, options: { ...f.options, related_collection: key.parent } }] : [];
  });
}

/** The columns of `collection` that hold a relation's key. */
async function relationKeys(db: Database, collection: string) {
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
  return relations.flatMap((r) => relationKey(r) ?? []).filter((k) => k.holder === collection);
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
export function recordId(value: unknown): string | null | undefined {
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
 * then judged one by one, on the values the hooks left. No `writer`: nobody.
 */
export function linkTargets(
  db: Database,
  def: CollectionDef | null | undefined,
  writer: LinkWriter | null,
  sent: Row[],
) {
  // A public route's job, and what it starts: the targets are `public`'s to read.
  const run = strangersRunOf(getCurrentTenantTrx());
  const person = writer && (run || !nobodyWrites(writer.user)) ? writer : null;
  const canRead = writer?.canRead ?? true;
  const ofType = (type: string) => normalizeFields(def).filter((f) => f.type === type);
  const fields = linkFields(def);
  const sets = person ? ofType('m2m') : [];
  // Asked for nobody too: these links have no foreign key.
  const lists = ofType('m2a');
  /** `uuid` fields a relation may be keyed on: read from the relations when one is written. */
  let plain = person ? ofType('uuid') : [];
  const addKeyed = async (): Promise<void> => {
    const keyed = await keyedFields(db, def!.name!, plain);
    plain = [];
    fields.push(...keyed);
  };
  /** The rows of `target` that whoever is asked may read. */
  const readable = async (target: string, ids: string[], { user, authType }: LinkWriter) =>
    run
      ? asIdentityOn(db, await publicRlsIdentity(), () =>
          readableRows(db, target, ids, anyone(), 'anonymous', true),
        )
      : readableRows(db, target, ids, user, authType, true);
  /** Per target collection, whether each id asked about is readable; null: it has no table. */
  const answers = new Map<string, Map<string, boolean> | null>();

  const answersOf = async (target: string): Promise<Map<string, boolean> | null> => {
    let known = answers.get(target);
    if (known === undefined) {
      const targetDef = (await DDLManager.getCollection(db, target)) as CollectionDef | null;
      known = targetDef && targetDef.source_type !== 'virtual' ? new Map() : null;
      answers.set(target, known);
    }
    return known;
  };

  /**
   * Whether a foreign key answers for `field` when nobody writes. One whose
   * target was dropped has none, also once a collection of that name is back.
   */
  let keys: Promise<Set<string>> | undefined;
  const hasKey = async (field: string): Promise<boolean> => {
    keys ??= relationKeys(db, def!.name!).then((of) => new Set(of.map((k) => k.column)));
    return (await keys).has(field);
  };

  /** What `row`, as it was sent, links to in `target`, by any of its fields. */
  const linkedIn = (row: Row, target: string): unknown[] => [
    ...fields.filter((f) => f.options!.related_collection === target).map((f) => row[f.name]),
    ...sets
      .filter((f) => f.options?.related_collection === target)
      .flatMap((f) => {
        const v = row[f.name] as unknown[] | { add?: unknown[] } | null | undefined;
        return Array.isArray(v) ? v : (v?.add ?? []);
      }),
    ...lists.flatMap((f) => {
      const v = row[f.name];
      if (!Array.isArray(v)) return [];
      return v.filter((l) => l?.collection === target).map((l: AnyLink) => l.id);
    }),
  ];

  /**
   * Those of `ids` that `target` does not hold, or not for this writer to read;
   * null for a collection this does not ask.
   */
  const unreadable = async (target: string, ids: string[]): Promise<string[] | null> => {
    const known = await answersOf(target);
    if (!known) return null;
    const asked = new Set(ids.filter((id) => !known.has(id)));
    if (asked.size > 0) {
      for (const row of sent) {
        for (const other of linkedIn(row ?? {}, target).map(recordId)) {
          if (other && !known.has(other)) asked.add(other);
        }
      }
      for (const id of asked) known.set(id, false);
      const found = person
        ? (await readable(target, [...asked], person))?.rows
        : await existing(db, target, [...asked]);
      for (const row of found ?? []) known.set(String(row.id), true);
      for (const id of asked) {
        const key = `${target}:${id}`;
        if (writer?.created?.has(key) || run?.has(key)) known.set(id, true);
      }
    }
    return ids.filter((id) => !known.get(id));
  };

  const permits = new Map<string, Promise<boolean>>();
  /** Per target collection, whether each id its writer may not read is there all the same. */
  const present = new Map<string, Map<string, boolean>>();

  /**
   * Those of `ids`, targets the writer may not read, that `field` may not link
   * to: all, or where an administrator permits it those that do not exist. Not
   * left to the foreign key, which has other words for it, names one field of
   * many and finds the records of every unit.
   */
  const withoutPermitted = async (
    field: string,
    target: string,
    ids: string[],
  ): Promise<string[]> => {
    if (!person || ids.length === 0) return ids;
    let permit = permits.get(field);
    if (!permit) {
      permit = hasFieldPermit(db, def!.name!, field, 'link_unreadable');
      permits.set(field, permit);
    }
    if (!(await permit)) return ids;
    const there = present.get(target) ?? new Map<string, boolean>();
    present.set(target, there);
    if (ids.some((id) => !there.has(id))) {
      // All the request's at once, as they were read.
      const no = [...(answers.get(target) ?? [])].filter(([, ok]) => !ok).map(([id]) => id);
      const asked = [...new Set([...ids, ...no])].filter((id) => !there.has(id));
      for (const id of asked) there.set(id, false);
      for (const { id } of await existing(db, target, asked)) there.set(id, true);
    }
    return ids.filter((id) => !there.get(id));
  };

  /**
   * Whether the writer may see the stored row, found by its row rules and alters.
   * Not its columns: a hidden one is refused to its writer before this. No row
   * at hand: only where no entity rule could hide it.
   */
  const shows = async (before: Row | undefined): Promise<boolean> => {
    if (!person) return true;
    const table = DDLManager.getTableName(def!.name!);
    if (!canRead || !entityAccessRegistry.hasChecksFor(table)) return canRead;
    return !!before && entityAccessRegistry.isAllowed(table, before, person.user, 'view');
  };

  /** The links `field` holds now, its row locked: `before` may be out of date. */
  const heldNow = async (before: Row, field: string): Promise<AnyLink[]> => {
    const { rows } = await inWriteUnit(
      db,
      getCurrentTrxTenant(),
      before.tenant_id,
      def!.name!,
      () =>
        withCollectionRead(db, def!.name!, () =>
          sql<{ v: AnyLink[] | null }>`
            SELECT ${sql.id(field)} AS v FROM ${sql.table(DDLManager.getTableName(def!.name!))}
             WHERE id = ${before.id} FOR UPDATE`.execute(db),
        ),
    );
    return rows[0]?.v ?? [];
  };

  /** An m2a field's links: refused at their places, or held when they are the ones it has. */
  const judgeList = async (
    field: FieldConfig,
    value: unknown,
    before: Row | null,
    own: ReadonlySet<string | null | undefined>,
  ): Promise<FieldError[] | 'held'> => {
    const parsed = parseAnyLinks(field, value);
    if ('errors' in parsed) return parsed.errors;
    const links = parsed.links ?? [];
    if (links.length === 0) return [];
    const key = (l: AnyLink) => `${l.collection}:${l.id}`;
    const was = before && (await shows(before)) ? before : null;
    const stored = was?.[field.name];
    if (Array.isArray(stored) && stored.map(key).join() === links.map(key).join()) return 'held';
    const missing = new Set<string>();
    for (const target of new Set(links.map((l) => l.collection))) {
      const ids = links
        .filter((l) => l.collection === target && !(target === def!.name && own.has(l.id)))
        .map((l) => l.id);
      const no = await unreadable(target, ids);
      for (const id of no ? await withoutPermitted(field.name, target, no) : ids) {
        missing.add(key({ collection: target, id }));
      }
    }
    // One the row holds may stay: its record may be deleted, or no longer theirs to read.
    if (missing.size > 0 && was) {
      for (const l of await heldNow(was, field.name)) missing.delete(key(l));
    }
    return links.flatMap((l, i) =>
      missing.has(key(l)) ? [noRecord([field.name, i], l.collection)] : [],
    );
  };

  /**
   * One row's final values against `before`, the row it changes (null: a new
   * one). `own` (`ownIds`): rows the statement itself writes, which no read
   * finds yet. `held`: the fields sent back as they are. They were not
   * asked about, so the caller leaves them out of its statement: another
   * writer may have changed the row since it was read.
   */
  const judge = async (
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
      if (!person && (await answersOf(target)) && (await hasKey(name))) continue;
      if (id !== null) {
        // Only one who may see the stored value is told it is the same.
        if (before && recordId(before[name]) === id && (await shows(before))) {
          held.push(name);
          continue;
        }
        if (target === def!.name && own.has(id)) continue;
      }
      const no = await unreadable(target, id === null ? [] : [id]);
      // A target with no table holds no record, and no key would say so.
      if (no && id !== null && (await withoutPermitted(name, target, no)).length === 0) continue;
      refused.push(missingTarget(name));
    }
    for (const field of lists) {
      if (values[field.name] == null) continue;
      const answer = await judgeList(field, values[field.name], before, own);
      if (answer === 'held') held.push(field.name);
      else refused.push(...answer);
    }
    return { refused, held };
  };

  return {
    canRead,
    judge,
    shows,
    /**
     * Those of `ids` a new link of the m2m field `name` may not point at. None
     * for nobody: the foreign key answers.
     */
    unlinkable: async (name: string, target: string, ids: string[]): Promise<string[]> =>
      withoutPermitted(name, target, (person && (await unreadable(target, ids))) || []),
  };
}

export type LinkTargets = ReturnType<typeof linkTargets>;

/** The ids of the rows a statement writes, for `linkTargets`. */
export const ownIds = (ids: unknown[]) => new Set(ids.map(recordId));

/** `values` without the links sent back as they are. */
export const withoutHeld = (values: Row, held: string[]): Row =>
  held.length === 0
    ? values
    : Object.fromEntries(Object.entries(values).filter(([k]) => !held.includes(k)));

/** A link of a list (`m2m`, `m2a`) whose target does not exist, or is not its writer's to read. */
export const noRecord = (path: PropertyKey[], target: string): FieldError =>
  fieldError(path, `no record with this id exists in "${target}"`, 'foreign_key_violation');

/** What the database would say of the first missing `m2o` target; an m2a list has no such answer. */
const keyRefusal = (refused: FieldError[]) =>
  refused.find((e) => e.detail === missingTarget(e.pointer.slice(1)).detail)?.detail;

/** The 422 of a single write: the body `mapPgError` makes of a missing target. */
export const missingTargetBody = (refused: FieldError[]) => {
  const detail = keyRefusal(refused);
  const said = detail ? dbRefusal('foreign_key_violation', detail, null, '23503') : {};
  return { ...said, errors: refused };
};

/** The same refusal thrown, where the write answers per operation (sync push). */
export const missingTargetProblem = (refused: FieldError[]) => {
  const detail = keyRefusal(refused);
  return detail
    ? problem('foreign_key_violation', 422, detail, refused)
    : problem('validation_failed', 422, fieldErrorText(refused), refused);
};
