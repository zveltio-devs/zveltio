/**
 * H-13 — unified error envelope. Exercises the real onError + normalizer against
 * an in-process Hono app (Hono's app.request test client), so it's deterministic
 * and needs no live engine. Proves every non-2xx is RFC 9457 problem+json.
 */

import { describe, it, expect } from 'bun:test';
import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Context } from 'hono';
import { z } from 'zod';
import {
  problem,
  problemNormalizer,
  problemNotFound,
  problemOnError,
  PROBLEM_CONTENT_TYPE,
} from '../../lib/problem.js';

function makeApp(): Hono {
  const app = new Hono();
  app.onError(problemOnError);
  app.use('/api/*', problemNormalizer());

  app.get('/api/ok', (c) => c.json({ ok: true }));
  app.get('/api/legacy-403', (c) => c.json({ error: 'nope, denied' }, 403));
  app.get('/api/legacy-404', (c) => c.json({ error: 'missing' }, 404));
  app.get('/api/plain-500', (c) => c.text('kaboom', 500));
  app.get('/api/throw-problem', () => {
    throw problem('tenant.membership_required', 403, 'You are not a member of this tenant.');
  });
  app.get('/api/throw-generic', () => {
    throw new Error('internal secret detail that must not leak');
  });
  app.get('/api/zod', (c) =>
    c.json({ success: false, error: { issues: [{ path: ['name'], message: 'Required' }] } }, 400),
  );
  // The real thing: zod 4 serializes a ZodError as `{ name, message }` only.
  app.get('/api/zod-real', zValidator('query', z.object({ name: z.string() })), (c) =>
    c.json({ ok: true }),
  );
  app.post('/api/body', async (c) => {
    const { name } = await c.req.json();
    return c.json({ name: name.trim() });
  });
  app.get('/api/nul', () => {
    throw Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
      name: 'PostgresError',
      code: 'ERR_POSTGRES_SERVER_ERROR',
      errno: '22021',
    });
  });
  app.notFound(problemNotFound);
  return app;
}

const app = makeApp();
const call = (path: string) => app.request(`http://local${path}`);

function isEnvelope(body: Record<string, unknown>, status: number): void {
  expect(typeof body.type).toBe('string');
  expect(typeof body.title).toBe('string');
  expect(body.status).toBe(status);
  expect(typeof body.code).toBe('string');
  expect(typeof body.traceId).toBe('string');
}

describe("a request no handler could read is the caller's fault", () => {
  const send = async (body: string) => {
    const res = await app.request('http://local/api/body', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it('a body that is not JSON, or is null, answers 400', async () => {
    for (const bad of ['{bad', '', 'null']) {
      const res = await send(bad);
      expect(res.status).toBe(400);
      isEnvelope(res.body, 400);
      expect(res.body.code).toBe('invalid_body');
    }
    expect((await send('{"name":" a "}')).status).toBe(200);
  });

  it('a TypeError over a good body stays a 500', async () => {
    const error = console.error;
    console.error = () => {};
    try {
      expect((await send('{"name":5}')).status).toBe(500);
    } finally {
      console.error = error;
    }
  });

  it('a NUL character answers 400', async () => {
    const res = await call('/api/nul');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_parameter');
  });
});

describe('H-13 error envelope', () => {
  it('2xx responses are left untouched', async () => {
    const res = await call('/api/ok');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).not.toContain('problem+json');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('legacy c.json({error}, 403) is rewrapped into problem+json (code=forbidden)', async () => {
    const res = await call('/api/legacy-403');
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 403);
    expect(body.code).toBe('forbidden');
    expect(body.detail).toBe('nope, denied');
    expect(body.instance).toBe('/api/legacy-403');
  });

  it('legacy 404 is rewrapped (code=not_found)', async () => {
    const res = await call('/api/legacy-404');
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 404);
    expect(body.code).toBe('not_found');
  });

  it('legacy bodies with a detail field are normalized', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/legacy-detail', (c) => c.json({ detail: 'field X is invalid' }, 409));
    const res = await app.request('http://local/api/legacy-detail');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 409);
    expect(body.detail).toBe('field X is invalid');
  });

  it('a body with an error and its reason keeps both', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/why', (c) =>
      c.json({ error: 'This rule cannot be enforced', detail: 'column due is date' }, 400),
    );
    const res = await app.request('http://local/api/why');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 400);
    expect(body.detail).toBe('This rule cannot be enforced: column due is date');
  });

  it('legacy bodies with an explicit code are preserved', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/legacy-code', (c) => c.json({ error: 'nope', code: 'custom_legacy' }, 403));
    const res = await app.request('http://local/api/legacy-code');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 403);
    expect(body.code).toBe('custom_legacy');
  });

  it('a health 503 keeps its report; other statuses and routes are still wrapped', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    const report = { status: 'degraded', checks: { 'ext:x:queue': { ok: false } } };
    app.get('/api/health/deep', (c) => c.json(report, 503));
    app.get('/api/health/deep/denied', (c) => c.json({ error: 'Forbidden' }, 403));
    app.get('/api/healthy-ish', (c) => c.json(report, 503));
    const deep = await app.request('http://local/api/health/deep');
    expect(deep.status).toBe(503);
    expect(await deep.json()).toEqual(report);
    isEnvelope(
      (await (await app.request('http://local/api/health/deep/denied')).json()) as Record<
        string,
        unknown
      >,
      403,
    );
    isEnvelope(
      (await (await app.request('http://local/api/healthy-ish')).json()) as Record<string, unknown>,
      503,
    );
  });

  it('malformed JSON bodies fall back to the raw text snippet', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/bad-json', (c) => c.body('{ not json', 400));
    const res = await app.request('http://local/api/bad-json');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 400);
    expect(body.detail).toBe('{ not json');
  });

  it('legacy bodies with a message field are normalized', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/legacy-msg', (c) => c.json({ message: 'bad input' }, 422));
    const res = await app.request('http://local/api/legacy-msg');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 422);
    expect(body.detail).toBe('bad input');
    expect(body.code).toBe('validation_failed');
  });

  it('a slug + message body keeps the message in errors', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/slug-msg', (c) =>
      c.json({ error: 'unique_violation', message: 'Field "sku" must be unique.' }, 409),
    );
    const body = (await (await app.request('http://local/api/slug-msg')).json()) as Record<
      string,
      unknown
    >;
    expect(body.detail).toBe('unique_violation');
    expect(body.errors).toEqual([{ pointer: '', detail: 'Field "sku" must be unique.' }]);
  });

  it('a plain non-JSON 500 body is still rewrapped', async () => {
    const res = await call('/api/plain-500');
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 500);
    expect(body.code).toBe('internal_error');
  });

  it('thrown problem() carries the rich, stable code', async () => {
    const res = await call('/api/throw-problem');
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 403);
    expect(body.code).toBe('tenant.membership_required');
    expect(body.detail).toBe('You are not a member of this tenant.');
  });

  it('an unhandled throw becomes a generic 500 and never leaks the message', async () => {
    const res = await call('/api/throw-generic');
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 500);
    expect(body.code).toBe('internal_error');
    expect(JSON.stringify(body)).not.toContain('secret detail');
  });

  it('a zValidator-style body maps to validation_failed + surfaces the issues', async () => {
    const res = await call('/api/zod');
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 400);
    expect(body.code).toBe('validation_failed');
    expect(Array.isArray(body.errors)).toBe(true);
  });

  it('a real zValidator refusal carries its issues', async () => {
    const res = await call('/api/zod-real');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; errors: { pointer: string }[] };
    expect(body.code).toBe('validation_failed');
    expect(body.errors[0]).toEqual(
      expect.objectContaining({ pointer: '/name', code: 'invalid_type' }),
    );
  });

  it('app.notFound(problemNotFound) returns a problem+json 404 envelope', async () => {
    const res = await call('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 404);
    expect(body.code).toBe('not_found');
    expect(body.detail).toBe('No route for GET /api/does-not-exist.');
    expect(body.instance).toBe('/api/does-not-exist');
  });

  it('problemNotFound extracts traceId from traceparent when invoked directly', async () => {
    const trace = '00-abcdef0123456789abcdef0123456789-0123456789abcdef-01';
    const c = {
      req: {
        method: 'PATCH',
        path: '/api/missing',
        header: (name: string) => (name === 'traceparent' ? trace : undefined),
      },
      res: { headers: { get: () => null } },
    } as unknown as Context;

    const res = problemNotFound(c);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.traceId).toBe('abcdef0123456789abcdef0123456789');
    expect(body.detail).toBe('No route for PATCH /api/missing.');
  });

  it('problemOnError maps HTTPException to problem+json with default code', async () => {
    const app = new Hono();
    app.onError(problemOnError);
    app.get('/teapot', () => {
      throw new HTTPException(418, { message: 'short and stout' });
    });
    const res = await app.request('http://local/teapot');
    expect(res.status).toBe(418);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 418);
    expect(body.detail).toBe('short and stout');
    expect(typeof body.code).toBe('string');
  });

  it('problemOnError extracts traceId from response traceparent when request header is absent', async () => {
    const trace = '00-fedcba9876543210fedcba9876543210-0123456789abcdef-01';
    const app = new Hono();
    app.onError(problemOnError);
    app.get('/api/trace-res', (c) => {
      c.res.headers.set('traceparent', trace);
      throw problem('demo.trace', 400, 'trace from response headers');
    });
    const res = await app.request('http://local/api/trace-res');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.traceId).toBe('fedcba9876543210fedcba9876543210');
  });

  it('a problem with retryAfter sends Retry-After; one without sends none', async () => {
    const app = new Hono();
    app.onError(problemOnError);
    app.get('/api/busy', () => {
      const err = problem('permission.unavailable', 503, 'retry shortly');
      err.retryAfter = 5;
      throw err;
    });
    app.get('/api/plain', () => {
      throw problem('demo.plain', 503, 'not configured');
    });
    const busy = await app.request('http://local/api/busy');
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('5');
    expect(((await busy.json()) as Record<string, unknown>).code).toBe('permission.unavailable');
    const plain = await app.request('http://local/api/plain');
    expect(plain.headers.get('retry-after')).toBeNull();
  });

  it('thrown problem() surfaces structured errors on the envelope', async () => {
    const app = new Hono();
    app.onError(problemOnError);
    app.get('/api/field-errors', () => {
      throw problem('validation.field_errors', 422, 'Fix the fields', {
        name: ['Required'],
      });
    });
    const res = await app.request('http://local/api/field-errors');
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 422);
    expect(body.code).toBe('validation.field_errors');
    expect(body.errors).toEqual({ name: ['Required'] });
  });

  it('normalizes uncommon 5xx statuses with generic server-error codes', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get(
      '/api/unusual',
      () =>
        new Response(JSON.stringify({ error: 'upstream died' }), {
          status: 599,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const res = await app.request('http://local/api/unusual');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 599);
    expect(body.code).toBe('internal_error');
    expect(body.title).toBe('Server Error');
    expect(body.detail).toBe('upstream died');
  });

  it('normalizes uncommon 4xx statuses with request-error codes', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get(
      '/api/client-weird',
      () =>
        new Response(JSON.stringify({ error: 'nope' }), {
          status: 499,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const res = await app.request('http://local/api/client-weird');
    const body = (await res.json()) as Record<string, unknown>;
    isEnvelope(body, 499);
    expect(body.code).toBe('request_error');
    expect(body.title).toBe('Request Error');
  });

  it('problemNormalizer leaves responses that are already problem+json untouched', async () => {
    const app = new Hono();
    app.use('/api/*', problemNormalizer());
    app.get('/api/problem', (c) =>
      c.json(
        {
          type: 'about:blank',
          title: 'Forbidden',
          status: 403,
          code: 'custom_code',
          traceId: 'trace-1',
        },
        403,
        { 'content-type': PROBLEM_CONTENT_TYPE },
      ),
    );
    const res = await app.request('http://local/api/problem');
    expect(res.headers.get('content-type')).toContain(PROBLEM_CONTENT_TYPE);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe('custom_code');
  });
});
