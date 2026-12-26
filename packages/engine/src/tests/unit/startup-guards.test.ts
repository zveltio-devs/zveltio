import { describe, expect, it, spyOn } from 'bun:test';
import { engineProfile } from '../../lib/operational-modes.js';
import {
  assertBootConfig,
  bootConfigViolations,
  LOCKED_REFUSED,
  profileViolations,
  REQUIRED_VARIABLES,
  removedVariableWarnings,
} from '../../lib/startup-guards.js';

/**
 * Every test below is about ONE control, so each supplies a cache and the
 * Valkey guard stays out of its way. Without this a test for the CORS guard
 * would also be asserting that no OTHER guard fires — which is how a suite ends
 * up failing for reasons unrelated to what it names.
 */
const CACHE = 'redis://:pw@cache:6379';
/**
 * The same reasoning as CACHE, one guard later: every case below is about ONE
 * control, so each supplies a base URL and the BETTER_AUTH_URL guard stays out
 * of its way.
 */
const BASE = 'https://app.example.com';
/** The two variables required in every mode, so no case trips over them. */
const REQ = { DATABASE_URL: 'postgres://zveltio@db/zveltio', BETTER_AUTH_SECRET: 'x'.repeat(64) };

describe('the secret in use', () => {
  const env = { ...REQ, VALKEY_URL: CACHE, BETTER_AUTH_URL: BASE, BETTER_AUTH_SECRET: undefined };
  const named = (e: Record<string, string | undefined>) =>
    bootConfigViolations({ ...env, ...e }).map((v) => v.variable);
  const GOOD = 'k'.repeat(64);
  const PUBLISHED = 'your-super-secret-32-char-key-here';

  it('is refused in production when the documentation prints it, or when it is short', () => {
    for (const s of [PUBLISHED, 'dev-secret-change-in-production-32chars', 'x'.repeat(31)]) {
      expect(named({ BETTER_AUTH_SECRET: s })).toEqual(['BETTER_AUTH_SECRET']);
      expect(named({ BETTER_AUTH_SECRETS: `1:${s}` })).toEqual(['BETTER_AUTH_SECRETS']);
    }
    expect(named({ BETTER_AUTH_SECRET: GOOD })).toEqual([]);
    expect(named({ BETTER_AUTH_SECRET: 'x'.repeat(32) })).toEqual([]);
  });

  it('may be rotated away from: a retired one is still listed', () => {
    expect(
      named({ BETTER_AUTH_SECRETS: `2:${GOOD},1:${PUBLISHED}`, BETTER_AUTH_SECRET: PUBLISHED }),
    ).toEqual([]);
  });

  it('is anything on a development machine, and never printed', () => {
    expect(named({ BETTER_AUTH_SECRET: 'dev', NODE_ENV: 'development' })).toEqual([]);
    const [v] = bootConfigViolations({ ...env, BETTER_AUTH_SECRET: 'hunter2' });
    expect(v?.message).not.toContain('hunter2');
  });
});

describe('bootConfigViolations', () => {
  it('refuses production with a wildcard CORS allowlist', () => {
    const v = bootConfigViolations({
      ...REQ,
      NODE_ENV: 'production',
      VALKEY_URL: CACHE,
      BETTER_AUTH_URL: BASE,
      CORS_ORIGINS: '*',
    });
    expect(v).toHaveLength(1);
    expect(v[0]!.variable).toBe('CORS_ORIGINS');
  });

  // `*` buried in a list is the same `*`. The WS check tests for membership,
  // not for the list being exactly one entry.
  it('finds the wildcard among real origins', () => {
    const v = bootConfigViolations({
      ...REQ,
      NODE_ENV: 'production',
      VALKEY_URL: CACHE,
      BETTER_AUTH_URL: BASE,
      CORS_ORIGINS: 'https://app.example.com, *, https://admin.example.com',
    });
    expect(v).toHaveLength(1);
  });

  // Unset is the normal self-hosted shape: CORS denies by default and only
  // trustedOrigins falls back. Failing it would block ordinary installs.
  it.each([undefined, '', 'https://app.example.com'])('accepts CORS_ORIGINS=%p', (CORS_ORIGINS) => {
    expect(
      bootConfigViolations({
        ...REQ,
        NODE_ENV: 'production',
        VALKEY_URL: CACHE,
        BETTER_AUTH_URL: BASE,
        CORS_ORIGINS,
      }),
    ).toEqual([]);
  });

  // "Clean" now INCLUDES a cache: the engine treats a missing Valkey as a
  // production misconfiguration, because every shipped install path provides one
  // and the fallbacks degrade security in silence.
  it('passes a clean production environment', () => {
    expect(
      bootConfigViolations({
        ...REQ,
        NODE_ENV: 'production',
        VALKEY_URL: CACHE,
        BETTER_AUTH_URL: BASE,
      }),
    ).toEqual([]);
  });

  // Unset does not fail anything — it rewrites every absolute URL the engine
  // emits, including the link in a password-reset mail, which then arrives well
  // formed and pointing at localhost.
  it('refuses production without a base URL', () => {
    const v = bootConfigViolations({ ...REQ, NODE_ENV: 'production', VALKEY_URL: CACHE });
    expect(v).toHaveLength(1);
    expect(v[0]!.variable).toBe('BETTER_AUTH_URL');
  });

  it('reports every violation at once', () => {
    const v = bootConfigViolations({
      ...REQ,
      NODE_ENV: 'production',
      BETTER_AUTH_URL: BASE,
      CORS_ORIGINS: '*',
    });
    expect(v).toHaveLength(2);
    expect(v.map((x) => x.variable).sort()).toEqual(['CORS_ORIGINS', 'VALKEY_URL']);
  });
});

describe('assertBootConfig', () => {
  it('throws, naming the variable, so the message survives a log tail', () => {
    const err = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() =>
        assertBootConfig({
          ...REQ,
          NODE_ENV: 'production',
          VALKEY_URL: CACHE,
          BETTER_AUTH_URL: BASE,
          CORS_ORIGINS: '*',
        }),
      ).toThrow(/CORS_ORIGINS/);
    } finally {
      err.mockRestore();
    }
  });

  it('is silent when there is nothing to say', () => {
    expect(() =>
      assertBootConfig({
        ...REQ,
        NODE_ENV: 'production',
        VALKEY_URL: CACHE,
        BETTER_AUTH_URL: BASE,
      }),
    ).not.toThrow();
  });
});

describe('Valkey is a requirement, not a preference', () => {
  // The engine was the ONLY place treating Valkey as optional. Everything that
  // ships it — docker-compose (`depends_on: cache: service_healthy`),
  // `.env.example` (`VALKEY_PASSWORD=  # REQUIRED`), and both installers, which
  // fall back apt → prebuilt binary → build from source rather than skip it —
  // already required it. These pin the two together.

  it('refuses to start in production without it', () => {
    const v = bootConfigViolations({ ...REQ, NODE_ENV: 'production' });
    expect(v.map((x) => x.variable)).toContain('VALKEY_URL');
  });

  it('says WHAT degrades, not just that something is missing', () => {
    // An operator who reads "VALKEY_URL unset" learns nothing actionable. The
    // reason it is fatal is that the fallbacks are silent: permission checks go
    // to the database per request and a revoked permission stays live on every
    // replica but one.
    const msg = bootConfigViolations({ ...REQ, NODE_ENV: 'production' }).find(
      (x) => x.variable === 'VALKEY_URL',
    )?.message;
    expect(msg).toContain('no cache');
    expect(msg).toContain('revoked permission');
    expect(msg).toContain('ZVELTIO_SINGLE_INSTANCE=1');
    // And says what is NOT broken, so nobody chases realtime: it falls back to
    // Postgres LISTEN/NOTIFY, a documented backend rather than a loss.
    expect(msg).toContain('LISTEN/NOTIFY');
  });

  it('is satisfied by setting it', () => {
    const v = bootConfigViolations({
      ...REQ,
      NODE_ENV: 'production',
      VALKEY_URL: 'redis://:pw@cache:6379',
    });
    expect(v.map((x) => x.variable)).not.toContain('VALKEY_URL');
  });

  it('boots without Valkey when one instance is declared', () => {
    // Declared, never inferred: the mode is set on purpose and visible in the
    // environment, and the instances then retire all but the newest.
    const v = bootConfigViolations({
      ...REQ,
      NODE_ENV: 'production',
      ZVELTIO_SINGLE_INSTANCE: '1',
    });
    expect(v.map((x) => x.variable)).not.toContain('VALKEY_URL');
  });

  it('no longer reads the old hatch, and says what replaced it', () => {
    // ZVELTIO_ALLOW_NO_CACHE ran any number of replicas on per-process caches.
    // Accepting it silently would keep that leak on upgrade.
    const v = bootConfigViolations({ ...REQ, NODE_ENV: 'production', ZVELTIO_ALLOW_NO_CACHE: '1' });
    const msg = v.find((x) => x.variable === 'VALKEY_URL')?.message;
    expect(msg).toContain('ZVELTIO_ALLOW_NO_CACHE=1 is no longer read');
  });

  it('refuses a FIELD_ENCRYPTION_KEY that is set but not 64 hex characters', () => {
    const env = { ...REQ, NODE_ENV: 'production', VALKEY_URL: CACHE, BETTER_AUTH_URL: BASE };
    for (const bad of ['0', 'short', 'z'.repeat(64), '0'.repeat(63)]) {
      const v = bootConfigViolations({ ...env, FIELD_ENCRYPTION_KEY: bad });
      expect(v.map((x) => x.variable)).toEqual(['FIELD_ENCRYPTION_KEY']);
    }
    expect(bootConfigViolations({ ...env, FIELD_ENCRYPTION_KEY: 'aB'.repeat(32) })).toEqual([]);
    // Unset stays a warning, not a refusal.
    expect(bootConfigViolations(env)).toEqual([]);
  });

  // ADR 0059 decision 3: a malformed CURRENT key refuses; an old entry does not.
  it('refuses a key list whose current key is malformed, never for an older entry', () => {
    const env = { ...REQ, NODE_ENV: 'production', VALKEY_URL: CACHE, BETTER_AUTH_URL: BASE };
    const good = 'aB'.repeat(32);
    for (const name of ['FIELD_ENCRYPTION_KEYS', 'MAIL_ENCRYPTION_KEYS']) {
      const v = bootConfigViolations({ ...env, [name]: `short,${good}` });
      expect(v.map((x) => x.variable)).toEqual([name]);
      expect(v[0]!.message).not.toContain('short');
      expect(bootConfigViolations({ ...env, [name]: `${good},short` })).toEqual([]);
      expect(bootConfigViolations({ ...env, [name]: `${good},${'c'.repeat(64)}` })).toEqual([]);
    }
  });

  // ADR 0058 d2: the engine's child would share its uid, and so its environment.
  it('refuses ZVELTIO_EDGE_TRANSPORT=process; the runner is the only placement', () => {
    const env = { ...REQ, NODE_ENV: 'production', VALKEY_URL: CACHE, BETTER_AUTH_URL: BASE };
    const v = bootConfigViolations({ ...env, ZVELTIO_EDGE_TRANSPORT: 'process' });
    expect(v.map((x) => x.variable)).toEqual(['ZVELTIO_EDGE_TRANSPORT']);
    expect(v[0]!.message).toContain('BETTER_AUTH_SECRET');
    expect(bootConfigViolations({ ...env, ZVELTIO_EDGE_TRANSPORT: 'runner' })).toEqual([]);
  });

  it('does not fire outside production', () => {
    // A development box with no Valkey is a normal thing to run, and blocking it
    // would only teach people to set the hatch permanently.
    expect(bootConfigViolations({ ...REQ, NODE_ENV: 'development' })).toEqual([]);
    expect(bootConfigViolations({ ...REQ, NODE_ENV: 'test' })).toEqual([]);
  });

  it('fires with NODE_ENV unset or unknown: only development and test are not production', () => {
    for (const env of [{}, { NODE_ENV: 'staging' }, { NODE_ENV: '' }]) {
      expect(bootConfigViolations(env).map((v) => v.variable)).toContain('VALKEY_URL');
    }
  });
});

describe('removedVariableWarnings', () => {
  it('names each removed variable still set, whatever its value', () => {
    const w = removedVariableWarnings({
      MAX_UPLOAD_BYTES: '0',
      REQUEST_LOG_SAMPLE_RATE: '0.1',
      ...REQ,
      NODE_ENV: 'production',
    });
    expect(w).toHaveLength(2);
    expect(w[0]).toStartWith('MAX_UPLOAD_BYTES is set but no longer read');
    expect(w[0]).toContain('`max_upload_size_mb` setting');
    expect(w[1]).toStartWith('REQUEST_LOG_SAMPLE_RATE is set but no longer read');
  });

  it('forgets the deleted escape hatches (ADR 0067 decision 3)', () => {
    expect(
      removedVariableWarnings({ ZVELTIO_ALLOW_INLINE_THIRD_PARTY: '1', ZVELTIO_TENANT_NAME: 'x' }),
    ).toEqual([]);
  });

  it('says nothing when none is set', () => {
    expect(removedVariableWarnings({ ...REQ, NODE_ENV: 'production' })).toEqual([]);
  });
});

describe('the required set (DR-26)', () => {
  it('refuses every mode without a database URL or an auth secret, naming both at once', () => {
    for (const NODE_ENV of ['development', 'test', 'production']) {
      const names = bootConfigViolations({ NODE_ENV }).map((v) => v.variable);
      expect(names).toContain('DATABASE_URL');
      expect(names).toContain('BETTER_AUTH_SECRET');
    }
  });

  it('takes BETTER_AUTH_SECRETS in place of BETTER_AUTH_SECRET', () => {
    const env = { DATABASE_URL: REQ.DATABASE_URL, BETTER_AUTH_SECRETS: 'a,b', NODE_ENV: 'test' };
    expect(bootConfigViolations(env)).toEqual([]);
  });

  it('asks development for the two, production for four, and stays at most ten', () => {
    const dev = REQUIRED_VARIABLES.filter((r) => !r.production).map((r) => r.names[0]);
    expect(dev).toEqual(['DATABASE_URL', 'BETTER_AUTH_SECRET']);
    expect(REQUIRED_VARIABLES.length).toBeLessThanOrEqual(10);
    const v = bootConfigViolations({ NODE_ENV: 'production' }).map((x) => x.variable);
    expect(v).toEqual(['DATABASE_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'VALKEY_URL']);
  });

  it('throws once, naming every missing variable', () => {
    const err = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => assertBootConfig({ NODE_ENV: 'development' })).toThrow(
        /DATABASE_URL, BETTER_AUTH_SECRET/,
      );
    } finally {
      err.mockRestore();
    }
  });
});

// ADR 0068: one profile names the security posture; NODE_ENV stays the switch.
describe('ZVELTIO_PROFILE', () => {
  const PROD = { ...REQ, VALKEY_URL: CACHE, BETTER_AUTH_URL: BASE };
  /** A value that turns each refused mode on. */
  const ON: Record<string, string> = {
    CROSS_DOMAIN_AUTH: 'true',
    METRICS_ALLOW_UNAUTHENTICATED: '1',
    OPENAPI_PUBLIC: 'true',
    RATE_LIMIT_ALLOWLIST: '10.0.0.0/8',
    RECOVERY_TOKEN: 'r'.repeat(32),
    ZVELTIO_ALLOW_MIGRATION_DIVERGENCE: '1',
    ZVELTIO_ALLOW_PLAINTEXT_ENCRYPTED_FIELDS: '1',
    ZVELTIO_EDGE_TRANSPORT: 'process',
    ZVELTIO_EXT_TRANSPORT: 'process',
    ZVELTIO_FAIL_CLOSED_TENANT: '0',
    ZVELTIO_REGISTRATION_ENABLED: '1',
  };

  it('follows NODE_ENV when unset', () => {
    expect(engineProfile({})).toBe('standard');
    expect(engineProfile({ NODE_ENV: 'production' })).toBe('standard');
    expect(engineProfile({ NODE_ENV: 'development' })).toBe('development');
    expect(engineProfile({ NODE_ENV: 'test' })).toBe('development');
    expect(profileViolations({ NODE_ENV: 'test' })).toEqual([]);
    expect(profileViolations({})).toEqual([]);
  });

  it('refuses a name that is not a profile', () => {
    const v = profileViolations({ ZVELTIO_PROFILE: 'LOCKED' });
    expect(v.map((x) => x.variable)).toEqual(['ZVELTIO_PROFILE']);
    expect(v[0]!.message).toContain('not a profile');
  });

  it('refuses a profile that disagrees with NODE_ENV, naming both', () => {
    for (const env of [
      { ZVELTIO_PROFILE: 'development' },
      { ZVELTIO_PROFILE: 'development', NODE_ENV: 'production' },
      { ZVELTIO_PROFILE: 'standard', NODE_ENV: 'development' },
      { ZVELTIO_PROFILE: 'locked', NODE_ENV: 'test' },
    ]) {
      const v = profileViolations(env);
      expect(v.map((x) => x.variable)).toEqual(['ZVELTIO_PROFILE']);
      expect(v[0]!.message).toContain('NODE_ENV');
    }
    expect(profileViolations({ ZVELTIO_PROFILE: 'standard' })).toEqual([]);
    expect(profileViolations({ ZVELTIO_PROFILE: 'development', NODE_ENV: 'test' })).toEqual([]);
  });

  it('locked refuses every weakening variable that is on, all at once', () => {
    // A new refused mode needs a value here: this list is the register's, not a copy.
    expect(Object.keys(ON).sort()).toEqual([...LOCKED_REFUSED].sort());
    const env = { ...PROD, ...ON, ZVELTIO_PROFILE: 'locked' };
    expect(
      profileViolations(env)
        .map((x) => x.variable)
        .sort(),
    ).toEqual(Object.keys(ON).sort());
    // The same environment boots under standard: every mode stays available there.
    expect(profileViolations({ ...env, ZVELTIO_PROFILE: 'standard' })).toEqual([]);
  });

  it('locked boots with nothing switched off, and with one instance and no cache', () => {
    expect(bootConfigViolations({ ...PROD, ZVELTIO_PROFILE: 'locked' })).toEqual([]);
    const single = { ...REQ, BETTER_AUTH_URL: BASE, ZVELTIO_SINGLE_INSTANCE: '1' };
    expect(bootConfigViolations({ ...single, ZVELTIO_PROFILE: 'locked' })).toEqual([]);
    // A mode that is off is not refused.
    expect(
      profileViolations({ ...PROD, ZVELTIO_PROFILE: 'locked', ZVELTIO_FAIL_CLOSED_TENANT: '1' }),
    ).toEqual([]);
  });

  it('names a variable once although two guards refuse it', () => {
    const err = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() =>
        assertBootConfig({ ...PROD, ZVELTIO_PROFILE: 'locked', ZVELTIO_EDGE_TRANSPORT: 'process' }),
      ).toThrow(/this must be resolved first: ZVELTIO_EDGE_TRANSPORT\.$/);
    } finally {
      err.mockRestore();
    }
  });
});
