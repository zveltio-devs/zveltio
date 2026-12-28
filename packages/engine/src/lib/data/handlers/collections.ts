import type { Context } from 'hono';
import type { Database } from '../../../db/index.js';
import { computedResult } from '../computed.js';
import { DDLManager } from '../ddl-manager.js';
import { fieldTypeRegistry } from '../field-type-registry.js';
import { readScope } from '../read-scope.js';
import { getDb } from '../write-pipeline.js';
import { checkAccess } from '../auth.js';
import type { CollectionField } from '../types.js';

/**
 * `GET /api/data` — the collections this caller may read, each with the fields
 * it may see. What an app needs to draw its navigation and a generic list or
 * form for any collection, without the Console's `/api/collections`, which is
 * instance-admin only and serves the whole schema.
 *
 * Every answer comes from the gates `GET /api/data/:collection` itself runs:
 * `checkAccess(…, 'read')` for the collection and `readScope` for the columns.
 * A field the caller cannot read is absent here as it is absent from a record,
 * so the schema never names what the data hides. A field they can read but not
 * write is marked `readonly`: by a column permission, or because only the owning
 * extension's actions write it (`writtenBy`), which holds for everyone. A form
 * that sends such a field is refused whole.
 *
 * A field served to no one (`password`, `secret`) is no field to read, so it is
 * not among `fields`; whoever may write the collection has it in
 * `write_only_fields`, for a form to ask for.
 *
 * Only display metadata is copied out; collection internals (`virtual_config`
 * with its upstream credential, routing, AI settings) never are.
 *
 * A collection whose stored `fields` is not an array is left out and logged:
 * one malformed row used to empty every user's App navigation with a 500.
 * Leaving it out can only hide a collection, never show one. A gate that throws
 * still fails the answer: on the request transaction a database error aborts
 * every later query, and catching it would list the rest as unreadable.
 */
export async function listReadableCollections(c: Context, db: Database): Promise<Response> {
  const user = c.get('user');
  const conn = getDb(c, db);
  const out = [];
  for (const def of await DDLManager.getCollections(conn)) {
    if (!Array.isArray(def.fields)) {
      console.error(`GET /api/data: left out "${def.name}": its fields are not an array`);
      continue;
    }
    if (!(await checkAccess(conn, user, def.name, 'read'))) continue;
    const scope = await readScope(conn, def.name, user, c.get('authType'));
    const mayWrite = (f: CollectionField) =>
      !(scope.columns.readOnly.has(f.name) || f.writtenBy || def.written_by);
    const asked = (def.fields as CollectionField[]).filter(
      (f) => scope.unserved.includes(f.name) && mayWrite(f),
    );
    const writes =
      asked.length > 0 &&
      ((await checkAccess(conn, user, def.name, 'update')) ||
        (await checkAccess(conn, user, def.name, 'create')));
    const fields = (def.fields as CollectionField[])
      .filter((f) => scope.readable(f.name))
      .map((f) => ({
        name: f.name,
        type: f.type,
        label: f.label ?? null,
        description: f.description ?? null,
        required: f.required === true,
        options: f.options ?? null,
        translations: f.translations ?? {},
        // What a filter on it may ask; none on an encrypted field, whose filter compares ciphertext.
        filterOperators: f.encrypted
          ? []
          : (fieldTypeRegistry.get(f.type === 'computed' ? computedResult(f) : f.type)?.api
              .filterOperators ?? []),
        // What a create that leaves the field out stores, so a form can start from it.
        ...(f.defaultValue != null ? { defaultValue: f.defaultValue } : {}),
        ...(mayWrite(f) ? {} : { readonly: true }),
        // The row will own the file (ADR 0061): a form offers no file used elsewhere.
        ...(f.ownsFile === true ? { ownsFile: true } : {}),
        // `/:id/files/:field` answers for it (ADR 0106).
        ...(f.opensFile === true ? { opensFile: true } : {}),
      }));
    out.push({
      name: def.name,
      display_name: def.display_name ?? null,
      singular_name: def.singular_name ?? null,
      icon: def.icon ?? null,
      translations: def.translations ?? {},
      // Its records have no engine columns, and are written one at a time.
      ...(def.source_type === 'virtual' ? { source_type: 'virtual' } : {}),
      fields,
      ...(writes
        ? {
            write_only_fields: asked.map((f) => ({
              name: f.name,
              type: f.type,
              label: f.label ?? null,
              description: f.description ?? null,
              required: f.required === true,
              translations: f.translations ?? {},
            })),
          }
        : {}),
    });
  }
  return c.json({ collections: out });
}
