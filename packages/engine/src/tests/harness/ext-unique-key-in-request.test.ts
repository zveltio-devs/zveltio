/**
 * An extension cannot build a unique key inside a request it holds open
 * (extension-api v2 entry 8).
 *
 * The engine's routes build a `unique` field's key `CREATE UNIQUE INDEX
 * CONCURRENTLY`, so the table keeps taking writes (DR-37). Inside an open
 * request that build would wait on the request's own transaction, so
 * `ctx.DDLManager.addField` built the key in the column's transaction instead:
 * the table refused reads and writes for the whole scan (about 400 ms per
 * million rows). Building it after the commit is no answer: the field is
 * already published and writable, a duplicate written in between fails the
 * build, and the request that asked has already answered.
 *
 * So the add is refused, 409, before any DDL: no column, no key, no metadata,
 * and the request goes on. `addUniqueKey`, `setFieldKeys` and
 * `setTenantUniqueKey` the same. A field that is not unique is still added in
 * the request.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { announcingDDLManager } from '../../lib/extensions/register.js';
import { runWithTenantTrx } from '../../lib/tenancy/index.js';
import {
  asTenant,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';
const C = `eukr_${Date.now()}`;
const TABLE = `zvd_${C}`;

const text = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  type: 'text',
  required: false,
  unique: false,
  indexed: false,
  ...over,
});

d('a unique key is not built inside an open request', () => {
  let db: Database;

  /** Run `fn` the way an extension's route runs: inside its request's transaction. */
  const inRequest = <T>(fn: (trx: Database) => Promise<T>) =>
    asTenant(db, TENANT, (trx) => runWithTenantTrx(trx, TENANT, () => fn(trx)));

  const hasColumn = async (col: string) =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_attribute
         WHERE attrelid = ${TABLE}::regclass AND attname = ${col} AND NOT attisdropped`.execute(db)
    ).rows[0]!.n === 1;

  const keysOn = async (col: string) =>
    (
      await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM pg_index i
         WHERE i.indrelid = ${TABLE}::regclass AND i.indisunique
           AND pg_get_indexdef(i.indexrelid) LIKE ${`%(tenant_id, ${col})%`}`.execute(db)
    ).rows[0]!.n;

  const fieldNames = async () => {
    DDLManager.invalidateCache(C);
    const def = await DDLManager.getCollection(db, C);
    return (def!.fields as { name: string }[]).map((f) => f.name);
  };

  beforeAll(async () => {
    ({ db } = await getTestApp());
    await DDLManager.createCollection(db, { name: C, fields: [text('label')] } as never);
    await asTenant(db, TENANT, (trx) =>
      sql`INSERT INTO ${sql.id(TABLE)} (label) SELECT 'r' || g FROM generate_series(1, 500) g`.execute(
        trx,
      ),
    );
  }, 60_000);

  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  it('addField with `unique` is refused 409, nothing is left, and the request goes on', async () => {
    const after = await inRequest(async (trx) => {
      const err = await announcingDDLManager.addField(db, C, text('code', { unique: true })).then(
        () => null,
        (e: { status?: number; code?: string }) => e,
      );
      // Still usable: the refusal touched nothing in the request's transaction.
      const n = await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.id(TABLE)}`.execute(
        trx,
      );
      return { err, rows: n.rows[0]!.n };
    });
    expect(after.err, 'the unique field was added inside the request').toMatchObject({
      status: 409,
      code: 'unique_key_in_request',
    });
    expect(after.rows).toBe(500);
    expect(await hasColumn('code')).toBe(false);
    expect(await keysOn('code')).toBe(0);
    expect(await fieldNames()).not.toContain('code');
  }, 30_000);

  it('addUniqueKey on an existing column is refused the same way', async () => {
    const err = await inRequest(() =>
      announcingDDLManager.addUniqueKey(db, TABLE, text('label', { unique: true }) as never).then(
        () => null,
        (e: { status?: number; code?: string }) => e,
      ),
    );
    expect(err).toMatchObject({ status: 409, code: 'unique_key_in_request' });
    expect(await keysOn('label')).toBe(0);
  }, 30_000);

  it('setFieldKeys and setTenantUniqueKey too, without aborting the request', async () => {
    // They built CONCURRENTLY on the handle given: in the request's transaction
    // that is 25001, and the request's every later statement 25P02.
    const calls = [
      (trx: Database) =>
        announcingDDLManager.setFieldKeys(trx, C, text('label', { unique: true }) as never, [
          'unique',
        ]),
      (trx: Database) => announcingDDLManager.setTenantUniqueKey(trx, TABLE, ['label'], true),
    ];
    for (const call of calls) {
      const seen = await inRequest(async (trx) => ({
        err: await call(trx).then(
          () => null,
          (e: { status?: number; code?: string }) => e,
        ),
        after: await sql`SELECT 1`.execute(trx).then(
          () => 'ok',
          (e: { errno?: string }) => String(e.errno),
        ),
      }));
      expect(seen.err).toMatchObject({ status: 409, code: 'unique_key_in_request' });
      expect(seen.after).toBe('ok');
    }
    expect(await keysOn('label')).toBe(0);
  }, 30_000);

  it('a field that is not unique is still added in the request', async () => {
    await inRequest(() => announcingDDLManager.addField(db, C, text('note')));
    expect(await hasColumn('note')).toBe(true);
    expect(await fieldNames()).toContain('note');
  }, 30_000);

  it('outside a request the same unique field is added, its key built', async () => {
    await announcingDDLManager.addField(db, C, text('code', { unique: true }));
    expect(await keysOn('code')).toBe(1);
    expect(await fieldNames()).toContain('code');
  }, 30_000);
});
