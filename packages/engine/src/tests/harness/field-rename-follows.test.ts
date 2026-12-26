/**
 * What names a field follows its rename: the one-to-many relation over its
 * column, the saved queries, the flows, and the names of its indexes and keys.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import { toJsonb } from '../../lib/jsonb.js';
import {
  asEveryTenant,
  createGodSession,
  dropTestCollection,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;

d('a renamed field (in-process)', () => {
  const orders = `hfrn_o_${Date.now()}`;
  const people = `hfrn_p_${Date.now()}`;
  const table = `zvd_${orders}`;
  let app: Hono;
  let god = '';
  let db: Awaited<ReturnType<typeof getTestApp>>['db'];
  const send = async <T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    status = 200,
  ) => {
    const res = await app.request(path, {
      method,
      headers: { cookie: god, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status).toBe(status);
    return (await res.json()) as T;
  };
  const indexes = async () =>
    (
      await sql<{ name: string; def: string }>`
        SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE tablename = ${table}
      `.execute(db)
    ).rows;

  beforeAll(async () => {
    const t = await getTestApp();
    app = t.app;
    db = t.db;
    god = await createGodSession(app, db);
    const title = { name: 'title', type: 'text' };
    await send('POST', '/api/collections', { name: people, fields: [title] }, 202);
    const code = { name: 'code', type: 'text', unique: true, indexed: true };
    const fields = [code, { name: 'qty', type: 'integer' }];
    await send('POST', '/api/collections', { name: orders, fields }, 202);
    const kids = { source_field: 'orders', target_collection: orders, target_field: 'buyer' };
    const relation = { name: `${orders}_r`, type: 'o2m', source_collection: people, ...kids };
    await send('POST', '/api/relations', relation, 201);
  });
  afterAll(async () => {
    if (!db) return;
    await asEveryTenant(db, sql`DELETE FROM zv_saved_queries WHERE collection = ${orders}`);
    await dropTestCollection(db, orders);
    await dropTestCollection(db, people);
  });

  it('is named so by its relation, its saved queries and its keys', async () => {
    await send('POST', `/api/data/${orders}`, { code: 'a', qty: 2 }, 201);
    const query = await send<{ id: string }>(
      'POST',
      '/api/saved-queries',
      {
        name: 'big',
        collection: orders,
        config: {
          columns: ['qty', 'code'],
          filters: [{ field: 'code', operator: 'equals', value: 'code' }],
          sorts: [{ field: 'code', direction: 'desc' }],
        },
      },
      201,
    );
    const rename = (from: string, new_name: string) =>
      send('PATCH', `/api/collections/${orders}/fields/${from}`, { new_name });
    await rename('code', 'number');
    await rename('buyer', 'customer');

    const { relations } = await send<{ relations: Record<string, string>[] }>(
      'GET',
      '/api/relations',
    );
    expect(relations.find((r) => r.name === `${orders}_r`)?.target_field).toBe('customer');

    // A value that reads like the old name is not one.
    const { rows } = await asEveryTenant(
      db,
      sql<{ config: unknown }>`SELECT config FROM zv_saved_queries WHERE id = ${query.id}`,
    );
    expect(rows[0]?.config).toMatchObject({
      columns: ['qty', 'number'],
      filters: [{ field: 'number', operator: 'equals', value: 'code' }],
      sorts: [{ field: 'number', direction: 'desc' }],
    });
    await send('POST', `/api/saved-queries/${query.id}/run`, {});

    const twice = await send<{ detail: string }>(
      'POST',
      `/api/data/${orders}`,
      { number: 'a' },
      409,
    );
    expect(twice.detail).toContain('number');
    expect((await indexes()).some((i) => /code|buyer/.test(i.name.replace(table, '')))).toBe(false);
  });

  it('is named so by the flows its records start, and by the exports of its collection', async () => {
    const step = (type: string, config: Record<string, unknown>) => ({ name: type, type, config });
    const mk = (name: string, trigger: Record<string, unknown>, steps: unknown[]) =>
      send<{ flow: { id: string } }>('POST', '/api/flows', { name, trigger, steps }, 201);
    const mail = { to: 'a@example.com', subject: 'x {{trigger.record.qty}}', body: 'qty' };
    const started = await mk('started', { type: 'on_create', collection: orders }, [
      step('condition', { expression: 'trigger.record.qty > 1 && trigger.record.number != "qty"' }),
      step('send_email', mail),
    ]);
    const exported = await mk('exported', { type: 'manual' }, [
      step('export_collection', { collection: orders, columns: ['number', 'qty'] }),
      step('send_email', mail),
    ]);
    const failed = { collection: orders, event: 'insert', record: { qty: 3, number: 'qty' } };
    await sql`INSERT INTO zv_flow_dlq (flow_id, payload)
              VALUES (${started.flow.id}::uuid, ${toJsonb(failed)})`.execute(db);
    await send('PATCH', `/api/collections/${orders}/fields/qty`, { new_name: 'pieces' });
    const steps = async (id: string) =>
      (
        await sql<{ config: Record<string, unknown> }>`
          SELECT config FROM zv_flow_steps WHERE flow_id = ${id}::uuid ORDER BY step_order`.execute(
          db,
        )
      ).rows.map((r) => r.config);
    const [condition, sent] = await steps(started.flow.id);
    expect(condition?.expression).toBe(
      'trigger.record.pieces > 1 && trigger.record.number != "qty"',
    );
    expect(sent).toMatchObject({ subject: 'x {{trigger.record.pieces}}', body: 'qty' });
    const [csv, other] = await steps(exported.flow.id);
    expect(csv?.columns).toEqual(['number', 'pieces']);
    // The record of a failed run is what "run again" starts with.
    const waiting = await sql<{ payload: typeof failed }>`
      SELECT payload FROM zv_flow_dlq WHERE flow_id = ${started.flow.id}::uuid`.execute(db);
    expect(waiting.rows[0]?.payload.record as unknown).toEqual({ pieces: 3, number: 'qty' });
    // A manual flow's `trigger.record` is whatever its caller sends.
    expect(other).toMatchObject(mail);
    for (const { flow } of [started, exported]) await send('DELETE', `/api/flows/${flow.id}`);
  });

  it('leaves its old name to another field, indexes included', async () => {
    const field = { name: 'code', type: 'text', unique: true, indexed: true };
    await send('POST', `/api/collections/${orders}/fields`, field);
    const on = (column: string) =>
      indexes().then((all) => all.filter((i) => new RegExp(`\\b${column}\\b`).test(i.def)).length);
    expect(await on('code')).toBe(await on('number'));
  });
});
