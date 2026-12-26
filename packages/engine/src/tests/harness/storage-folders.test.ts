/**
 * Renaming, moving and deleting a storage folder (`changeFolder`, `removeFolder`),
 * and moving and renaming a file (`changeFile`).
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import type { Database } from '../../db/index.js';
import { DEFAULT_TENANT_ID } from '../../lib/route-db.js';
import {
  asDefaultTenant,
  asTenant,
  createGodSession,
  createMemberSession,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const OTHER_TENANT = '00000000-0000-0000-0000-0000000000ff';

type Folder = { id: string; name: string; parent_id: string | null };

d('storage folders (in-process)', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let ana = '';
  let dan = '';
  let danId = '';
  let foreign = '';
  const made: string[] = [];
  const files: string[] = [];

  const call = (cookie: string, method: string, path = '', body?: unknown) =>
    app.request(`/api/storage/folders${path}`, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const make = async (cookie: string, name: string, parent_id: string | null = null) => {
    const res = await call(cookie, 'POST', '', { name, parent_id });
    expect(res.status).toBe(201);
    const { folder } = (await res.json()) as { folder: Folder };
    made.push(folder.id);
    return folder.id;
  };
  const folders = async () => {
    const { folders } = (await (await call(god, 'GET')).json()) as { folders: Folder[] };
    return new Map(folders.map((f) => [f.id, f]));
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    ({ cookie: ana } = await createMemberSession(app, db));
    ({ cookie: dan, userId: danId } = await createMemberSession(app, db));
    foreign = await asTenant(db, OTHER_TENANT, async (trx) => {
      const row = await trx
        .insertInto('zv_media_folders')
        .values({ name: 'theirs', tenant_id: OTHER_TENANT })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await asDefaultTenant(db, async (trx) => {
      if (files.length) await trx.deleteFrom('zv_media_files').where('id', 'in', files).execute();
      if (made.length) await trx.deleteFrom('zv_media_folders').where('id', 'in', made).execute();
    });
    await asTenant(db, OTHER_TENANT, (trx) =>
      trx.deleteFrom('zv_media_folders').where('id', '=', foreign).execute(),
    );
  });

  it('its maker and an administrator rename it, a colleague does not', async () => {
    const id = await make(ana, 'Contracts');
    const res = await call(ana, 'PATCH', `/${id}`, { name: ' Signed ' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { folder: Folder }).folder.name).toBe('Signed');
    expect((await call(dan, 'PATCH', `/${id}`, { name: 'Mine' })).status).toBe(403);
    expect((await call(dan, 'DELETE', `/${id}`)).status).toBe(403);
    expect((await call(god, 'PATCH', `/${id}`, { name: 'Archive' })).status).toBe(200);
    expect((await folders()).get(id)?.name).toBe('Archive');
  });

  it('refuses a name that is no name', async () => {
    const id = await make(ana, 'Kept');
    for (const name of [undefined, '', '  ', 5, { a: 1 }, 'x'.repeat(256)]) {
      expect((await call(ana, 'PATCH', `/${id}`, { name })).status).toBe(400);
      expect((await call(ana, 'POST', '', { name })).status).toBe(400);
    }
    expect((await folders()).get(id)?.name).toBe('Kept');
  });

  it('moves with all it holds, but never into itself', async () => {
    const a = await make(ana, 'A');
    const b = await make(ana, 'B', a);
    const c = await make(ana, 'C', b);
    const other = await make(dan, 'Other');
    const parents = async () => {
      const all = await folders();
      return [a, b, c].map((id) => all.get(id)?.parent_id);
    };
    expect((await call(ana, 'PATCH', `/${b}`, { parent_id: other, name: 'B2' })).status).toBe(200);
    expect(await parents()).toEqual([null, other, b]);
    expect((await folders()).get(b)?.name).toBe('B2');
    expect((await call(ana, 'PATCH', `/${b}`, { parent_id: null })).status).toBe(200);
    expect(await parents()).toEqual([null, null, b]);

    for (const parent_id of [b, c]) {
      expect((await call(ana, 'PATCH', `/${b}`, { parent_id })).status).toBe(409);
    }
    for (const parent_id of [foreign, crypto.randomUUID(), 'nope', '']) {
      expect((await call(ana, 'PATCH', `/${b}`, { parent_id })).status).toBe(404);
    }
    for (const body of [{ parent_id: 5 }, { parent_id: a, name: '' }, {}, null]) {
      expect((await call(ana, 'PATCH', `/${b}`, body)).status).toBe(400);
    }
    expect((await call(dan, 'PATCH', `/${b}`, { parent_id: other })).status).toBe(403);
    expect(await parents()).toEqual([null, null, b]);
  });

  it('two moves at once never leave two folders inside one another', async () => {
    const one = await make(ana, 'One');
    const two = await make(ana, 'Two');
    for (let round = 0; round < 5; round++) {
      const answers = await Promise.all([
        call(ana, 'PATCH', `/${one}`, { parent_id: two }),
        call(ana, 'PATCH', `/${two}`, { parent_id: one }),
      ]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
      for (const id of [one, two]) await call(ana, 'PATCH', `/${id}`, { parent_id: null });
    }
  });

  it('deletes the folder and nothing in it, a private file of a colleague included', async () => {
    const top = await make(ana, 'Top');
    const id = await make(ana, 'Middle', top);
    const below = await make(dan, 'Below', id);
    const file = await asDefaultTenant(db, (trx) =>
      trx
        .insertInto('zv_media_files')
        .values({
          tenant_id: DEFAULT_TENANT_ID,
          filename: 'private.txt',
          original_name: 'private.txt',
          mimetype: 'text/plain',
          storage_path: `harness/folder-${id}`,
          folder_id: id,
          created_by: danId,
          visibility: 'personal',
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    files.push(file.id);

    expect((await call(ana, 'DELETE', `/${id}`)).status).toBe(200);
    const left = await folders();
    expect(left.has(id)).toBe(false);
    expect(left.has(top)).toBe(true);
    expect(left.get(below)?.parent_id).toBeNull();
    const kept = await asDefaultTenant(db, (trx) =>
      trx
        .selectFrom('zv_media_files')
        .select('folder_id')
        .where('id', '=', file.id)
        .executeTakeFirst(),
    );
    expect(kept).toEqual({ folder_id: null });
  });

  describe('PATCH /api/storage/:id, folder and name', () => {
    let id = '';
    const patch = (cookie: string, body: unknown) =>
      app.request(`/api/storage/${id}`, {
        method: 'PATCH',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const stored = () =>
      asDefaultTenant(db, (trx) =>
        trx
          .selectFrom('zv_media_files')
          .select(['folder_id', 'original_name', 'visibility'])
          .where('id', '=', id)
          .executeTakeFirst(),
      );
    beforeAll(async () => {
      const row = await asDefaultTenant(db, (trx) =>
        trx
          .insertInto('zv_media_files')
          .values({
            tenant_id: DEFAULT_TENANT_ID,
            filename: 'scan.pdf',
            original_name: 'scan.pdf',
            mimetype: 'application/pdf',
            storage_path: `harness/move-${crypto.randomUUID()}`,
            created_by: danId,
            visibility: 'tenant',
          } as never)
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      id = row.id;
      files.push(id);
    });

    it('its uploader moves and renames it, a colleague who reads it does not', async () => {
      const folder = await make(ana, 'Invoices');
      const res = await patch(dan, { folder_id: folder, original_name: ' Invoice 7.pdf ' });
      expect(res.status).toBe(200);
      expect(await stored()).toEqual({
        folder_id: folder,
        original_name: 'Invoice 7.pdf',
        visibility: 'tenant',
      });
      expect((await patch(ana, { folder_id: null })).status).toBe(403);
      expect((await patch(god, { folder_id: null })).status).toBe(200);
      expect((await stored())?.folder_id).toBeNull();
    });

    it("refuses another tenant's folder, another extension and a body that says nothing", async () => {
      const before = await stored();
      for (const folder_id of [foreign, crypto.randomUUID(), 'nope', '']) {
        expect((await patch(dan, { folder_id, visibility: 'personal' })).status).toBe(404);
      }
      for (const body of [
        // The extension decides how the bytes are served.
        { original_name: 'page.svg' },
        { original_name: 'page' },
        { original_name: ' ' },
        { original_name: `${'x'.repeat(255)}.pdf` },
        { folder_id: 5 },
        { folder: null },
        { visibility: 'public' },
        {},
        null,
      ]) {
        expect((await patch(dan, body)).status).toBe(400);
      }
      expect(await stored()).toEqual(before);
    });
  });

  it('answers 404 for a folder of another tenant, none, and an id that is not one', async () => {
    for (const id of [foreign, crypto.randomUUID(), 'nope']) {
      expect((await call(god, 'PATCH', `/${id}`, { name: 'Taken' })).status).toBe(404);
      expect((await call(god, 'DELETE', `/${id}`)).status).toBe(404);
    }
    const theirs = await asTenant(db, OTHER_TENANT, (trx) =>
      trx.selectFrom('zv_media_folders').select('name').where('id', '=', foreign).execute(),
    );
    expect(theirs).toEqual([{ name: 'theirs' }]);
  });
});
