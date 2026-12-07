/**
 * ADR 0072: every entry of a problem's `errors` array is `{ pointer, detail,
 * code? }`, `pointer` an RFC 6901 JSON Pointer into the request body. Only the
 * envelope hooks are imported, so this file reads the shape a client receives.
 */
import { describe, expect, it } from 'bun:test';
import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { z } from 'zod';
import { problem, problemNormalizer, problemOnError } from '../../lib/problem.js';

function app() {
  const a = new Hono();
  a.onError(problemOnError);
  a.use('/api/*', problemNormalizer());
  const Body = z.strictObject({
    items: z.array(z.object({ qty: z.number() })),
    'a/b~c': z.string().optional(),
  });
  a.post('/api/zod', zValidator('json', Body), (c) => c.json({ ok: true }));
  a.get('/api/strings', (c) => c.json({ errors: ['title: too short'] }, 422));
  a.get('/api/issues', (c) =>
    c.json({ error: 'Invalid', issues: [{ path: ['x', 0], message: 'bad', code: 'custom' }] }, 400),
  );
  a.get('/api/thrown', () => {
    throw problem('invalid_input', 400, 'no', [{ pointer: '/x', detail: 'bad' }]);
  });
  a.get('/api/object', () => {
    throw problem('step_up_required', 403, 'step up', { action: 'config' });
  });
  return a;
}

const json = async (res: Response) => (await res.json()) as { code: string; errors: unknown };

describe('problem errors carry a JSON Pointer', () => {
  it('a zod-rejected body points at the nested field, escaped, and at each unknown key', async () => {
    const res = await app().request('/api/zod', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ qty: 1 }, { qty: 'two' }], 'a/b~c': 7, extra: true }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.code).toBe('validation_failed');
    expect(body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pointer: '/items/1/qty', code: 'invalid_type' }),
        expect.objectContaining({ pointer: '/a~1b~0c', code: 'invalid_type' }),
        { pointer: '/extra', detail: 'unknown field', code: 'unknown_field' },
      ]),
    );
    for (const e of body.errors as { detail: unknown }[]) expect(typeof e.detail).toBe('string');
  });

  it('a legacy string list and a route-sent `issues` list come out in the same shape', async () => {
    expect((await json(await app().request('/api/strings'))).errors).toEqual([
      { pointer: '', detail: 'title: too short' },
    ]);
    expect((await json(await app().request('/api/issues'))).errors).toEqual([
      { pointer: '/x/0', detail: 'bad', code: 'custom' },
    ]);
  });

  it('a thrown problem keeps its pointers; a documented object form passes as it is', async () => {
    expect((await json(await app().request('/api/thrown'))).errors).toEqual([
      { pointer: '/x', detail: 'bad' },
    ]);
    expect((await json(await app().request('/api/object'))).errors).toEqual({ action: 'config' });
  });
});
