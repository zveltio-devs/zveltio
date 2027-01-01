/**
 * ADR 0012: an extension declares its collections as schema files; the engine
 * creates them, on god's enable, and records itself as their owner.
 *
 * The fixture extension declares `decl_tasks` in `manifest.collections` with
 * `schema/collections/decl_tasks.json`. A firm's activate before god's enable is
 * refused (pending schema is a pending migration) and creates nothing; god's
 * enable creates the collection with `owner_extension`, the data API serves it
 * through its default grants, the instance export leaves it out, a later version
 * adds a field, a removed field is refused, and a declared name that an
 * unowned collection already holds refuses the whole set.
 *
 * Amendment 1: an operator's structure change on an owned collection answers
 * 409 (point 5), while the row rules and column permissions an operator adds
 * survive the extension's next load, which removes only its own entries; a
 * `defaultGrants: false` file gets no default grant, at enable or at boot (point 2).
 *
 * Amendment 2: an operator adds fields named with `OPERATOR_FIELD_PREFIX` to an
 * owned collection, optional or with a default, and alters and drops them; the
 * extension's next load neither drops nor alters them, and a file that declares
 * one is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { splitSqlStatements } from '../../db/migrations/index.js';
import { getAuth } from '../../lib/auth.js';
import { DDLManager, OPERATOR_FIELD_PREFIX as P, putFieldPermit } from '../../lib/data/index.js';
import { revokeExtensionDbRoles } from '../../lib/extensions/ext-db-role.js';
import { _resetCatalogCacheForTests } from '../../lib/extensions/extension-download.js';
import { readSchemaDir, schemaDigest } from '../../lib/extensions/declared-collections.js';
import { extensionLoader } from '../../lib/extensions/extension-loader.js';
import { buildExtensionInternals } from '../../lib/extensions/internals.js';
import { engineEvents } from '../../lib/runtime/index.js';
import {
  reconcileDefaultGrants,
  recordManifest,
  setWithheldCollections,
} from '../../lib/tenancy/index.js';
import { applySchema } from '../../lib/schema-artifact/apply.js';
import { exportSchema } from '../../lib/schema-artifact/export.js';
import {
  createMemberSession,
  createSteppedUpGod,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';
import { _resetWorkerHostForTests, getWorkerHost } from '../../lib/worker-extension-host.js';
import { signAsOperator } from '../../testing/operator-signed.js';

const d = harnessAvailable() ? describe : describe.skip;
// In the bundled catalog as first-party, so it may load inline and god may enable it.
const NAME = 'hello-ext';
const TASKS = 'decl_tasks';
const NOTES = 'decl_notes';
const CLASH = 'decl_clash';
const PLAIN = 'decl_plain';
const JOBS = 'decl_jobs';
const ALL = [TASKS, NOTES, CLASH, PLAIN, JOBS];
const FIXTURE = join(import.meta.dir, '../fixtures/hello-ext');
const text = (name: string) => ({ name, type: 'text' });

d('an extension declares its collections; the engine creates and owns them', () => {
  let db: Database;
  let engine: Hono;
  let god = '';
  let base = '';
  const saved = { extDir: process.env.EXTENSIONS_DIR, ctx: extensionLoader.ctx };

  /** Writes the package: the manifest's `collections` and one schema file per collection (its fields, or the file). */
  const ship = async (
    collections: Record<string, { name: string; type: string }[] | Record<string, unknown>>,
    more: Record<string, unknown> = {},
  ) => {
    const manifest = JSON.parse(readFileSync(join(FIXTURE, 'manifest.json'), 'utf8'));
    delete manifest.integrity;
    Object.assign(manifest, more);
    manifest.collections = Object.keys(collections);
    rmSync(join(base, NAME, 'schema'), { recursive: true, force: true });
    for (const [name, file] of Object.entries(collections)) {
      await Bun.write(
        join(base, NAME, `schema/collections/${name}.json`),
        JSON.stringify(Array.isArray(file) ? { name, fields: file } : { name, ...file }),
      );
    }
    // As `extension pack` writes it.
    manifest.integrity = { schemaSha256: schemaDigest(await readSchemaDir(join(base, NAME))) };
    await Bun.write(join(base, NAME, 'manifest.json'), JSON.stringify(manifest));
    // Signed after the last write, as an operator signs an extension of their own.
    await signAsOperator(join(base, NAME), NAME);
  };
  const owner = async (name: string) =>
    (
      await sql<{
        owner_extension: string | null;
      }>`SELECT owner_extension FROM zvd_collections WHERE name = ${name}`.execute(db)
    ).rows[0];
  const fields = async (name: string) =>
    ((await DDLManager.getCollection(db, name))?.fields as { name: string }[] | undefined)?.map(
      (f) => f.name,
    );
  /** The fixture collections, with the rules and relations naming them. */
  const forget = async () => {
    await sql`DELETE FROM zvd_relations WHERE source_collection IN (${sql.join(ALL)})`.execute(db);
    await sql`DELETE FROM zvd_rls_policies WHERE collection IN (${sql.join(ALL)})`.execute(db);
    await sql`DELETE FROM zvd_column_permissions WHERE collection_name IN (${sql.join(ALL)})`.execute(
      db,
    );
    await sql`DELETE FROM zv_field_permits WHERE collection_name IN (${sql.join(ALL)})`.execute(db);
    for (const c of ALL) await dropTestCollection(db, c);
  };
  /** God installed it and never enabled it; `before` runs while no row claims anything. */
  const reset = async (before?: () => Promise<void>) => {
    await extensionLoader.unload(NAME).catch(() => undefined);
    await forget();
    await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
    await before?.();
    await sql`INSERT INTO zv_extension_registry (name, display_name, is_installed, is_enabled)
              VALUES (${NAME}, ${NAME}, true, false)`.execute(db);
  };
  const call = (method: string, path: string, body?: unknown) =>
    engine.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const post = (action: string) =>
    engine.request(`/api/marketplace/${NAME}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: god },
      body: '{}',
    });
  const lastLoadError = async () =>
    (
      await sql<{ e: string | null }>`SELECT last_load_error AS e FROM zv_extension_registry
                                       WHERE name = ${NAME} AND tenant_id IS NULL`.execute(db)
    ).rows[0]?.e;

  // The fixture runs as a worker, signed with the operator test key (`ship`).
  let savedTransport: string | undefined;
  beforeAll(async () => {
    const t = await getTestApp();
    db = t.db;
    savedTransport = process.env.ZVELTIO_EXT_TRANSPORT;
    process.env.ZVELTIO_EXT_TRANSPORT = 'process';
    _resetWorkerHostForTests();
    getWorkerHost(t.app);
    ({ app: engine, cookie: god } = await createSteppedUpGod(t.app, db));
    base = mkdtempSync(join(tmpdir(), 'zv-declcol-'));
    process.env.EXTENSIONS_DIR = base;
    _resetCatalogCacheForTests();
    await Bun.write(
      join(base, NAME, 'engine/index.js'),
      `export default { name: ${JSON.stringify(NAME)}, category: 'fixture', async register() {} };`,
    );
    extensionLoader.ctx = {
      ...(extensionLoader.ctx ?? {}),
      db,
      auth: getAuth(),
      events: engineEvents,
      fieldTypeRegistry: { register() {} },
      internals: buildExtensionInternals(),
    } as never;
    extensionLoader.setReloadCallback(async () => {});
  }, 60_000);

  afterAll(async () => {
    await extensionLoader.unload(NAME).catch(() => undefined);
    await getWorkerHost(engine)
      .stopAll()
      .catch(() => undefined);
    _resetWorkerHostForTests();
    if (savedTransport === undefined) delete process.env.ZVELTIO_EXT_TRANSPORT;
    else process.env.ZVELTIO_EXT_TRANSPORT = savedTransport;
    extensionLoader.ctx = saved.ctx;
    if (saved.extDir === undefined) delete process.env.EXTENSIONS_DIR;
    else process.env.EXTENSIONS_DIR = saved.extDir;
    if (db) {
      await forget();
      await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
      await revokeExtensionDbRoles(db, NAME, true).catch(() => undefined);
    }
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it("a firm's activate is refused while the declared schema is pending", async () => {
    await reset();
    await ship({ [TASKS]: [text('title')] });
    const r = await post('activate');
    expect(r.status).toBe(409);
    expect(((await r.json()) as { detail: string }).detail).toMatch(/not applied yet/);
    expect(await owner(TASKS)).toBeUndefined();
    expect(await DDLManager.tableExists(db, TASKS)).toBe(false);
  }, 30_000);

  it("god's enable creates it, owned, and the data API serves it", async () => {
    await reset();
    await ship({ [TASKS]: [text('title')] });
    expect((await post('enable')).status).toBe(200);
    expect(await owner(TASKS)).toEqual({ owner_extension: NAME });
    expect(await DDLManager.tableExists(db, TASKS)).toBe(true);

    // The default grants every created collection gets, and a member's rows through them.
    const defaults = await sql<{ v0: string; v3: string }>`
      SELECT v0, v3 FROM zvd_permissions WHERE ptype = 'p' AND v2 = ${TASKS} ORDER BY v0, v3`.execute(
      db,
    );
    expect(defaults.rows.filter((r) => r.v0 === 'tenant_member').map((r) => r.v3)).toEqual([
      'create',
      'read',
      'update',
    ]);
    const { cookie } = await createMemberSession(engine, db, {
      grants: [{ collection: TASKS, actions: ['read', 'create'] }],
    });
    const created = await engine.request(`/api/data/${TASKS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: 'first' }),
    });
    expect(created.status).toBe(201);
    const read = await engine.request(`/api/data/${TASKS}`, { headers: { cookie } });
    expect(read.status).toBe(200);
    expect(JSON.stringify(await read.json())).toContain('"first"');

    // The package holds it, not the instance artifact.
    expect(Object.keys(await exportSchema(db))).not.toContain(`collections/${TASKS}.json`);
    expect(Object.keys(await exportSchema(db, { owner: NAME }))).toEqual(
      expect.arrayContaining([`collections/${TASKS}.json`]),
    );

    // Nor are the instance's files the ones to drop it.
    const id = '20261029T000000-drop-tasks';
    const drop = {
      ...(await exportSchema(db)),
      [`migrations/${id}.json`]: JSON.stringify({
        id,
        ops: [{ op: 'dropCollection', collection: TASKS }],
      }),
    };
    await expect(applySchema(db, drop, undefined, { allowDestructive: true })).rejects.toThrow(
      /engine or extension collection/,
    );
    expect(await DDLManager.tableExists(db, TASKS)).toBe(true);

    // Applied, nothing is owed: a firm's activate loads it.
    expect((await post('disable')).status).toBe(200);
    expect((await post('activate')).status).toBe(200);
    expect(extensionLoader.isActive(NAME)).toBe(true);
  }, 60_000);

  it('a later version adds a field; a removed field is refused and changes nothing', async () => {
    await reset();
    await ship({ [TASKS]: [text('title')] });
    expect((await post('enable')).status).toBe(200);
    await extensionLoader.unload(NAME);

    await ship({ [TASKS]: [text('title'), text('due')] });
    expect((await post('enable')).status).toBe(200);
    expect(await fields(TASKS)).toEqual(['title', 'due']);
    await extensionLoader.unload(NAME);

    await ship({ [TASKS]: [text('title')] });
    expect((await post('enable')).status).toBe(422);
    expect(await lastLoadError()).toMatch(/drop field due/);
    expect(await fields(TASKS)).toEqual(['title', 'due']);
  }, 60_000);

  it('a declared name an unowned collection holds refuses the whole set', async () => {
    await reset(() =>
      DDLManager.createCollection(db, { name: CLASH, fields: [text('x')] } as never),
    );
    await ship({ [NOTES]: [text('body')], [CLASH]: [text('x')] });
    expect((await post('enable')).status).toBe(422);
    expect(await lastLoadError()).toMatch(
      /decl_clash exists and extension "hello-ext" does not own/,
    );
    expect(await owner(CLASH)).toEqual({ owner_extension: null });
    expect(await owner(NOTES)).toBeUndefined();
    expect(await DDLManager.tableExists(db, NOTES)).toBe(false);
  }, 60_000);

  it("an operator's structure change on an owned collection answers 409; an unowned one takes it", async () => {
    await reset(() =>
      DDLManager.createCollection(db, { name: PLAIN, fields: [text('x')] } as never),
    );
    await ship({ [TASKS]: [text('title')] });
    expect((await post('enable')).status).toBe(200);

    const refused = async (r: Response) => {
      expect(r.status).toBe(409);
      expect(((await r.json()) as { detail: string }).detail).toMatch(
        /belongs to extension "hello-ext"/,
      );
    };
    await refused(await call('PATCH', `/api/collections/${TASKS}`, { displayName: 'Mine' }));
    // A name without the operator prefix: a 422 that names it (amendment 2).
    const unprefixed = await call('POST', `/api/collections/${TASKS}/fields`, text('extra'));
    expect(unprefixed.status).toBe(422);
    expect(((await unprefixed.json()) as { detail: string }).detail).toMatch(
      /belongs to extension "hello-ext": a field you add to it must start with "my_"/,
    );
    await refused(
      await call('PATCH', `/api/collections/${TASKS}/fields/title`, { required: true }),
    );
    await refused(await call('DELETE', `/api/collections/${TASKS}/fields/title`));
    await refused(await call('POST', `/api/collections/${TASKS}/sync-schema`));
    await refused(await call('DELETE', `/api/collections/${TASKS}`));
    // A relation whose key would sit in the owned table: from it, or an o2m into it.
    const relation = (type: string, source: string, target: string, field: string) =>
      call('POST', '/api/relations', {
        name: `${source}_${field}`,
        type,
        source_collection: source,
        source_field: field,
        target_collection: target,
        ...(type === 'o2m' ? { target_field: `${source}_ref` } : {}),
      });
    await refused(await relation('m2o', TASKS, PLAIN, 'plain_id'));
    await refused(await relation('o2m', PLAIN, TASKS, 'tasks'));
    // The extension's relation (as its own apply would write it) is not the operator's to edit.
    const { id } = await db
      .insertInto('zvd_relations')
      .values({
        name: 'ext_rel',
        type: 'm2o',
        source_collection: TASKS,
        source_field: 'title',
        target_collection: PLAIN,
        target_field: 'id',
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await refused(await call('PATCH', `/api/relations/${id}`, { on_delete: 'CASCADE' }));
    await refused(await call('DELETE', `/api/relations/${id}`));
    await sql`DELETE FROM zvd_relations WHERE id = ${id}`.execute(db);
    // Nor through the instance's schema files, whose plan does not see it.
    const mid = '20261029T000001-rename-title';
    await expect(
      applySchema(
        db,
        {
          ...(await exportSchema(db)),
          [`migrations/${mid}.json`]: JSON.stringify({
            id: mid,
            ops: [{ op: 'renameField', collection: TASKS, from: 'title', to: 'name' }],
          }),
        },
        undefined,
      ),
    ).rejects.toThrow(/names collection decl_tasks, which does not exist/);
    expect(await fields(TASKS)).toEqual(['title']);

    // The operator's own collection: the same doors are open, and a relation into the owned one.
    expect((await call('PATCH', `/api/collections/${PLAIN}`, { displayName: 'P' })).status).toBe(
      200,
    );
    expect((await call('POST', `/api/collections/${PLAIN}/fields`, text('extra'))).status).toBe(
      200,
    );
    expect((await relation('m2o', PLAIN, TASKS, 'task_id')).status).toBe(201);
  }, 60_000);

  it("an operator's rules survive the extension's next load, which removes only its own", async () => {
    await reset();
    const mine = { role: 'tenant_viewer', column: 'title', read: true, write: false };
    const kept = { role: 'tenant_viewer', column: 'note', read: true, write: false };
    await ship({
      [TASKS]: { fields: [text('title'), text('note')], columnPermissions: [mine, kept] },
    });
    expect((await post('enable')).status).toBe(200);

    // The operator's, through the routes an owned collection still answers.
    const rule = await call('POST', '/api/admin/rls', {
      collection: TASKS,
      role: 'tenant_member',
      filter_field: 'title',
      filter_value_source: 'static:x',
    });
    expect(rule.status).toBe(201);
    const perm = await call('POST', '/api/admin/column-permissions', {
      collection_name: TASKS,
      column_name: 'note',
      role: 'tenant_member',
      can_read: true,
      can_write: false,
    });
    expect(perm.status).toBe(201);
    await extensionLoader.unload(NAME);

    // The next version drops `mine` and keeps `kept`.
    await ship({ [TASKS]: { fields: [text('title'), text('note')], columnPermissions: [kept] } });
    expect((await post('enable')).status).toBe(200);
    const perms = await sql<{ role: string; column_name: string }>`
      SELECT role, column_name FROM zvd_column_permissions
       WHERE collection_name = ${TASKS} ORDER BY role, column_name`.execute(db);
    expect(perms.rows).toEqual([
      { role: 'tenant_member', column_name: 'note' },
      { role: 'tenant_viewer', column_name: 'note' },
    ]);
    const rules = await sql<{ role: string }>`
      SELECT role FROM zvd_rls_policies WHERE collection = ${TASKS}`.execute(db);
    expect(rules.rows).toEqual([{ role: 'tenant_member' }]);

    // Settled: nothing owed, so a firm's activate loads it.
    expect((await post('disable')).status).toBe(200);
    expect((await post('activate')).status).toBe(200);
  }, 60_000);

  it('what an administrator removed or changed of its rules stays so at the next load', async () => {
    await reset();
    const perm = (role: string) => ({ role, column: 'title', read: true, write: false });
    const ownerOnly = (role: string) => ({ role, field: 'created_by', op: 'eq', value: 'user_id' });
    const min = { field: 'title', rule: 'minLength', config: { value: 2 }, message: 'short' };
    const max = { field: 'title', rule: 'maxLength', config: { value: 9 }, message: 'long' };
    const group = {
      name: 'g',
      field: 'title',
      logic: 'OR',
      rules: [
        { rule: min.rule, config: min.config },
        { rule: max.rule, config: max.config },
      ],
    };
    const file = {
      fields: [text('title')],
      rowRules: [ownerOnly('removed'), ownerOnly('disabled'), ownerOnly('kept')],
      columnPermissions: [perm('removed'), perm('changed'), perm('kept')],
      validation: [min, max],
      validationGroups: [group],
    };
    await ship({ [TASKS]: file });
    expect((await post('enable')).status).toBe(200);

    const rules = async () =>
      (
        await sql<{ id: string; role: string; is_enabled: boolean; o: string | null }>`
          SELECT id, role, is_enabled, owner_extension AS o FROM zvd_rls_policies
           WHERE collection = ${TASKS} ORDER BY role, owner_extension NULLS LAST`.execute(db)
      ).rows;
    const perms = async () =>
      (
        await sql<{ id: string; role: string; can_read: boolean; o: string | null }>`
          SELECT id, role, can_read, owner_extension AS o FROM zvd_column_permissions
           WHERE collection_name = ${TASKS} ORDER BY role`.execute(db)
      ).rows;
    const checks = async () =>
      (
        await sql<{ id: string; rule_type: string }>`
          SELECT id, rule_type FROM zv_validation_rules WHERE collection = ${TASKS}`.execute(db)
      ).rows;
    const ids = Object.fromEntries((await rules()).map((r) => [r.role, r.id]));
    const permIds = Object.fromEntries((await perms()).map((r) => [r.role, r.id]));
    expect((await rules()).every((r) => r.o === NAME)).toBe(true);

    // Migration 173 marks the same rows on an instance that had none marked, and
    // of two equal row rules the extension's, which is the older.
    for (const t of ['zvd_rls_policies', 'zvd_column_permissions', 'zv_validation_rules']) {
      await sql`UPDATE ${sql.id(t)} SET owner_extension = NULL`.execute(db);
    }
    await sql`UPDATE zvd_validation_rule_groups SET owner_extension = NULL`.execute(db);
    const twin = await call('POST', '/api/admin/rls', {
      collection: TASKS,
      role: 'kept',
      filter_field: 'created_by',
      filter_value_source: 'user_id',
    });
    expect(twin.status).toBe(201);
    const up = readFileSync(
      join(import.meta.dir, '../../db/migrations/sql/173_rule_owner_extension.sql'),
      'utf8',
    ).split('-- DOWN')[0];
    for (const stmt of splitSqlStatements(up)) await sql.raw(stmt).execute(db);
    expect((await rules()).map((r) => [r.role, r.o])).toEqual([
      ['disabled', NAME],
      ['kept', NAME],
      ['kept', null],
      ['removed', NAME],
    ]);
    expect((await perms()).every((r) => r.o === NAME)).toBe(true);
    const marked = await sql<{ n: number }>`
      SELECT (SELECT count(*) FROM zv_validation_rules
               WHERE collection = ${TASKS} AND owner_extension = ${NAME})::int
           + (SELECT count(*) FROM zvd_validation_rule_groups
               WHERE collection = ${TASKS} AND owner_extension = ${NAME})::int AS n`.execute(db);
    expect(marked.rows[0]?.n).toBe(3);
    await call('DELETE', `/api/admin/rls/${(await rules()).find((r) => r.o === null)?.id}`);

    expect((await call('DELETE', `/api/admin/rls/${ids.removed}`)).status).toBe(200);
    expect(
      (await call('PATCH', `/api/admin/rls/${ids.disabled}`, { is_enabled: false })).status,
    ).toBe(200);
    expect((await call('DELETE', `/api/admin/column-permissions/${permIds.removed}`)).status).toBe(
      200,
    );
    expect(
      (
        await call('PUT', `/api/admin/column-permissions/${permIds.changed}`, {
          can_read: false,
        })
      ).status,
    ).toBe(200);
    await sql`DELETE FROM zv_validation_rules
               WHERE collection = ${TASKS} AND rule_type = 'maxLength'`.execute(db);

    const settled = async () => {
      expect((await rules()).map((r) => [r.role, r.is_enabled, r.o])).toEqual([
        ['disabled', false, null],
        ['kept', true, NAME],
      ]);
      expect((await perms()).map((r) => [r.role, r.can_read, r.o])).toEqual([
        ['changed', false, null],
        ['kept', true, NAME],
      ]);
      expect((await checks()).map((r) => r.rule_type)).toEqual(['minLength']);
    };
    // Nothing is owed, so a firm's activate loads it too.
    expect((await post('disable')).status).toBe(200);
    expect(`${(await post('activate')).status} ${(await lastLoadError()) ?? ''}`).toBe('200 ');
    await settled();
    // A load that migrates, twice: what it remembers is not forgotten by the first.
    for (const more of ['a', 'b']) {
      await extensionLoader.unload(NAME);
      await ship({ [TASKS]: { ...file, description: more } });
      expect(`${(await post('enable')).status} ${(await lastLoadError()) ?? ''}`).toBe('200 ');
      await settled();
    }
  }, 60_000);

  it("an administrator's rule equal to a declared one is not the extension's to delete", async () => {
    await reset();
    const perm = { role: 'tenant_member', column: 'title', read: true, write: false };
    const rule = { role: 'member', field: 'created_by', op: 'eq', value: 'user_id' };
    await ship({ [TASKS]: { fields: [text('title')] } });
    expect((await post('enable')).status).toBe(200);
    expect(
      (
        await call('POST', '/api/admin/rls', {
          collection: TASKS,
          role: rule.role,
          filter_field: rule.field,
          filter_op: rule.op,
          filter_value_source: rule.value,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call('POST', '/api/admin/column-permissions', {
          collection_name: TASKS,
          column_name: perm.column,
          role: perm.role,
          can_read: true,
          can_write: false,
        })
      ).status,
    ).toBe(201);
    const held = async () =>
      (
        await sql<{ o: string | null }>`
          SELECT owner_extension AS o FROM zvd_rls_policies WHERE collection = ${TASKS}
          UNION ALL
          SELECT owner_extension FROM zvd_column_permissions WHERE collection_name = ${TASKS}`.execute(
          db,
        )
      ).rows.map((r) => r.o);

    // Declared by one version, dropped by the next.
    for (const more of [{ rowRules: [rule], columnPermissions: [perm] }, {}]) {
      await extensionLoader.unload(NAME);
      await ship({ [TASKS]: { fields: [text('title')], ...more } });
      expect(`${(await post('enable')).status} ${(await lastLoadError()) ?? ''}`).toBe('200 ');
      expect(await held()).toEqual([null, null]);
    }
  }, 60_000);

  it('an extension gives itself no field permit, and an update keeps the one an administrator gave', async () => {
    await reset();
    const link = { name: 'note', type: 'm2o', options: { related_collection: NOTES } };
    const relation = { name: `${TASKS}_note`, type: 'm2o', field: 'note', target: NOTES };
    const files = (task: Record<string, unknown>) => ({
      [NOTES]: [text('title')],
      [TASKS]: { fields: [text('title'), link], relations: [relation], ...task },
    });
    const permit = { field: 'note', permit: 'link_unreadable' };
    const permits = async () =>
      (
        await sql`SELECT field_name AS field, permit FROM zv_field_permits
                   WHERE collection_name = ${TASKS}`.execute(db)
      ).rows;

    await ship(files({ fieldPermits: [permit] }));
    expect((await post('enable')).status).toBe(422);
    expect(await lastLoadError()).toMatch(/fieldPermits is the instance administrator's/);
    expect(await DDLManager.tableExists(db, TASKS)).toBe(false);

    await ship(files({}));
    expect((await post('enable')).status).toBe(200);
    const given = await call('POST', '/api/admin/field-permits', {
      collection_name: TASKS,
      field_name: 'note',
      permit: 'link_unreadable',
    });
    expect(given.status, await given.clone().text()).toBe(201);
    await extensionLoader.unload(NAME);
    await ship(files({ displayName: 'Next version' }));
    expect((await post('enable')).status).toBe(200);
    expect(await permits()).toEqual([permit]);
  }, 60_000);

  it('an extension declares only the owner-only row rule; it binds, and a new version replaces it', async () => {
    await reset();
    const ownerOnly = (role: string) => ({ role, field: 'created_by', op: 'eq', value: 'user_id' });
    const file = (rule: Record<string, string>) => ({
      [TASKS]: { fields: [text('title')], rowRules: [rule] },
    });
    const rules = async () =>
      (
        await sql`SELECT role, filter_field, filter_op, filter_value_source
                    FROM zvd_rls_policies WHERE collection = ${TASKS}`.execute(db)
      ).rows;

    // Every other form is the operator's (ADR 0016): refused at load, nothing created.
    for (const bad of [
      { ...ownerOnly('member'), op: 'neq' },
      { ...ownerOnly('member'), field: 'title' },
      { ...ownerOnly('member'), value: 'static:x' },
    ]) {
      await ship(file(bad));
      expect((await post('enable')).status).toBe(422);
      expect(await lastLoadError()).toMatch(/only the owner-only row rule created_by eq user_id/);
      expect(await DDLManager.tableExists(db, TASKS)).toBe(false);
    }

    await ship(file(ownerOnly('member')));
    expect((await post('enable')).status).toBe(200);
    const stored = {
      role: 'member',
      filter_field: 'created_by',
      filter_op: 'eq',
      filter_value_source: 'user_id',
    };
    expect(await rules()).toEqual([stored]);
    // An operator sees it where every row rule is.
    expect(JSON.stringify(await (await call('GET', '/api/admin/rls')).json())).toContain(TASKS);

    const grants = [{ collection: TASKS, actions: ['read', 'create', 'update'] }];
    const a = (await createMemberSession(engine, db, { grants })).cookie;
    const b = (await createMemberSession(engine, db, { grants })).cookie;
    const as = (cookie: string, method: string, path: string, body?: unknown) =>
      engine.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const made = await as(a, 'POST', `/api/data/${TASKS}`, { title: 'mine' });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    const row = `/api/data/${TASKS}/${id}`;
    const listed = async (cookie: string) =>
      JSON.stringify(await (await as(cookie, 'GET', `/api/data/${TASKS}`)).json()).includes('mine');
    const binds = async () => {
      expect(await listed(a)).toBe(true);
      expect(await listed(b)).toBe(false);
      expect((await as(b, 'GET', row)).status).toBe(404);
      expect([403, 404]).toContain((await as(b, 'PATCH', row, { title: 'theirs' })).status);
      expect((await as(a, 'PATCH', row, { title: 'mine 2' })).status).toBe(200);
      await as(a, 'PATCH', row, { title: 'mine' });
    };
    await binds();
    await extensionLoader.unload(NAME);

    // The next version names another role: its rule replaces the old one, no copy left.
    await ship(file(ownerOnly('*')));
    expect((await post('enable')).status).toBe(200);
    expect(await rules()).toEqual([{ ...stored, role: '*' }]);
    await binds();
  }, 60_000);

  it('the removed keys, and an action gated on a collection of somebody else, refuse the load', async () => {
    const gate = (resource: string) => ({
      actions: [{ name: 'go', permission: { resource }, input: {}, writes: [resource] }],
    });
    const studioOnly = { contributes: { engine: false } };
    for (const [more, reason] of [
      [{ sensitiveResources: [TASKS] }, '"sensitiveResources" was removed'],
      [{ resources: [TASKS] }, 'declare the collections'],
      [gate(PLAIN), "which is not one of the extension's collections"],
      // No code to load, and refused all the same.
      [{ ...studioOnly, sensitiveResources: [] }, '"sensitiveResources" was removed'],
    ] as const) {
      await reset(() =>
        DDLManager.createCollection(db, { name: PLAIN, fields: [text('x')] } as never),
      );
      await ship({ [TASKS]: [text('title')] }, more);
      const res = await post('enable');
      expect([res.status, extensionLoader.isActive(NAME)]).toEqual([422, false]);
      expect(await lastLoadError()).toContain(reason);
      // Refused before anything is created or granted for it.
      expect(await owner(TASKS)).toBeUndefined();
      const { rows } = await sql`SELECT 1 FROM zvd_permissions
                                  WHERE v2 = ${PLAIN} AND v3 = 'execute'`.execute(db);
      expect(rows).toEqual([]);
    }
  }, 60_000);

  it('defaultGrants false: no default grant at enable, nor at the boot reconcile', async () => {
    await reset();
    await ship({
      [TASKS]: [text('title')],
      [JOBS]: { fields: [text('state')], defaultGrants: false },
    });
    expect((await post('enable')).status).toBe(200);
    const defaults = async (name: string) =>
      (
        await sql<{ v0: string }>`SELECT DISTINCT v0 FROM zvd_permissions
                                   WHERE ptype = 'p' AND v1 = '*' AND v2 = ${name} ORDER BY v0`.execute(
          db,
        )
      ).rows.map((r) => r.v0);
    expect(await defaults(JOBS)).toEqual([]);
    expect(await defaults(TASKS)).toEqual(['tenant_member', 'tenant_viewer']);
    // A boot: a new process knows nothing withheld until it reads the table.
    setWithheldCollections([]);
    await reconcileDefaultGrants(db, base);
    expect(await defaults(JOBS)).toEqual([]);
    // Planned again with nothing owed: the file's `false` is what the instance holds.
    expect((await post('disable')).status).toBe(200);
    expect((await post('activate')).status).toBe(200);

    // A later version that leaves the key out keeps what the collection was created
    // with: leaving it out is not `true`, and it grants nothing at enable or at boot.
    await ship({ [TASKS]: [text('title')], [JOBS]: [text('state')] });
    expect((await post('disable')).status).toBe(200);
    expect((await post('activate')).status).toBe(200);
    expect(
      (
        await sql<{
          g: boolean;
        }>`SELECT default_grants AS g FROM zvd_collections WHERE name = ${JOBS}`.execute(db)
      ).rows[0]?.g,
    ).toBe(false);
    setWithheldCollections([]);
    await reconcileDefaultGrants(db, base);
    expect(await defaults(JOBS)).toEqual([]);

    // The instance's files withhold a default with roles.json, not with this.
    const own = {
      ...(await exportSchema(db)),
      [`collections/${NOTES}.json`]: JSON.stringify({
        name: NOTES,
        fields: [text('body')],
        defaultGrants: false,
      }),
    };
    await expect(applySchema(db, own, undefined)).rejects.toThrow(/extension collection's setting/);
    expect(await DDLManager.tableExists(db, NOTES)).toBe(false);
  }, 60_000);

  it('defaultGrants withheld by a later version; v1 sensitiveResources stays closed', async () => {
    await reset();
    await ship({ [TASKS]: [text('title')], [JOBS]: [text('state')] });
    expect((await post('enable')).status).toBe(200);
    const withheld = async () =>
      (
        await sql<{ name: string }>`SELECT name FROM zvd_collections
          WHERE owner_extension = ${NAME} AND NOT default_grants ORDER BY name`.execute(db)
      ).rows.map((r) => r.name);
    expect(await withheld()).toEqual([]);
    await ship({
      [TASKS]: [text('title')],
      [JOBS]: { fields: [text('state')], defaultGrants: false },
    });
    expect((await post('disable')).status).toBe(200);
    expect((await post('enable')).status).toBe(200);
    expect(await withheld()).toEqual([JOBS]);

    // The record of an older engine; the next version's manifest no longer has the key.
    await sql`UPDATE zv_extension_registry
                 SET manifest = manifest || ${JSON.stringify({ sensitiveResources: [TASKS] })}::text::jsonb
               WHERE name = ${NAME}`.execute(db);
    await sql`DELETE FROM zvd_permissions WHERE v2 = ${TASKS}`.execute(db);
    setWithheldCollections([]);
    await recordManifest(db, NAME, join(base, NAME));
    expect(await withheld()).toEqual([JOBS, TASKS].sort());
    await reconcileDefaultGrants(db, base);
    const { rows } = await sql`SELECT 1 FROM zvd_permissions WHERE v2 = ${TASKS}`.execute(db);
    expect(rows).toEqual([]);
  }, 60_000);

  it("a permit to link the unreadable goes when the extension's file adds targets", async () => {
    await reset(() =>
      DDLManager.createCollection(db, { name: PLAIN, fields: [text('x')] } as never),
    );
    const about = (...to: string[]) => ({
      ...text('about'),
      type: 'm2a',
      options: { related_collections: to },
    });
    const load = async (...to: string[]) => {
      await ship({ [TASKS]: [text('title'), about(...to)] });
      await post('disable');
      expect((await post('enable')).status).toBe(200);
    };
    const permits = async () =>
      (await sql`SELECT 1 FROM zv_field_permits WHERE collection_name = ${TASKS}`.execute(db)).rows
        .length;
    await load(TASKS, PLAIN);
    await putFieldPermit(db, {
      collection_name: TASKS,
      field_name: 'about',
      permit: 'link_unreadable',
    });
    await load(TASKS);
    expect(await permits()).toBe(1);
    await load(TASKS, PLAIN);
    expect(await permits()).toBe(0);
  }, 60_000);

  it("an operator's prefixed fields on an owned collection; the extension's load leaves them", async () => {
    await reset(() =>
      DDLManager.createCollection(db, { name: PLAIN, fields: [text('x')] } as never),
    );
    await ship({ [TASKS]: [text('title')] });
    expect((await post('enable')).status).toBe(200);
    const status = async (r: Response, want: number, detail?: RegExp) => {
      const body = (await r.json()) as { detail?: string };
      expect([r.status, body.detail]).toEqual([
        want,
        detail ? expect.stringMatching(detail) : body.detail,
      ]);
    };
    const add = (field: Record<string, unknown>) =>
      call('POST', `/api/collections/${TASKS}/fields`, field);

    // Prefixed, and optional: the extension's inserts know none of them. A default does
    // not make a required field safe — the data API demands one on every create.
    await status(await add(text('note')), 422, /must start with "my_"/);
    await status(
      await add({ ...text(`${P}req`), required: true, defaultValue: 'n/a' }),
      422,
      /must be optional/,
    );
    await status(await add({ ...text(`${P}req`), defaultValue: 'n/a' }), 200);
    await status(await add(text(`${P}note`)), 200);
    // An m2o is a field on the owned collection; an o2m into it keys the owned table.
    const rel = await call('POST', '/api/relations', {
      name: `${TASKS}_plain`,
      type: 'm2o',
      source_collection: TASKS,
      source_field: `${P}plain_id`,
      target_collection: PLAIN,
    });
    expect(rel.status).toBe(201);
    await status(
      await call('POST', `/api/collections/${PLAIN}/fields`, {
        name: 'tasks',
        type: 'o2m',
        options: { related_collection: TASKS },
      }),
      409,
      /belongs to extension "hello-ext"/,
    );
    expect(await fields(PLAIN)).toEqual(['x']);

    // The operator's own field changes as the operator likes, and stays the operator's.
    const field = (name: string) => `/api/collections/${TASKS}/fields/${name}`;
    await status(await call('PATCH', field(`${P}note`), { required: true }), 422, /optional/);
    await status(await call('PATCH', field(`${P}note`), { new_name: 'memo' }), 422, /"my_"/);
    await status(await call('PATCH', field(`${P}note`), { new_name: `${P}memo` }), 200);
    await status(await call('PATCH', field('title'), { new_name: `${P}title` }), 409);

    // A member's insert, through the handlers the extension's own writes run.
    const { cookie } = await createMemberSession(engine, db, {
      grants: [{ collection: TASKS, actions: ['read', 'create'] }],
    });
    const created = await engine.request(`/api/data/${TASKS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: 'first' }),
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(await created.json())).toContain(`"${P}req":"n/a"`);
    await extensionLoader.unload(NAME);

    // A new version adds a field, then reorders its own: the operator's stay, after them.
    const mine = [`${P}req`, `${P}memo`, `${P}plain_id`];
    await ship({ [TASKS]: [text('title'), text('due')] });
    expect((await post('enable')).status).toBe(200);
    expect(await fields(TASKS)).toEqual(['title', ...mine, 'due']);
    await extensionLoader.unload(NAME);
    await ship({ [TASKS]: [text('due'), text('title')] });
    expect((await post('enable')).status).toBe(200);
    expect(await fields(TASKS)).toEqual(['due', 'title', ...mine]);
    const relations = await sql<{ n: number }>`SELECT count(*)::int AS n FROM zvd_relations
      WHERE source_collection = ${TASKS} AND source_field = ${`${P}plain_id`}`.execute(db);
    expect(relations.rows[0]?.n).toBe(1);
    // Settled with them in place: nothing owed, so a firm's activate loads it.
    expect((await post('disable')).status).toBe(200);
    expect((await post('activate')).status).toBe(200);

    // The operator drops its own fields.
    await status(await call('DELETE', field(`${P}memo`)), 200);
    await status(await call('DELETE', field(`${P}req`)), 200);
    expect(await fields(TASKS)).toEqual(['due', 'title', `${P}plain_id`]);
    await extensionLoader.unload(NAME);

    // A file that declares an operator's name is refused, and changes nothing.
    await ship({ [TASKS]: [text('due'), text('title'), text(`${P}bad`)] });
    expect((await post('enable')).status).toBe(422);
    expect(await lastLoadError()).toMatch(/my_bad starts with "my_"/);
    expect(await fields(TASKS)).toEqual(['due', 'title', `${P}plain_id`]);
  }, 90_000);
});
