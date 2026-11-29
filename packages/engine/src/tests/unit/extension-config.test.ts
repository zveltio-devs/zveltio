/**
 * `ctx.config` — the configuration an extension may read.
 *
 * Two properties are worth pinning, and both come from real defects:
 *
 *  1. It carries no instance credentials. The `storage` capability handed a
 *     first-party extension the instance's S3 keys (the whole bucket, past
 *     the engine's storage rules); extension-api v2 entry 5 removed it.
 *  2. Values are LIVE: read when asked, not snapshotted at load.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildExtensionConfig } from '../../lib/extensions/config.js';
import { setStorageOverlay } from '../../lib/storage/index.js';

const ENV_KEYS = [
  'NODE_ENV',
  'PUBLIC_URL',
  'FIELD_ENCRYPTION_KEY',
  'CROSS_DOMAIN_AUTH',
  'ALLOW_INSECURE_LDAP',
  'ZVELTIO_ALLOW_UNVERIFIED_LDAPS',
  'ZVELTIO_ALLOW_SAML_ANY_AUDIENCE',
  'S3_ENDPOINT',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'S3_BUCKET',
  'S3_REGION',
  'STORAGE_DRIVER',
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  setStorageOverlay({});
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setStorageOverlay({});
});

describe('no instance credentials', () => {
  it('carries no object storage settings, whatever the instance has', () => {
    process.env.S3_ENDPOINT = 'https://s3.example.com';
    process.env.S3_ACCESS_KEY = 'AKIA_TEST';
    process.env.S3_SECRET_KEY = 'shhh';
    setStorageOverlay({
      driver: 's3',
      s3: {
        endpoint: 'https://minio.internal',
        accessKey: 'from-studio',
        secretKey: 'studio-secret',
      },
    });
    const config = buildExtensionConfig('storage/cloud');
    expect('objectStorage' in config).toBe(false);
    const serialised = JSON.stringify(config);
    for (const secret of ['shhh', 'AKIA_TEST', 'from-studio', 'studio-secret']) {
      expect(serialised).not.toContain(secret);
    }
  });
});

describe('config is live, not a boot-time snapshot', () => {
  it('reflects an environment change without rebuilding the config', () => {
    const config = buildExtensionConfig();
    process.env.NODE_ENV = 'development';
    expect(config.isProduction).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(config.isProduction).toBe(true);
  });
});

describe('scalar configuration', () => {
  it('normalises env to the three known values', () => {
    // Unset and unknown are production (ADR 0058).
    expect(buildExtensionConfig().env).toBe('production');
    process.env.NODE_ENV = 'test';
    expect(buildExtensionConfig().env).toBe('test');
    process.env.NODE_ENV = 'development';
    expect(buildExtensionConfig().env).toBe('development');
    process.env.NODE_ENV = 'staging';
    expect(buildExtensionConfig().env).toBe('production');
  });

  it('exposes encryption as a boolean, never the key', () => {
    process.env.FIELD_ENCRYPTION_KEY = 'a'.repeat(64);
    const config = buildExtensionConfig();
    expect(config.encryptionConfigured).toBe(true);
    expect(JSON.stringify(config)).not.toContain('aaaa');
  });

  it('treats an unset flag as false and accepts 1 or true', () => {
    expect(buildExtensionConfig().crossDomainAuth).toBe(false);
    process.env.CROSS_DOMAIN_AUTH = 'true';
    expect(buildExtensionConfig().crossDomainAuth).toBe(true);
    process.env.CROSS_DOMAIN_AUTH = '1';
    expect(buildExtensionConfig().crossDomainAuth).toBe(true);
    process.env.CROSS_DOMAIN_AUTH = 'no';
    expect(buildExtensionConfig().crossDomainAuth).toBe(false);
  });

  // DR-10 slice B: these were Console fields a tenant admin could turn off;
  // now only the operator's environment does, and unset keeps the check on.
  it('reads the SAML audience hatch from the environment only, off when unset', () => {
    const c = buildExtensionConfig();
    expect(c.allowSamlAnyAudience).toBe(false);
    process.env.ZVELTIO_ALLOW_SAML_ANY_AUDIENCE = 'true';
    expect(c.allowSamlAnyAudience).toBe(true);
    process.env.ZVELTIO_ALLOW_SAML_ANY_AUDIENCE = '0';
    expect(c.allowSamlAnyAudience).toBe(false);
  });

  // ADR 0064: auth/ldap is retired; its two modes are no longer read.
  it('no longer reads the retired LDAP modes', () => {
    process.env.ALLOW_INSECURE_LDAP = 'true';
    process.env.ZVELTIO_ALLOW_UNVERIFIED_LDAPS = '1';
    const c = buildExtensionConfig();
    expect(c.allowInsecureLdap).toBe(false);
    expect(c.allowUnverifiedLdaps).toBe(false);
  });

  it('leaves publicUrl undefined rather than empty when unset', () => {
    expect(buildExtensionConfig().publicUrl).toBeUndefined();
    process.env.PUBLIC_URL = '  https://app.example.com  ';
    expect(buildExtensionConfig().publicUrl).toBe('https://app.example.com');
  });
});
