/**
 * A record write takes the collection's masking view before its table, as a
 * reader and a field change do. The write took the table, and the view only at
 * the read behind it: a field change that had dropped the view then waited for
 * the table while the write waited for the view, and Postgres refused one of
 * the two ("deadlock detected": 400 for the field, 409 for the write).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import { dynamicInsert, dynamicUpdate } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import { dropMaskView, sealColumns, storedFields } from '../../lib/data/sealed-columns.js';
import { asTenant, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const TENANT = '00000000-0000-0000-0000-000000000001';
const COLLECTION = `hlock_${Date.now()}`;
const TABLE = `zvd_${COLLECTION}`;

d('a record write while a field changes', () => {
  let db: Database;
  let id = '';

  beforeAll(async () => {
    ({ db } = await getTestApp());
    await DDLManager.createCollection(db, {
      name: COLLECTION,
      fields: [{ name: 'title', type: 'text', required: false, unique: false, indexed: false }],
    } as never);
    id = (await asTenant(db, TENANT, (trx) => dynamicInsert(trx, TABLE, { title: 'a' }))).id;
  });

  afterAll(async () => {
    await DDLManager.dropCollection(db, COLLECTION).catch(() => {});
  });

  const writes: Array<[string, (trx: Database) => Promise<unknown>]> = [
    ['create', (trx) => dynamicInsert(trx, TABLE, { title: 'b' })],
    ['update', (trx) => dynamicUpdate(trx, TABLE, id, { title: 'c' })],
  ];
  for (const [name, write] of writes) {
    it(`${name}: waits for the view and holds no lock on the table`, async () => {
      let written: Promise<unknown> | undefined;
      await db.transaction().execute(async (change: Database) => {
        const view = `zvv_${COLLECTION}`;
        const oid = (
          await sql<{ o: string }>`SELECT ${`public.${view}`}::regclass::oid::text AS o`.execute(
            change,
          )
        ).rows[0]!.o;
        await dropMaskView(change, TABLE);
        written = asTenant(db, TENANT, write);
        written.catch(() => {});
        const waiting = async () =>
          (
            await sql`SELECT 1 FROM pg_locks WHERE relation = ${oid}::oid AND NOT granted`.execute(
              db,
            )
          ).rows.length;
        for (let i = 0; i < 100 && !(await waiting()); i++) await Bun.sleep(20);
        expect(await waiting()).toBe(1);
        await sql`SET LOCAL lock_timeout = '300ms'`.execute(change);
        await sql`LOCK TABLE ${sql.id(TABLE)} IN ACCESS EXCLUSIVE MODE`.execute(change);
        await sealColumns(change, COLLECTION, await storedFields(change, COLLECTION));
      });
      expect(await written).toMatchObject({ title: name === 'create' ? 'b' : 'c' });
    });
  }
});
