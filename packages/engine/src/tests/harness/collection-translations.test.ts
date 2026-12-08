/**
 * ADR 0073: a collection's and a field's labels carry their translations.
 *
 * The collection API stores `translations` on both levels and returns them as
 * written; the export writes them back so the same files plan nothing; a
 * changed translation is a step with an op on both levels, and leaving a
 * collection's out of the file clears it. A locale that is not BCP 47 language
 * and region, or a choice label for a value the field does not have, is
 * refused with the pointer at it — by the API and by `schema plan`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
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
const NAME = 'i18n_tickets';

const collectionT = { ro: { displayName: 'Tichete', singularName: 'Tichet' } };
const stateT = { ro: { label: 'Stare', values: { open: 'Deschis', done: 'Rezolvat' } } };
const definition = () => ({
  name: NAME,
  displayName: 'Tickets',
  translations: collectionT,
  fields: [
    { name: 'title', type: 'text', translations: { ro: { label: 'Titlu' } } },
    {
      name: 'state',
      type: 'enum',
      options: { values: ['open', 'done'] },
      translations: stateT,
    },
  ],
});

d('collection and field labels carry their translations (ADR 0073)', () => {
  let app: Hono;
  let db: Database;
  let cookie: string;

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const get = async () =>
    ((await (await call('GET', `/api/collections/${NAME}`)).json()) as { collection: any })
      .collection;
  const pull = async () =>
    (
      (await (await call('GET', '/api/admin/schema/export')).json()) as {
        files: Record<string, string>;
      }
    ).files;
  const plan = async (files: Record<string, string>) => {
    const res = await call('POST', '/api/admin/schema/plan', { files });
    const body = (await res.json()) as {
      steps?: { change: string; target: string; action: string; op?: unknown }[];
      detail?: string;
    };
    return body.detail ?? body.steps?.map((s) => `${s.change} ${s.target} ${s.action} ${!!s.op}`);
  };
  const apply = async (files: Record<string, string>) =>
    jobOutcome(app, await call('POST', '/api/admin/schema/apply', { files }), { cookie });
  const pointers = async (res: Response) =>
    ((await res.json()) as { errors?: { pointer: string }[] }).errors?.map((e) => e.pointer);

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    cookie = await createGodSession(app, db);
  });

  afterAll(async () => {
    await dropTestCollection(db, NAME);
  });

  it('refuses a locale that is not BCP 47 and a choice label for no value, pointing at it', async () => {
    const badLocale = await call('POST', '/api/collections', {
      ...definition(),
      translations: { romanian: { displayName: 'Tichete' } },
    });
    expect(badLocale.status).toBe(400);
    expect(await pointers(badLocale)).toContain('/translations/romanian');

    const def = definition();
    def.fields[1].translations = { ro: { label: 'Stare', values: { closed: 'Închis' } } } as never;
    const badValue = await call('POST', '/api/collections', def);
    expect(badValue.status).toBe(400);
    expect(await pointers(badValue)).toContain('/fields/1/translations/ro/values/closed');

    const noChoices = await call('POST', '/api/collections', {
      ...definition(),
      fields: [{ name: 'title', type: 'text', translations: { ro: { values: { a: 'A' } } } }],
    });
    expect(noChoices.status).toBe(400);
    expect(await pointers(noChoices)).toContain('/fields/0/translations/ro/values/a');
  });

  it('stores and returns them on create, and PATCH replaces the collection map', async () => {
    const created = await call('POST', '/api/collections', definition());
    expect(await jobOutcome(app, created, { cookie })).toBe('completed');
    const c = await get();
    expect(c.translations).toEqual(collectionT);
    expect(c.fields.find((f: { name: string }) => f.name === 'state').translations).toEqual(stateT);
    const listed = (
      (await (await call('GET', '/api/collections')).json()) as { collections: any[] }
    ).collections.find((x) => x.name === NAME);
    expect(listed.translations).toEqual(collectionT);
    // The readable-collections list front ends draw from (GET /api/data) carries them too.
    const app_ = (
      (await (await call('GET', '/api/data')).json()) as { collections: any[] }
    ).collections.find((x) => x.name === NAME);
    expect(app_.translations).toEqual(collectionT);
    expect(app_.fields.find((f: { name: string }) => f.name === 'state').translations).toEqual(
      stateT,
    );

    const badPatch = await call('PATCH', `/api/collections/${NAME}`, {
      translations: { ro: { label: 'x' } },
    });
    expect(badPatch.status).toBe(400);
    expect(await pointers(badPatch)).toContain('/translations/ro/label');

    const patched = { ...collectionT, en: { displayName: 'Tickets' } };
    expect(
      (await call('PATCH', `/api/collections/${NAME}`, { translations: patched })).status,
    ).toBe(200);
    expect((await get()).translations).toEqual(patched);
    expect(
      (await call('PATCH', `/api/collections/${NAME}`, { translations: collectionT })).status,
    ).toBe(200);
  }, 60_000);

  it('PATCH of a field replaces its map, checks it, and {} clears it', async () => {
    const path = `/api/collections/${NAME}/fields/state`;
    const stateOf = async () =>
      (await get()).fields.find((f: { name: string }) => f.name === 'state').translations;
    const bad = await call('PATCH', path, { translations: { ro: { values: { closed: 'x' } } } });
    expect(bad.status).toBe(400);
    expect(await pointers(bad)).toContain('/translations/ro/values/closed');
    const next = { en: { label: 'State', values: { open: 'Open' } } };
    expect((await call('PATCH', path, { translations: next })).status).toBe(200);
    expect(await stateOf()).toEqual(next);
    expect((await call('PATCH', path, { translations: {} })).status).toBe(200);
    expect(await stateOf()).toBeUndefined();
    expect((await call('PATCH', path, { translations: stateT })).status).toBe(200);
    expect(await stateOf()).toEqual(stateT);
  }, 60_000);

  it('round-trips through the export; plan and apply change and clear them', async () => {
    const files = await pull();
    const path = `collections/${NAME}.json`;
    const file = JSON.parse(files[path]);
    expect(file.translations).toEqual(collectionT);
    expect(file.fields.find((f: { name: string }) => f.name === 'state').translations).toEqual(
      stateT,
    );
    expect(await plan(files)).toEqual([]);

    // A field's: alterField. A collection's: setCollection.
    const state = file.fields.find((f: { name: string }) => f.name === 'state');
    state.translations = { ro: { label: 'Stare', values: { open: 'Deschis' } } };
    file.translations = { ro: { displayName: 'Tichete' }, 'pt-BR': { displayName: 'Chamados' } };
    const changed = { ...files, [path]: serialize(file) };
    expect(await plan(changed)).toEqual([
      expect.stringMatching(new RegExp(`^~ ${NAME} set translations .*"pt-BR".* true$`)),
      `~ ${NAME} alter field state (translations) true`,
    ]);
    expect(await apply(changed)).toBe('completed');
    const after = await get();
    expect(after.translations).toEqual(file.translations);
    expect(after.fields.find((f: { name: string }) => f.name === 'state').translations).toEqual(
      state.translations,
    );
    expect(await plan(await pull())).toEqual([]);

    // Left out of the file: none, as the export leaves `{}` out.
    delete file.translations;
    delete state.translations;
    const cleared = { ...files, [path]: serialize(file) };
    expect(await apply(cleared)).toBe('completed');
    const none = await get();
    expect(none.translations).toEqual({});
    expect(none.fields.find((f: { name: string }) => f.name === 'state').translations).toBe(
      undefined,
    );
    const exported = JSON.parse((await pull())[path]);
    expect(exported.translations).toBe(undefined);

    // A removed choice keeps no label: refused at plan.
    state.options = { values: ['open'] };
    state.translations = { ro: { values: { done: 'Rezolvat' } } };
    expect(await plan({ ...files, [path]: serialize(file) })).toContain(
      'fields.1.translations.ro.values.done',
    );
  }, 60_000);
});
