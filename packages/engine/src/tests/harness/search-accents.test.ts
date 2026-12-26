/**
 * `?search=` and the text filters do not count accents: "stefan" finds "Ștefan", and the other way
 * round, on the stored search columns and on the ones computed for a caller
 * with a hidden text field. Only a UTF-8 database can normalize; elsewhere the
 * accented term still finds the accented text.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import { foldAccents, foldAccentsSql, ftsCondition } from '../../db/dynamic.js';
import type { Database } from '../../db/index.js';
import { DDLManager } from '../../lib/data/index.js';
import {
  asEveryTenant,
  createGodSession,
  createMemberSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const C = `accents_${String(Date.now()).slice(-7)}`;
const NAMES = ['Ștefan Țepeș', 'Şerban', 'Łukasz Müller', 'Mircea', '한글'];

d('search without accents', () => {
  let app: Hono;
  let db: Database;
  let god = '';
  let utf8 = false;

  const search = async (term: string) => {
    const res = await app.request(`/api/data/${C}?search=${encodeURIComponent(term)}`, {
      headers: { cookie: god },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { records: { name: string }[] }).records.map((r) => r.name);
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    god = await createGodSession(app, db);
    const enc = await sql<{ e: string }>`SELECT getdatabaseencoding() AS e`.execute(db);
    utf8 = enc.rows[0]?.e === 'UTF8';
    await DDLManager.createCollection(db, {
      name: C,
      fields: [
        { name: 'name', type: 'text' },
        { name: 'note', type: 'text' },
      ],
    });
    for (const name of NAMES) {
      const res = await app.request(`/api/data/${C}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: god },
        body: JSON.stringify({ name }),
      });
      expect(res.status).toBe(201);
    }
  });

  afterAll(async () => {
    if (db) await dropTestCollection(db, C);
  });

  it('finds a name typed with or without its accents', async () => {
    expect(await search('Ștefan')).toEqual(['Ștefan Țepeș']);
    expect(await search('Mircea')).toEqual(['Mircea']);
    expect(await search('한글')).toEqual(['한글']);
    if (!utf8) return;
    for (const term of ['stefan', 'tepes stefan', 'ŞTEFAN', 'țep']) {
      expect(await search(term), term).toEqual(['Ștefan Țepeș']);
    }
    expect(await search('șerban')).toEqual(['Şerban']);
    expect(await search('lukasz muller')).toEqual(['Łukasz Müller']);
    // An accent on the term finds a name written without one.
    expect(await search('Mirceă')).toEqual(['Mircea']);
  });

  it('finds it for a caller whose search is worked out per row', async () => {
    const found = async (term: string) =>
      (
        await asEveryTenant(
          db,
          sql<{ name: string }>`SELECT name FROM ${sql.table(`zvd_${C}`)}
            WHERE ${ftsCondition(term, true, ['name'])}`,
        )
      ).rows.map((r) => r.name);
    expect(await found('Ștefan')).toEqual(['Ștefan Țepeș']);
    if (utf8) expect(await found('stefan')).toEqual(['Ștefan Țepeș']);
  });

  it('compares text in a filter the same way', async () => {
    const found = async (op: string, value: string) => {
      const filter = encodeURIComponent(JSON.stringify({ name: { [op]: value } }));
      const res = await app.request(`/api/data/${C}?filter=${filter}`, {
        headers: { cookie: god },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { records: { name: string }[] }).records.map((r) => r.name);
    };
    expect(await found('contains', 'Țepeș')).toEqual(['Ștefan Țepeș']);
    expect(await found('contains', '%')).toEqual([]);
    if (!utf8) return;
    expect(await found('contains', 'tepes')).toEqual(['Ștefan Țepeș']);
    expect(await found('starts_with', 'stefan')).toEqual(['Ștefan Țepeș']);
    expect(await found('ends_with', 'MÜLLER')).toEqual(['Łukasz Müller']);
    expect(await found('ends_with', 'muller')).toEqual(['Łukasz Müller']);
    expect((await found('not_contains', 'serban')).length).toBe(NAMES.length - 1);
    // An exact comparison stays exact.
    expect(await found('eq', 'Stefan Tepes')).toEqual([]);
  });

  it('finds a person by name', async () => {
    await createMemberSession(app, db);
    const name = `Ștefan ${C}`;
    await sql`UPDATE "user" SET name = ${name}
      WHERE id = (SELECT id FROM "user" ORDER BY "createdAt" DESC LIMIT 1)`.execute(db);
    for (const term of utf8 ? [name, `stefan ${C}`] : [name]) {
      const res = await app.request(`/api/users?search=${encodeURIComponent(term)}`, {
        headers: { cookie: god },
      });
      const { users } = (await res.json()) as { users: { name: string }[] };
      expect(
        users.map((u) => u.name),
        term,
      ).toEqual([name]);
    }
  });

  it('folds in Postgres as it does here', async () => {
    if (!utf8) return;
    for (const text of [
      'Ștefan',
      'Łódź',
      'İstanbul ı',
      'Đorđe Ø',
      'Ελλάδα',
      '한글',
      'が',
      'ß',
      '',
    ]) {
      const r = await sql<{ v: string }>`SELECT ${sql.raw(foldAccentsSql('t'))} AS v
        FROM (SELECT ${text}::text AS t) s`.execute(db);
      expect(r.rows[0]?.v, text).toBe(foldAccents(text));
    }
  });
});
