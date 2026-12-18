/**
 * `asEngineRole` queues its window on the transaction it is handed.
 *
 * It used to queue on the request's transaction (the ALS) whatever `db` was. An
 * engine helper handed another transaction then opened its window in the middle
 * of another window on that transaction: that window's statement ran as the
 * engine's login, and the engine's restore left the transaction on the other
 * window's role for every engine statement after it. (Measured with an inline
 * extension's `ctx.adminDb` window, retired by ADR 0062 d4; any window on the
 * transaction shows it.)
 */
import { beforeAll, describe, expect, it } from 'bun:test';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { asEngineRole, queueRoleWindow } from '../../lib/role-window.js';
import { DEFAULT_TENANT_ID, withTenantIsolation } from '../../lib/tenancy/index.js';
import { getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

const gate = () => {
  let open!: () => void;
  const shut = new Promise<void>((r) => {
    open = r;
  });
  return { open, shut };
};
const who = async (on: Database) =>
  (await sql<{ u: string }>`SELECT current_user AS u`.execute(on)).rows[0]!.u;

d('asEngineRole on a transaction other than the request one', () => {
  let db: Database;
  beforeAll(async () => {
    ({ db } = await getTestApp());
  }, 120_000);

  it('waits for the window open on that transaction, and leaves its role as it was', async () => {
    const login = (await sql<{ u: string }>`SELECT session_user AS u`.execute(db)).rows[0]!.u;
    // In a request, on a transaction of its own.
    await withTenantIsolation(DEFAULT_TENANT_ID, () =>
      db.transaction().execute(async (trx) => {
        const extOpened = gate();
        const extGo = gate();
        const engGo = gate();
        // Another role window on `trx`, held open between its SET and its statement.
        const ext = queueRoleWindow(trx, async () => {
          await sql`SELECT set_config('role', 'zveltio_rls', true)`.execute(trx);
          extOpened.open();
          await extGo.shut;
          const u = await who(trx);
          await sql`SELECT set_config('role', 'none', true)`.execute(trx);
          return u;
        });
        await extOpened.shut;
        const eng = asEngineRole(trx, async () => {
          await engGo.shut;
          return who(trx);
        });
        await Bun.sleep(50);
        extGo.open();
        const extUser = await ext;
        engGo.open();
        const engUser = await eng;
        const after = (await sql<{ r: string }>`SELECT current_setting('role') AS r`.execute(trx))
          .rows[0]!.r;
        expect({ extUser, engUser, after }).toEqual({
          extUser: 'zveltio_rls',
          engUser: login,
          after: 'none',
        });
      }),
    );
  });
});
