/**
 * `POST /api/admin/schema/apply` with a collection whose every field comes from
 * its relations — the shape `zveltio adopt schema` writes for a table holding
 * only a foreign key, and for two tables whose only columns point at each
 * other (a cycle). The plan leaves a relation's field out of the create (the
 * relation adds it once both ends exist), so such a create carried no field
 * and was refused: "fields: expected array to have >=1 items".
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { serialize } from '../../lib/schema-artifact/export.js';
import {
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
  jobOutcome,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const A = 'sarel_a';
const B = 'sarel_b';
const EMPTY = 'sarel_empty';

/** A collection file as `adopt schema` writes it: one m2o field and its relation. */
const pointing = (name: string, field: string, target: string) =>
  serialize({
    name,
    fields: [
      {
        name: field,
        type: 'm2o',
        indexed: true,
        options: { related_collection: target },
      },
    ],
    relations: [
      {
        name: `${name}_${field}`,
        type: 'm2o',
        field,
        target,
        targetField: 'id',
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
        metadata: {},
      },
    ],
  });

d('schema apply: a collection whose only field is a relation', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  const call = (route: 'apply' | 'plan', files: unknown) =>
    app.request(`/api/admin/schema/${route}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ files }),
    });

  const pull = async () => {
    const res = await app.request('/api/admin/schema/export', { headers: { cookie } });
    return ((await res.json()) as { files: Record<string, string> }).files;
  };

  const foreignKeys = async (table: string) =>
    (
      await sql<{ column_name: string; target: string }>`
        SELECT kcu.column_name, ccu.table_name AS target
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON kcu.constraint_name = tc.constraint_name AND kcu.table_name = tc.table_name
          JOIN information_schema.constraint_column_usage ccu
            ON ccu.constraint_name = tc.constraint_name
         WHERE tc.table_name = ${table} AND tc.constraint_type = 'FOREIGN KEY'`.execute(db)
    ).rows.map((r) => `${r.column_name} -> ${r.target}`);

  const teardown = async () => {
    await sql`DELETE FROM zvd_relations WHERE source_collection IN (${A}, ${B})`.execute(db);
    for (const c of [A, B, EMPTY]) await dropTestCollection(db, c);
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await teardown();
  });

  afterAll(teardown);

  it('creates two collections whose only fields point at each other', async () => {
    const files = {
      ...(await pull()),
      [`collections/${A}.json`]: pointing(A, 'b_id', B),
      [`collections/${B}.json`]: pointing(B, 'a_id', A),
    };

    const res = await call('apply', files);
    expect(await jobOutcome(app, res.clone(), { cookie })).toBe('completed');
    const { steps } = (await res.json()) as { steps: { target: string; action: string }[] };
    expect(steps.map((s) => `${s.target} ${s.action}`)).toEqual([
      `${A} create collection (1 fields)`,
      `${B} create collection (1 fields)`,
      `${A} add relation ${A}_b_id`,
      `${B} add relation ${B}_a_id`,
    ]);

    expect(await foreignKeys(`zvd_${A}`)).toContain(`b_id -> zvd_${B}`);
    expect(await foreignKeys(`zvd_${B}`)).toContain(`a_id -> zvd_${A}`);
    // The instance now says what the files say.
    const plan = await call('plan', files);
    expect(((await plan.json()) as { steps: unknown[] }).steps).toEqual([]);
  });

  it('still refuses a file that declares no field at all', async () => {
    const files = {
      ...(await pull()),
      [`collections/${EMPTY}.json`]: serialize({ name: EMPTY, fields: [] }),
    };
    const res = await call('apply', files);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail: string }).detail).toBe(
      `${EMPTY} create collection (0 fields): fields: Too small: expected array to have >=1 items`,
    );
    const row = await sql`SELECT 1 FROM zvd_collections WHERE name = ${EMPTY}`.execute(db);
    expect(row.rows).toEqual([]);
  });
});
