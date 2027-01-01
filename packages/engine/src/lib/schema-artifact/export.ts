/**
 * Schema as code, step 1 (docs/engine/rfc-schema-as-code.md): the live schema
 * as files.
 *
 * `exportSchema` returns `{ path: content }` for `schema/`. The content is
 * deterministic: the same database gives the same bytes, so a pull with no
 * change produces no diff and a pull after a change shows exactly that change.
 * Studio's dev-mode writer (step 4) will reuse it.
 *
 * Out of the artifact (RFC §2): engine collections (`is_system`), the
 * collections an extension declared (`owner_extension`, ADR 0012), rows,
 * secrets, and tenant state — grants
 * scoped to one tenant and user→role assignments. Validation rules are the
 * instance's (a tenant's own rule, migration 092, is tenant state), and so are
 * the rule groups (`zvd_validation_rule_groups`), which combine instance rules only.
 */

import { sql } from 'kysely';
import { columnsNotNull, foreignKeysOf } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { relationKey } from '../data/index.js';
import {
  ENGINE_SEEDED_ROLES,
  FULL_ROLES,
  isApiKeySubject,
  isDefaultGrant,
  isDefaultGrantRole,
  loadWithheldCollections,
} from '../tenancy/index.js';
import { toIdArray } from '../validation-engine.js';
import { withoutAuthValue } from '../virtual-collection-adapter.js';

/**
 * 3: roles carry `revokedDefaults`; a format-2 file would plan every revoked
 * default back. (2: collection files carry `validationGroups`.)
 */
export const SCHEMA_FORMAT = 3;
const SCHEMA_URL = 'https://zveltio.com/schema/v1';

/** Keys written first, in this order; every other key is sorted. */
const LEADING_KEYS = ['$schema', 'name'];

/**
 * JSON with sorted keys (after `LEADING_KEYS`), 2-space indent and a trailing
 * newline. `null` and `undefined` mean "not set" and are dropped, so a new
 * optional property does not rewrite every file. Arrays keep their order: the
 * caller sorts them by their natural key.
 */
export function serialize(value: unknown): string {
  return `${JSON.stringify(normalize(value), null, 2)}\n`;
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== null && obj[k] !== undefined)
    .sort((a, b) => {
      const ia = LEADING_KEYS.indexOf(a);
      const ib = LEADING_KEYS.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return a < b ? -1 : a > b ? 1 : 0;
    });
  return Object.fromEntries(keys.map((k) => [k, normalize(obj[k])]));
}

const byKey =
  <T>(...key: ((x: T) => string)[]) =>
  (a: T, b: T) => {
    for (const k of key) {
      const x = k(a);
      const y = k(b);
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  };

/**
 * A default grant (`isDefaultGrant`) is implied by the format like the engine
 * columns, so `permissions` never lists one. What the file does carry is the
 * defaults an operator revoked (`zv_default_grant_revocations`), as the role's
 * `revokedDefaults`: without them a revoke made on one instance was lost on the
 * way to the next, which kept the access the operator took away.
 */
export { ENGINE_SEEDED_ROLES, FULL_ROLES, isDefaultGrant, isDefaultGrantRole };

/** role → resource → actions, as `roles.json` lists them. */
function byRole(rows: { role: string; resource: string; action: string }[]) {
  const out = new Map<string, Map<string, Set<string>>>();
  for (const { role, resource, action } of rows) {
    const byResource = out.get(role) ?? new Map<string, Set<string>>();
    out.set(role, byResource);
    const actions = byResource.get(resource) ?? new Set<string>();
    byResource.set(resource, actions);
    actions.add(action);
  }
  return out;
}

const listed = (m: Map<string, Set<string>> | undefined) =>
  [...(m ?? new Map<string, Set<string>>()).entries()]
    .sort(byKey(([resource]) => resource))
    .map(([resource, actions]) => ({ resource, actions: [...actions].sort() }));

/** Field flags whose `false` is the default, so it is not written. */
const FALSE_DEFAULT_FLAGS = ['required', 'unique', 'indexed', 'encrypted'];

export function exportField(f: Record<string, unknown>): Record<string, unknown> {
  const out = { ...f };
  for (const k of FALSE_DEFAULT_FLAGS) if (out[k] === false) delete out[k];
  if (isEmpty(out.translations)) delete out.translations;
  return out;
}

/** ADR 0073: `translations` is written when it holds a locale; `{}` is none. */
const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === 'object' && Object.keys(v).length === 0);

/** A group member's key: its rule's `validation` key, the group giving the field. */
export const memberKey = (m: { rule?: unknown; config?: unknown }) =>
  `${m.rule} ${serialize(m.config ?? null).trim()}`;

interface RuleGroupRow {
  name: string;
  collection: string;
  field_name: string;
  description: string | null;
  logic: string;
  rule_ids: string[];
  is_active: boolean;
  owner_extension: string | null;
}

/** The instance's validation rule groups (instance-wide since migration 091). */
async function ruleGroups(db: Database): Promise<RuleGroupRow[]> {
  // rule_ids may arrive as the text form `{a,b}` (see toIdArray).
  const rows = await sql<Omit<RuleGroupRow, 'rule_ids'> & { rule_ids: unknown }>`
    SELECT name, collection, field_name, description, logic, rule_ids, is_active, owner_extension
      FROM zvd_validation_rule_groups`.execute(db);
  return rows.rows.map((r) => ({ ...r, rule_ids: toIdArray(r.rule_ids) }));
}

/**
 * Per collection, the column lists of its unique keys over two or more fields,
 * read from the catalog, so a key built by hand or dropped out of band shows as
 * drift. Each is `(tenant_id, …)`, as a field's own key is; a one-field key is
 * that field's `unique` flag and not listed.
 */
async function compositeUniques(db: Database): Promise<Map<string, string[][]>> {
  const { rows } = await sql<{ name: string; cols: string; tree: boolean }>`
    SELECT zc.name, zc.read_reach = 'tree' AS tree, array_to_string(ARRAY(
             SELECT a.attname FROM unnest(i.indkey::int2[]) WITH ORDINALITY u(n, o)
               JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.n
              ORDER BY u.o), ',') AS cols
      FROM zvd_collections zc
      JOIN pg_index i ON i.indrelid = to_regclass(quote_ident('zvd_' || zc.name))
     WHERE i.indisunique AND i.indisvalid AND NOT i.indisprimary
       AND i.indexprs IS NULL AND i.indpred IS NULL
       AND i.indnatts >= CASE WHEN zc.read_reach = 'tree' THEN 2 ELSE 3 END`.execute(db);
  const out = new Map<string, string[][]>();
  for (const { name, cols, tree } of rows) {
    // A tree collection's key is instance-wide, `(…fields)` (ADR 0074 §6).
    const all = cols.split(',');
    const [first, ...rest] = all;
    const fields = tree ? all : rest;
    const had = out.get(name) ?? [];
    // An index left beside the constraint it backs is the same key.
    if (tree ? all.includes('tenant_id') : first !== 'tenant_id') continue;
    if (had.some((f) => f.join() === fields.join())) continue;
    out.set(name, [...had, fields]);
  }
  return out;
}

/**
 * `owner` exports one extension's collections instead of the instance's: an
 * extension's declared collections belong to its package (ADR 0012), so the
 * instance artifact leaves them out, and its plan is made against them alone.
 * `ownEntries` leaves out of its rules, permissions and validation the ones an
 * administrator wrote (migration 173).
 */
export async function exportSchema(
  db: Database,
  opts: { owner?: string; ownEntries?: true } = {},
): Promise<Record<string, string>> {
  // `isDefaultGrant` below tells a default from a grant by it.
  await loadWithheldCollections(db);
  const entriesOf = <T extends { owner_extension: string | null }>(rows: T[]) =>
    opts.ownEntries ? rows.filter((r) => r.owner_extension === opts.owner) : rows;
  const [
    collections,
    relations,
    rowRules,
    columnPerms,
    fieldPermits,
    validation,
    roles,
    grants,
    revoked,
  ] = await Promise.all([
    db
      .selectFrom('zvd_collections')
      .selectAll()
      .where('is_system', '=', false)
      .where((eb) =>
        opts.owner === undefined
          ? eb('owner_extension', 'is', null)
          : eb('owner_extension', '=', opts.owner),
      )
      .orderBy('name')
      .execute(),
    db.selectFrom('zvd_relations').selectAll().execute(),
    // Not in the hand-written DbSchema, so read with its row type spelled out.
    sql<{
      collection: string;
      role: string;
      filter_field: string;
      filter_op: string;
      filter_value_source: string;
      is_enabled: boolean;
      description: string | null;
      owner_extension: string | null;
    }>`SELECT collection, role, filter_field, filter_op, filter_value_source, is_enabled, description,
                  owner_extension
           FROM zvd_rls_policies`
      .execute(db)
      .then((r) => r.rows),
    db.selectFrom('zvd_column_permissions').selectAll().execute(),
    db.selectFrom('zv_field_permits').selectAll().execute(),
    // Instance rules only: a tenant's own rules (092) are tenant state.
    db.selectFrom('zv_validation_rules').selectAll().where('tenant_id', 'is', null).execute(),
    db.selectFrom('zv_roles').select(['name', 'description']).orderBy('name').execute(),
    // Global grants only: a rule scoped to one tenant id is tenant state, and
    // so is one made to a user (its subject is a user id, not a role).
    db
      .selectFrom('zvd_permissions as p')
      .select(['p.v0', 'p.v2', 'p.v3'])
      .where('p.ptype', '=', 'p')
      .where('p.v1', '=', '*')
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('user').select('user.id').whereRef('user.id', '=', 'p.v0'))),
      )
      .execute(),
    db.selectFrom('zv_default_grant_revocations').select(['role', 'resource', 'action']).execute(),
  ]);
  // A relation's actions are its foreign key's, read from the catalog, so a key
  // changed out of band is drift the plan shows; `zvd_relations` only describes it.
  const keyOf = (r: (typeof relations)[number]) => {
    const k = relationKey(r);
    return k && `zvd_${k.holder}.${k.column}`;
  };
  const fks = await foreignKeysOf(
    db,
    relations.map(keyOf).filter((k): k is string => !!k),
  );
  const groups = await ruleGroups(db);
  const uniques = await compositeUniques(db);
  // A member is named by its rule's key in the file, never by id. Only an
  // instance rule on the group's own field can be one (writeValidationRuleGroup);
  // any other id in rule_ids is one the evaluator ignores, so it is left out.
  const ruleById = new Map(validation.map((v) => [v.id, v]));

  const files: Record<string, string> = {
    'zveltio-schema.json': serialize({
      $schema: `${SCHEMA_URL}/zveltio-schema.json`,
      format: SCHEMA_FORMAT,
    }),
  };

  // A relation's key under a required field: the plan compares its column's
  // NOT NULL, not the field's word for it (alterField does the same).
  const fieldsOf = (c: { fields: unknown }) =>
    ((typeof c.fields === 'string' ? JSON.parse(c.fields) : c.fields) ?? []) as Record<
      string,
      unknown
    >[];
  const notNull = await columnsNotNull(
    db,
    collections.flatMap((c) =>
      fieldsOf(c)
        .filter((f) => f.required === true && (f.type === 'm2o' || f.type === 'reference'))
        .map((f) => `zvd_${c.name}.${f.name}`),
    ),
  );

  const translationsOf = (c: { translations: unknown }) =>
    typeof c.translations === 'string' ? JSON.parse(c.translations) : c.translations;

  for (const row of collections) {
    const col = row;
    const name = col.name;
    const fields = fieldsOf(col).map((f) =>
      notNull.get(`zvd_${name}.${f.name}`) === false ? { ...f, required: false } : f,
    );
    files[`collections/${name}.json`] = serialize({
      $schema: `${SCHEMA_URL}/collection.json`,
      name,
      displayName: col.display_name,
      singularName: col.singular_name,
      description: col.description,
      icon: col.icon,
      routeGroup: col.route_group,
      isPermissioned: col.is_permissioned,
      sort: col.sort,
      sourceType: col.source_type === 'table' ? null : col.source_type,
      // The upstream credential is a secret, out of the artifact like the rest.
      virtualConfig: withoutAuthValue(col.virtual_config),
      schemaLocked: col.schema_locked || null,
      defaultGrants: col.default_grants ? null : false,
      writtenBy: col.written_by,
      translations: isEmpty(translationsOf(col)) ? null : translationsOf(col),
      // ADR 0074: written when it widens; `member` is the default.
      readReach: col.read_reach === 'tree' ? 'tree' : null,
      writeReach: col.write_reach === 'tree' ? 'tree' : null,
      // Declared order: it is the order Studio shows.
      fields: fields.map(exportField),
      // Left out when there is none, so the files pulled before it stay as they are.
      indexes: uniques
        .get(name)
        ?.map((f) => ({ fields: f, unique: true }))
        .sort(byKey((ix) => ix.fields.join(','))),
      relations: relations
        .filter((r) => r.source_collection === name)
        .map((r) => ({
          name: r.name,
          type: r.type,
          field: r.source_field,
          target: r.target_collection,
          targetField: r.target_field,
          onDelete: fks.get(keyOf(r) ?? '')?.onDelete ?? r.on_delete,
          onUpdate: fks.get(keyOf(r) ?? '')?.onUpdate ?? r.on_update,
          metadata: r.metadata,
        }))
        .sort(byKey((r) => r.name)),
      rowRules: entriesOf(rowRules)
        .filter((r) => r.collection === name)
        .map((r) => ({
          role: r.role,
          field: r.filter_field,
          op: r.filter_op,
          value: r.filter_value_source,
          enabled: r.is_enabled ? null : false,
          description: r.description,
        }))
        .sort(
          byKey(
            (r) => r.role,
            (r) => r.field,
            (r) => r.op,
            (r) => r.value,
          ),
        ),
      columnPermissions: entriesOf(columnPerms)
        .filter((p) => p.collection_name === name)
        .map((p) => ({ role: p.role, column: p.column_name, read: p.can_read, write: p.can_write }))
        .sort(
          byKey(
            (p) => p.role,
            (p) => p.column,
          ),
        ),
      // Left out when there is none, as `indexes` is.
      fieldPermits: fieldPermits.some((p) => p.collection_name === name)
        ? fieldPermits
            .filter((p) => p.collection_name === name)
            .map((p) => ({ field: p.field_name, permit: p.permit }))
            .sort(
              byKey(
                (p) => p.field,
                (p) => p.permit,
              ),
            )
        : undefined,
      validation: entriesOf(validation)
        .filter((v) => v.collection === name)
        .map((v) => ({
          field: v.field_name,
          rule: v.rule_type,
          config: v.rule_config,
          message: v.error_message,
          description: v.nl_description,
          active: v.is_active ? null : false,
        }))
        .sort(
          byKey(
            (v) => v.field,
            (v) => v.rule,
            (v) => JSON.stringify(normalize(v.config)),
          ),
        ),
      validationGroups: entriesOf(groups)
        .filter((g) => g.collection === name)
        .map((g) => ({
          name: g.name,
          field: g.field_name,
          logic: g.logic,
          description: g.description,
          active: g.is_active ? null : false,
          rules: g.rule_ids
            .flatMap((id) => {
              const v = ruleById.get(id);
              return v?.field_name === g.field_name
                ? [{ rule: v.rule_type, config: v.rule_config }]
                : [];
            })
            .sort(byKey(memberKey)),
        }))
        .sort(byKey((g) => g.name)),
    });
  }

  const actionsOf = byRole(
    grants.flatMap((g) =>
      g.v0 && g.v2 && g.v3 && !isApiKeySubject(g.v0) && !isDefaultGrant(g.v0, g.v2, g.v3)
        ? [{ role: g.v0, resource: g.v2, action: g.v3 }]
        : [],
    ),
  );
  const revokedOf = byRole(revoked.filter((r) => isDefaultGrant(r.role, r.resource, r.action)));
  // A role with grants but no zv_roles row (a seeded built-in) is still listed,
  // and one that may do everything also without: left out, it would say nothing.
  const roleNames = [
    ...new Set([
      ...roles.map((r) => r.name),
      ...actionsOf.keys(),
      ...revokedOf.keys(),
      ...FULL_ROLES,
    ]),
  ].sort();
  const description = new Map(roles.map((r) => [r.name, r.description]));
  files['roles.json'] = serialize({
    $schema: `${SCHEMA_URL}/roles.json`,
    roles: roleNames.map((name) => ({
      name,
      description: description.get(name),
      permissions: listed(actionsOf.get(name)),
      revokedDefaults: revokedOf.has(name) ? listed(revokedOf.get(name)) : null,
    })),
  });

  return files;
}
