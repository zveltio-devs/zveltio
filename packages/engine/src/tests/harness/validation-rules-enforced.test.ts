/**
 * Administrator-authored validation rules actually reject writes.
 *
 * `zv_validation_rules` had a management UI, an extension, a table and a rule
 * engine, and nothing ever called `validateRecord` — it had zero non-test
 * callers. An admin could write a rule, see it listed as active, and it did
 * nothing. A feature that silently does not run is worse than one that is
 * absent: the absent one does not tell you it is protecting you.
 *
 * `processInput` applies them now, which is the single point the API handlers,
 * import and sync all go through. These cases drive the HTTP create path only;
 * they cover import and sync just as far as those keep calling `processInput`.
 * The fail-closed branch is pinned in `unit/write-pipeline-validation-refuses`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { invalidateRulesCache } from '../../lib/validation-engine.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();
const COLLECTION = `hvalrule_${STAMP}`;

d('validation rules are enforced on writes', () => {
  let app: Hono;
  let db: Database;
  let cookie = '';

  const create = (body: unknown) =>
    app.request(`/api/data/${COLLECTION}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [
        { name: 'title', type: 'text', required: false, unique: false, indexed: false },
        { name: 'score', type: 'number', required: false, unique: false, indexed: false },
        { name: 'price', type: 'money', required: false, unique: false, indexed: false },
        { name: 'link', type: 'url', required: false, unique: false, indexed: false },
      ],
    } as never);

    // "score must be at most 100", the kind of thing the UI is for.
    await sql`
      INSERT INTO zv_validation_rules
        (collection, field_name, rule_type, rule_config, error_message, is_active)
      VALUES (${COLLECTION}, 'score', 'max',
              ${JSON.stringify({ value: 100 })}::jsonb,
              'Score must be 100 or less', TRUE)
    `.execute(db);
  });

  afterAll(async () => {
    if (!db) return;
    await sql`DELETE FROM zv_validation_rules WHERE collection = ${COLLECTION}`
      .execute(db)
      .catch(() => {});
    await sql
      .raw(`DROP TABLE IF EXISTS "zvd_${COLLECTION}" CASCADE`)
      .execute(db)
      .catch(() => {});
    await db
      .deleteFrom('zvd_collections')
      .where('name', '=', COLLECTION)
      .execute()
      .catch(() => {});
  });

  it('accepts a value the rule allows', async () => {
    const res = await create({ title: 'ok', score: 50 });
    expect(res.status).toBe(201);
  });

  it('rejects a value the rule forbids', async () => {
    // This used to return 201 and store 500.
    const res = await create({ title: 'too big', score: 500 });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { detail?: string; errors?: unknown };
    expect(JSON.stringify(body)).toMatch(/100 or less/);
  });

  it('does not write the row it rejected', async () => {
    const rows = (await sql
      .raw(`SELECT title FROM "zvd_${COLLECTION}" WHERE title = 'too big'`)
      .execute(db)) as { rows: unknown[] };
    expect(rows.rows.length).toBe(0);
  });

  // An expression rule is CEL, and CEL does not mix int and double: `value * 2`
  // is a type error on a double. The write path binds `value` by the field's
  // declared type, so on an `integer` field the integer literal is right. If the
  // type stopped reaching the evaluator, every write here would be refused as
  // "cannot be evaluated" instead of passing or failing on the rule.
  it('evaluates a CEL expression rule with the field type', async () => {
    const other = `${COLLECTION}_cel`;
    await DDLManager.createCollection(db, {
      name: other,
      fields: [{ name: 'qty', type: 'integer', required: false, unique: false, indexed: false }],
    } as never);
    const row = await sql<{ id: string }>`
      INSERT INTO zv_validation_rules
        (collection, field_name, rule_type, rule_config, error_message, is_active)
      VALUES (${other}, 'qty', 'nlp', ${JSON.stringify({ expression: 'value * 2 > 10' })}::jsonb,
              'Double the quantity must exceed 10', TRUE)
      RETURNING id
    `.execute(db);
    const post = (qty: number) =>
      app.request(`/api/data/${other}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ qty }),
      });
    try {
      expect((await post(7)).status).toBe(201);
      const refused = await post(3);
      expect(refused.status).toBe(422);
      expect(JSON.stringify(await refused.json())).toMatch(/must exceed 10/);
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE id = ${row.rows[0]!.id}::uuid`
        .execute(db)
        .catch(() => {});
      await sql
        .raw(`DROP TABLE IF EXISTS "zvd_${other}" CASCADE`)
        .execute(db)
        .catch(() => {});
      await db
        .deleteFrom('zvd_collections')
        .where('name', '=', other)
        .execute()
        .catch(() => {});
    }
  });

  it('ignores a rule that is not active', async () => {
    // What migration 027 relies on: it disables every rule that predates
    // enforcement so an upgrade does not start rejecting writes that have been
    // succeeding for months against rules nobody ever saw run.
    //
    // A NEW collection, because rules are cached for 60s per collection —
    // flipping `is_active` on the rule above would be read from the cache and
    // this test would pass without proving anything.
    const other = `${COLLECTION}_off`;
    await DDLManager.createCollection(db, {
      name: other,
      fields: [{ name: 'score', type: 'number', required: false, unique: false, indexed: false }],
    } as never);
    const row = await sql<{ id: string }>`
      INSERT INTO zv_validation_rules
        (collection, field_name, rule_type, rule_config, error_message, is_active)
      VALUES (${other}, 'score', 'max', ${JSON.stringify({ value: 100 })}::jsonb,
              'Score must be 100 or less', FALSE)
      RETURNING id
    `.execute(db);

    const res = await app.request(`/api/data/${other}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ score: 500 }),
    });
    // 500 breaks the rule; the rule is off, so the write stands.
    expect(res.status).toBe(201);

    await sql`DELETE FROM zv_validation_rules WHERE id = ${row.rows[0]!.id}::uuid`
      .execute(db)
      .catch(() => {});
    await sql
      .raw(`DROP TABLE IF EXISTS "zvd_${other}" CASCADE`)
      .execute(db)
      .catch(() => {});
    await db
      .deleteFrom('zvd_collections')
      .where('name', '=', other)
      .execute()
      .catch(() => {});
  });

  it('refuses a write to a field whose rule cannot be evaluated, and only that field', async () => {
    // A rule type nobody implemented used to validate nothing, while staying
    // listed as active. New collection for the same cache reason as above.
    const other = `${COLLECTION}_bad`;
    await DDLManager.createCollection(db, {
      name: other,
      fields: [
        { name: 'isbn', type: 'text', required: false, unique: false, indexed: false },
        { name: 'title', type: 'text', required: false, unique: false, indexed: false },
      ],
    } as never);
    const row = await sql<{ id: string }>`
      INSERT INTO zv_validation_rules
        (collection, field_name, rule_type, rule_config, error_message, is_active)
      VALUES (${other}, 'isbn', 'isbn13', '{}'::jsonb, 'Not an ISBN', TRUE)
      RETURNING id
    `.execute(db);
    const post = (body: unknown) =>
      app.request(`/api/data/${other}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify(body),
      });

    try {
      const refused = await post({ isbn: '978-3-16-148410-0' });
      expect(refused.status).toBe(422);
      expect(((await refused.json()) as { errors: unknown[] }).errors).toEqual([
        {
          pointer: '/isbn',
          detail: expect.stringMatching(/^a validation rule .*cannot be evaluated/),
        },
      ]);
      // A write that does not touch the field is not held hostage by it.
      expect((await post({ title: 'no isbn' })).status).toBe(201);
    } finally {
      await sql`DELETE FROM zv_validation_rules WHERE id = ${row.rows[0]!.id}::uuid`
        .execute(db)
        .catch(() => {});
      await sql
        .raw(`DROP TABLE IF EXISTS "zvd_${other}" CASCADE`)
        .execute(db)
        .catch(() => {});
      await db
        .deleteFrom('zvd_collections')
        .where('name', '=', other)
        .execute()
        .catch(() => {});
    }
  });

  it('judges a number sent as text, however long', async () => {
    for (const score of ['9007199254740993', '100.0000000000000001e', '101']) {
      expect((await create({ title: 'text', score })).status, score).toBe(422);
    }
    expect((await create({ title: 'text', score: '99.12345678901234567' })).status).toBe(201);
  });

  it('judges a money amount, as text or as a number', async () => {
    await sql`INSERT INTO zv_validation_rules
        (collection, field_name, rule_type, rule_config, error_message, is_active)
      VALUES (${COLLECTION}, 'price', 'range', '{"min":1,"max":50}'::jsonb, 'Price out of range', TRUE)`.execute(
      db,
    );
    invalidateRulesCache(COLLECTION);
    for (const price of ['50.01', 0.5, '$1,234.50', '-12']) {
      const res = await create({ title: 'money', price });
      expect(res.status, String(price)).toBe(422);
      expect(await res.text()).toContain('Price out of range');
    }
    for (const price of ['12.50', 12.5, '$50.00']) {
      expect((await create({ title: 'money', price })).status, String(price)).toBe(201);
    }
  });

  it('a url field takes no address that is a script', async () => {
    for (const link of ['javascript:alert(1)', ' JaVa\tScript:alert(1)', 'data:text/html,x']) {
      expect((await create({ title: 'link', link })).status, link).toBe(422);
    }
    for (const link of ['https://example.com/a', 'mailto:a@example.com']) {
      expect((await create({ title: 'link', link })).status, link).toBe(201);
    }
  });
});
