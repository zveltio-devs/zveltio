/** 42P01 on a collection's table is "not made yet"; on any other table it is our fault. */
import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { problemOnError } from '../../lib/problem.js';

function answer(message: string) {
  const app = new Hono();
  app.onError(problemOnError);
  app.get('/x', () => {
    throw Object.assign(new Error(message), { errno: '42P01' });
  });
  return app.request('/x');
}

describe('a table that does not exist', () => {
  it('503 for a collection, with or without the schema, in any language', async () => {
    for (const m of [
      'relation "zvd_orders" does not exist',
      'relația "public.zvd_orders" nu există',
    ]) {
      const res = await answer(m);
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe('collection_not_ready');
    }
  });
  it('500 for an engine table', async () => {
    expect((await answer('relation "zv_settings" does not exist')).status).toBe(500);
  });
});
