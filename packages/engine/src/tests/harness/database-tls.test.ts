/**
 * `sslmode` in DATABASE_URL decides whether the engine's pool is encrypted.
 *
 * The parameter was read and then dropped from the URL, and nothing else told
 * `Bun.SQL` to use TLS: `sslmode=require` connected in plain text, silently.
 */

import { describe, expect, it } from 'bun:test';
import { Kysely, sql } from 'kysely';
import { BunSqlDialect, connectionOf } from '../../db/bun-sql-dialect.js';

const base = process.env.TEST_DATABASE_URL ?? '';

function withMode(mode: string): string {
  const url = new URL(base);
  url.searchParams.set('sslmode', mode);
  return url.toString();
}

/** Whether a connection opened with this mode is encrypted; the error if it was refused. */
async function encrypted(mode: string): Promise<boolean | string> {
  const db = new Kysely<unknown>({
    dialect: new BunSqlDialect({ connectionString: withMode(mode), max: 1 }),
  });
  try {
    const { rows } = await sql<{
      ssl: boolean;
    }>`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`.execute(db);
    return rows[0]!.ssl;
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  } finally {
    await db.destroy();
  }
}

describe('sslmode of the engine pool', () => {
  it('require is encrypted, or refused where the server has no TLS', async () => {
    const got = await encrypted('require');
    expect(got === true || typeof got === 'string').toBe(true);
  });

  it('disable is plain text', async () => {
    expect(await encrypted('disable')).toBe(false);
  });

  it('keeps sslmode and every other parameter in the URL', () => {
    const url = 'postgresql://u:p@db:5432/z?application_name=a&sslmode=require';
    expect(connectionOf(url)).toEqual({ connection: url, plain: false });
    expect(connectionOf('postgresql://u:p@db:5432/z').plain).toBe(true);
  });

  it('keeps the host name the certificate is checked against', () => {
    const at = (mode: string) =>
      new URL(connectionOf(`postgresql://u:p@localhost:5432/z?sslmode=${mode}`).connection)
        .hostname;
    expect(at('verify-full')).toBe('localhost');
    expect(at('require')).toBe('127.0.0.1');
  });
});
