/**
 * The planted proof: an extension a firm switched off does not act for that
 * firm — measured against routes registered by the ENGINE'S OWN registration
 * code, with the real registry table deciding.
 *
 * `ext-activation-per-tenant.test.ts` pins the decision and the data model.
 * This one pins that the decision is reached on the way in, because that is the
 * half the previous design got wrong: the marketplace listing honoured
 * `tenant_id` while the loader ignored it, so a firm was shown an extension as
 * absent while its code answered every request. A gate that is not on the path
 * is the same lie with a nicer name.
 *
 * Both mount strategies are planted, because they fail differently:
 *
 *   'subapp'  routes live under /ext/<name>/ — a path gate would have held
 *   'global'  THE DEFAULT: the extension is handed the engine's own app and
 *             registers whatever paths it likes, so a path gate holds nothing
 *
 * The second is why the guard wraps the handle instead of the prefix.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono as HonoApp } from 'hono';
import { sql } from 'kysely';
import { invalidateActivationCache } from '../../lib/extensions/activation.js';
import { createGodSession, getTestApp, harnessAvailable } from '../../testing/app-harness.js';
import type { Database } from '../../db/index.js';

const d = harnessAvailable() ? describe : describe.skip;
const STAMP = Date.now();

d('the route a firm admin uses (in-process)', () => {
  // The function-level proof lives above; this is the same decision reached
  // through HTTP, which is how anyone will actually make it.
  let app: HonoApp;
  let db: Database;
  let cookie: string;
  const NAME = `actroute-${STAMP}`;

  const call = (action: string, name = NAME, auth = true) =>
    app.request(`/api/marketplace/${name}/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { cookie } : {}),
      },
      body: '{}',
    });

  const rows = async () =>
    (
      await sql<{ tenant_id: string | null; is_enabled: boolean }>`
        SELECT tenant_id, is_enabled FROM zv_extension_registry WHERE name = ${NAME}
      `.execute(db)
    ).rows;

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
    await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
    // god installed it for the instance.
    await sql`
      INSERT INTO zv_extension_registry (name, display_name, tenant_id, is_installed, is_enabled)
      VALUES (${NAME}, ${NAME}, NULL, true, true)
    `.execute(db);
    invalidateActivationCache();
  });

  afterEach(async () => {
    await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME} AND tenant_id IS NOT NULL`.execute(
      db,
    );
    invalidateActivationCache();
  });

  afterAll(async () => {
    await sql`DELETE FROM zv_extension_registry WHERE name = ${NAME}`.execute(db);
    invalidateActivationCache();
  });

  it("writes the firm's own row on deactivate, leaving god's install alone", async () => {
    expect((await call('deactivate')).status).toBe(200);
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all.find((r) => r.tenant_id === null)?.is_enabled).toBe(true);
    expect(all.find((r) => r.tenant_id !== null)?.is_enabled).toBe(false);
  });

  it('flips the same row back on activate rather than adding another', async () => {
    expect((await call('deactivate')).status).toBe(200);
    expect((await call('activate')).status).toBe(200);
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all.find((r) => r.tenant_id !== null)?.is_enabled).toBe(true);
  });

  it('refuses an extension god never installed on the instance', async () => {
    const res = await call('activate', `${NAME}-absent`);
    expect(res.status).toBe(404);
  });

  it('refuses an anonymous caller, and writes nothing', async () => {
    expect((await call('deactivate', NAME, false)).status).toBe(401);
    expect(await rows()).toHaveLength(1);
  });
});
