/** A backup's connection is as encrypted as the engine's: `pg_dump` is told the `sslmode`. */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { tlsEnv } from '../../lib/backup/dump.js';
import { resolveDumpTarget } from '../../routes/backup.js';

const KEYS = [
  'DATABASE_URL',
  'DATABASE_HOST',
  'DATABASE_HOST_DIRECT',
  'NATIVE_DATABASE_URL',
  'PGSSLROOTCERT',
];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('the TLS of a backup', () => {
  it('comes from DATABASE_URL', () => {
    process.env.DATABASE_URL = 'postgres://u:p@db.example.com:5432/z?sslmode=verify-full';
    expect(resolveDumpTarget()).toMatchObject({ host: 'db.example.com', sslmode: 'verify-full' });
    process.env.DATABASE_URL = 'postgres://u:p@db.example.com:5432/z';
    expect(resolveDumpTarget().sslmode).toBeUndefined();
  });

  it('is not put on another server, named for backups', () => {
    process.env.DATABASE_URL = 'postgres://u:p@pooler.example.com/z?sslmode=require';
    process.env.DATABASE_HOST_DIRECT = '10.0.0.5';
    expect(resolveDumpTarget()).toMatchObject({ host: '10.0.0.5', sslmode: undefined });
  });

  it('checks a certificate as the engine does, unless the operator names an issuer', () => {
    expect(tlsEnv(undefined)).toEqual({});
    expect(tlsEnv('require')).toEqual({ PGSSLMODE: 'require' });
    expect(tlsEnv('verify-full')).toEqual({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system' });
    process.env.PGSSLROOTCERT = '/etc/ca.pem';
    expect(tlsEnv('verify-full')).toEqual({ PGSSLMODE: 'verify-full' });
  });
});
