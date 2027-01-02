/** A boot says how many keys in use read past row rules (`zv_api_keys.rls_bypass`). */
import { describe, expect, it, spyOn } from 'bun:test';
import { sql } from 'kysely';
import { warnRlsBypassKeys } from '../../lib/data/index.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('the boot warning for rls_bypass keys', () => {
  it('counts the active ones, and says nothing when there are none', async () => {
    const { app, db } = await getTestApp();
    const cookie = await createGodSession(app, db);
    const said = async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // On a transaction that turns every other key off, and is undone.
        await db
          .transaction()
          .execute(async (trx) => {
            await sql`UPDATE zv_api_keys SET is_active = (name = 'bypass-warning')`.execute(trx);
            await warnRlsBypassKeys(trx);
            throw new Error('undo');
          })
          .catch((e: Error) => expect(e.message).toBe('undo'));
        return warn.mock.calls.map((c) => String(c[0]));
      } finally {
        warn.mockRestore();
      }
    };
    expect(await said()).toEqual([]);
    const res = await app.request('/api/api-keys', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'bypass-warning',
        scopes: [{ collection: '*', actions: ['read'] }],
        rls_bypass: true,
      }),
    });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    try {
      expect(await said()).toEqual([expect.stringContaining('1 active API key')]);
    } finally {
      await sql`DELETE FROM zv_api_keys WHERE name = 'bypass-warning'`.execute(db);
    }
  });
});
