import { describe, expect, it } from 'bun:test';
import { handlePgErrors, mapPgError } from '../../lib/data/write-pipeline.js';
import type { Context } from 'hono';

describe('mapPgError', () => {
  it('returns null for falsy input', () => {
    expect(mapPgError(null)).toBeNull();
    expect(mapPgError(undefined)).toBeNull();
  });

  it('maps 42501 / RLS to 403', () => {
    const mapped = mapPgError({ code: '42501', message: 'permission denied' });
    expect(mapped?.status).toBe(403);
    expect(mapped?.body.code).toBe('row_level_security_violation');
  });

  it('maps RLS via message pattern when code is missing', () => {
    const mapped = mapPgError({ message: 'new row violates row-level security policy' });
    expect(mapped?.status).toBe(403);
  });

  it('maps 23503 foreign keys with parsed detail', () => {
    const mapped = mapPgError({
      code: '23503',
      detail: 'Key (parent_id)=(missing) is not present in table "zvd_contacts"',
    });
    expect(mapped?.status).toBe(422);
    expect(mapped?.body.code).toBe('foreign_key_violation');
    expect(mapped?.body.errors).toEqual([expect.objectContaining({ pointer: '/parent_id' })]);
    expect(String(mapped?.body.detail)).toContain('contacts');
  });

  it('maps 23505 unique violations with field detail', () => {
    const mapped = mapPgError({
      code: '23505',
      detail: 'Key (email)=(dup@x.com) already exists.',
    });
    expect(mapped?.status).toBe(409);
    expect(mapped?.body.errors).toEqual([expect.objectContaining({ pointer: '/email' })]);
  });

  it('names the field of a per-tenant key, not the tenant', () => {
    const mapped = mapPgError({
      errno: '23505',
      detail:
        'Key (tenant_id, email)=(00000000-0000-0000-0000-000000000001, dup@x.com) already exists.',
    });
    expect(mapped?.body.errors).toEqual([expect.objectContaining({ pointer: '/email' })]);
    expect(mapped?.body.detail).toBe(
      'A record with the same email already exists (value: dup@x.com).',
    );
  });

  it('maps 23502 not-null violations', () => {
    const mapped = mapPgError({ code: '23502', column_name: 'title' });
    expect(mapped?.status).toBe(422);
    expect(mapped?.body.errors).toEqual([expect.objectContaining({ pointer: '/title' })]);
  });

  it('maps 23514 check violations', () => {
    const mapped = mapPgError({ code: '23514', constraint_name: 'status_check' });
    expect(mapped?.status).toBe(422);
    expect(mapped?.body.detail).toContain('status_check');
  });

  it('maps 22P02 invalid value syntax', () => {
    const mapped = mapPgError({ code: '22P02', message: 'invalid input syntax for type uuid' });
    expect(mapped?.status).toBe(422);
    expect(mapped?.body.code).toBe('invalid_value');
  });

  it('maps 42703 unknown column', () => {
    const mapped = mapPgError({ message: 'column "ghost" does not exist' });
    expect(mapped?.status).toBe(422);
    expect(mapped?.body.code).toBe('unknown_field');
  });

  it('returns null for unmapped errors', () => {
    expect(mapPgError({ code: 'XX000', message: 'something else' })).toBeNull();
  });
});

describe('handlePgErrors', () => {
  const ctx = {
    json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status }),
  } as unknown as Context;

  it('returns mapped JSON for known Postgres errors', async () => {
    const out = await handlePgErrors(ctx, async () => {
      throw { code: '23505', detail: 'Key (slug)=(x) already exists.' };
    });
    expect(out).toBeInstanceOf(Response);
    const res = out as Response;
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('unique_violation');
  });

  it('re-throws unmapped errors', async () => {
    await expect(
      handlePgErrors(ctx, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });
});
