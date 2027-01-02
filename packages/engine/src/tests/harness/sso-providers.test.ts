/**
 * ADR 0064 slice 1: SAML and OIDC single sign-on are engine providers.
 *
 * Driven the way an identity provider and a browser drive it: the engine's
 * admin API creates the providers (Casbin `admin`, step-up), `POST
 * /api/auth/sign-in/sso` starts the flow, a real SAML IdP (samlify, the
 * library's own XML-signature stack, with a key made here) answers the
 * AuthnRequest, and a local OIDC IdP (discovery, token, JWKS on a Bun server)
 * answers the code exchange. What must hold:
 *
 * - a signed assertion for a person the tenant admits opens a session, and the
 *   audit row keeps ids and a keyed hash of the subject only;
 * - the same assertion again, one meant for another provider, an unsigned one
 *   and a wrapped one (a second, unsigned assertion beside the signed) open none;
 * - a non-member of the provider's tenant, a disabled account and a god account
 *   are refused, audited, and no account is left behind;
 * - better-auth's provider-management endpoints are not served at all.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { symmetricDecrypt } from 'better-auth/crypto';
import type { Hono } from 'hono';
import { sql } from 'kysely';
import type { Database } from '../../db/index.js';
import { _internalForTests as authTesting, getAuth, initAuth } from '../../lib/auth.js';
import { _settleAuditWrites } from '../../lib/audit.js';
import { idpIdentifierHash } from '../../lib/extensions/sign-in.js';
import {
  _setTxtResolverForTests,
  ssoAdmitLink,
  withEngineSsoProviders,
} from '../../lib/auth-sso.js';
import { rowId, signInOrigin } from '../../lib/step-up.js';
import { betterAuthKey } from '../../lib/security/auth-secret.js';
import { _setTuningForTests } from '../../lib/tuning.js';
import { DEFAULT_TENANT_ID } from '../../lib/tenancy/index.js';
import {
  asEveryTenant,
  createMemberSession,
  createSteppedUpGod,
  getTestApp,
  harnessAvailable,
} from '../../testing/app-harness.js';

const d = harnessAvailable() ? describe : describe.skip;
const RUN = String(Date.now()).slice(-7);
const DOMAIN = `sso${RUN}.test`;
const IDP_ENTITY = `https://idp.${DOMAIN}/metadata`;
const ORIGIN = process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || '3000'}`;
const POST_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST';

type Rec = Record<string, unknown>;
type Samlify = any;

/** The samlify the SSO plugin itself loads: a test IdP on the same XML stack. */
async function loadSamlify(): Promise<Samlify> {
  const plugin = dirname(Bun.resolveSync('@better-auth/sso', import.meta.dir));
  return (await import(Bun.resolveSync('samlify', plugin))).default;
}

/** A throwaway IdP signing key and its self-signed certificate. */
function idpKeyPair(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'zv-sso-idp-'));
  try {
    const run = Bun.spawnSync([
      'openssl',
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '2',
      '-subj',
      '/CN=zveltio-test-idp',
      '-keyout',
      join(dir, 'k.pem'),
      '-out',
      join(dir, 'c.pem'),
    ]);
    if (run.exitCode !== 0) throw new Error(`openssl: ${run.stderr.toString()}`);
    return {
      key: readFileSync(join(dir, 'k.pem'), 'utf8'),
      cert: readFileSync(join(dir, 'c.pem'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0]!)
    .join('; ');

d('single sign-on as an engine provider (ADR 0064)', () => {
  let app: Hono;
  let db: Database;
  let appAuth: ReturnType<typeof getAuth>;
  let auth: NonNullable<Awaited<ReturnType<typeof initAuth>>>;
  let god: Awaited<ReturnType<typeof createSteppedUpGod>>;
  let saml: Samlify;
  let idp: Samlify;
  let keys: { key: string; cert: string };
  let oidcServer: ReturnType<typeof Bun.serve>;
  let oidcIssuer = '';
  const oidcNext: { sub: string; email: string; nonce?: string } = { sub: '', email: '' };
  const saved = {
    sso: process.env.ZVELTIO_SSO_ENABLED,
    cors: process.env.CORS_ORIGINS,
  };
  const T = crypto.randomUUID();
  const T_SLUG = `sso-t-${RUN}`;
  const users: string[] = [];
  const providers: Record<string, string> = {};

  /** The engine's admin API, as the stepped-up god, in the default tenant or `slug`'s. */
  const admin = (path: string, init: RequestInit = {}, slug?: string) =>
    god.app.request(`/api/admin/sso-providers${path}`, {
      ...init,
      headers: {
        cookie: god.cookie,
        'content-type': 'application/json',
        ...(slug ? { 'x-tenant-slug': slug } : {}),
        ...(init.headers as Rec | undefined),
      },
    });
  /** better-auth's handler with SSO on, at the engine's `/api/auth` mount. */
  const ba = (path: string, init: RequestInit = {}) =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        ...init,
        headers: { origin: ORIGIN, ...(init.headers as Rec | undefined) },
      }),
    );
  const sessionUser = async (res: Response): Promise<string | null> => {
    const r = await ba('/get-session', { headers: { cookie: cookiesOf(res) } });
    return (
      ((await r.json().catch(() => null)) as { user?: { id: string } } | null)?.user?.id ?? null
    );
  };
  /** Run a sign-in with `hours` as the length a session has. */
  const withSessionsOf = async <T>(hours: number, run: () => Promise<T>): Promise<T> => {
    _setTuningForTests({ session_expiry_hours: hours });
    try {
      return await run();
    } finally {
      _setTuningForTests({});
    }
  };
  const hoursLeft = async (userId: string) =>
    (
      await sql<{ h: number }>`
        SELECT round(extract(epoch FROM "expiresAt" - now()) / 360)::int / 10.0 AS h
          FROM session WHERE "userId" = ${userId}`.execute(db)
    ).rows.map((r) => Number(r.h));
  const secondFactors = async (userId: string) =>
    (
      await sql<{ secondFactor: boolean | null }>`
        SELECT "secondFactor" FROM session WHERE "userId" = ${userId}`.execute(db)
    ).rows.map((r) => r.secondFactor);
  const person = async (tag: string, extra: { tenant?: string; tenantRole?: string } = {}) => {
    const id = crypto.randomUUID();
    const email = `${tag}-${RUN}@${DOMAIN}`;
    await sql`INSERT INTO "user" (id, email, name, "emailVerified", "createdAt", "updatedAt")
      VALUES (${id}, ${email}, ${tag}, true, NOW(), NOW())`.execute(db);
    users.push(id);
    if (extra.tenant) {
      await sql`INSERT INTO zv_tenant_users (tenant_id, user_id, role, valid_from)
        VALUES (${extra.tenant}::uuid, ${id}, ${extra.tenantRole ?? 'member'},
                now() - interval '1 day')`.execute(db);
    }
    return { id, email };
  };
  /** The DNS the domain proof reads: record name → its TXT strings. */
  const txt = new Map<string, string[][]>();
  type Created = {
    id: string;
    serviceProvider: { entityId: string; acsUrl: string; metadataUrl: string };
    domainVerification: { record: string; token: string; verifiedAt: string | null };
  };
  /** Publish the provider's token in "DNS" and ask the engine to check it. */
  const verify = async (p: Pick<Created, 'id' | 'domainVerification'>, slug?: string) => {
    txt.set(p.domainVerification.record, [[p.domainVerification.token]]);
    const res = await admin(`/${p.id}/verify-domain`, { method: 'POST' }, slug);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as Created;
  };
  const createSaml = async (name: string, slug?: string, proven = true): Promise<Created> => {
    const res = await admin(
      '',
      {
        method: 'POST',
        body: JSON.stringify({
          protocol: 'saml',
          name,
          domain: DOMAIN,
          issuer: IDP_ENTITY,
          ssoUrl: `https://idp.${DOMAIN}/sso`,
          certificates: [keys.cert],
        }),
      },
      slug,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    const created = (await res.json()) as Created;
    return proven ? verify(created, slug) : created;
  };

  /** SP-initiated: the AuthnRequest's id and the RelayState, and the cookies the start set. */
  const start = async (providerId: string) => {
    const res = await ba('/sign-in/sso', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId, callbackURL: '/after' }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const { url } = (await res.json()) as { url: string };
    const q = new URL(url).searchParams;
    const xml = inflateRawSync(Buffer.from(q.get('SAMLRequest')!, 'base64')).toString();
    return {
      requestId: /\bID="([^"]+)"/.exec(xml)![1]!,
      relayState: q.get('RelayState') ?? '',
      cookie: cookiesOf(res),
      url,
    };
  };
  /** The IdP's signed answer for `email`, to the SP `metadataUrl` describes. */
  const assertion = async (metadataUrl: string, requestId: string, email: string, sign = true) => {
    const meta = await ba(
      new URL(metadataUrl).pathname.replace('/api/auth', '') + new URL(metadataUrl).search,
    );
    expect(meta.status).toBe(200);
    const sp = sign
      ? saml.ServiceProvider({ metadata: await meta.text() })
      : saml.ServiceProvider({
          entityID: new URL(metadataUrl).toString(),
          assertionConsumerService: [
            {
              Binding: POST_BINDING,
              Location: /Location="([^"]+)"/.exec(await meta.text())![1],
            },
          ],
          wantAssertionsSigned: false,
          wantMessageSigned: false,
        });
    const out = await idp.createLoginResponse(
      sp,
      { extract: { request: { id: requestId } } },
      'post',
      {
        email,
      },
    );
    return out.context as string;
  };
  const acs = (providerId: string, SAMLResponse: string, relayState: string, cookie: string) =>
    ba(`/sso/saml2/sp/acs/${providerId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ SAMLResponse, RelayState: relayState }).toString(),
    });
  /** A full SP-initiated SAML sign-in of `email` through `provider`. */
  const samlSignIn = async (
    provider: { id: string; serviceProvider: { metadataUrl: string } },
    email: string,
  ) => {
    const s = await start(provider.id);
    const response = await assertion(provider.serviceProvider.metadataUrl, s.requestId, email);
    return { res: await acs(provider.id, response, s.relayState, s.cookie), response, s };
  };
  const refusedWith = (res: Response): string | null => {
    expect(res.status).toBe(302);
    expect(res.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
    const q = new URL(res.headers.get('location')!, ORIGIN).searchParams;
    return q.get('error') && `${q.get('error')}: ${q.get('error_description')}`;
  };
  /** The sign-in audit rows of provider `id`. */
  const auditRows = async (id: string) => {
    await _settleAuditWrites();
    return asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<Rec>`SELECT event_type, user_id, tenant_id::text AS tenant_id, metadata
            FROM zv_audit_log
           WHERE metadata->>'provider' = ${`sso:${id}`} ORDER BY created_at`.execute(trx)
        ).rows,
    );
  };

  beforeAll(async () => {
    ({ app, db } = await getTestApp());
    appAuth = getAuth();
    saml = await loadSamlify();
    _setTxtResolverForTests(async (name) => {
      const found = txt.get(name);
      if (!found)
        throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
      return found;
    });
    keys = idpKeyPair();
    idp = saml.IdentityProvider({
      entityID: IDP_ENTITY,
      privateKey: keys.key,
      signingCert: keys.cert,
      isAssertionEncrypted: false,
      singleSignOnService: [
        {
          Binding: 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect',
          Location: `https://idp.${DOMAIN}/sso`,
        },
      ],
    });

    // A local OIDC identity provider.
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const jwk = {
      ...(await crypto.subtle.exportKey('jwk', pair.publicKey)),
      kid: 'k1',
      alg: 'RS256',
      use: 'sig',
    };
    const b64u = (v: ArrayBuffer | string) => Buffer.from(v as string).toString('base64url');
    const jwt = async (claims: Rec) => {
      const head = `${b64u(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }))}.${b64u(JSON.stringify(claims))}`;
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        pair.privateKey,
        new TextEncoder().encode(head),
      );
      return `${head}.${b64u(sig)}`;
    };
    oidcServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/.well-known/openid-configuration') {
          return Response.json({
            issuer: oidcIssuer,
            authorization_endpoint: `${oidcIssuer}/authorize`,
            token_endpoint: `${oidcIssuer}/token`,
            jwks_uri: `${oidcIssuer}/jwks`,
            userinfo_endpoint: `${oidcIssuer}/userinfo`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
            token_endpoint_auth_methods_supported: ['client_secret_basic'],
          });
        }
        if (path === '/jwks') return Response.json({ keys: [jwk] });
        if (path === '/token') {
          const basic = `Basic ${Buffer.from('zv-client:zv-secret').toString('base64')}`;
          if (req.headers.get('authorization') !== basic) {
            return Response.json({ error: 'invalid_client' }, { status: 401 });
          }
          const now = Math.floor(Date.now() / 1000);
          return Response.json({
            access_token: 'at',
            token_type: 'Bearer',
            expires_in: 300,
            id_token: await jwt({
              iss: oidcIssuer,
              aud: 'zv-client',
              sub: oidcNext.sub,
              email: oidcNext.email,
              email_verified: true,
              name: 'OIDC Person',
              nonce: oidcNext.nonce,
              iat: now,
              exp: now + 300,
            }),
          });
        }
        if (path === '/userinfo') {
          return Response.json({
            sub: oidcNext.sub,
            email: oidcNext.email,
            email_verified: true,
            name: 'OIDC Person',
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    oidcIssuer = `http://127.0.0.1:${oidcServer.port}`;

    process.env.ZVELTIO_SSO_ENABLED = '1';
    // The local IdP is a private address: reachable only as a trusted origin.
    process.env.CORS_ORIGINS = `${ORIGIN},${oidcIssuer}`;
    const built = await initAuth(db);
    if (!built) throw new Error('initAuth returned no instance');
    auth = built;
    god = await createSteppedUpGod(app, db);
    await sql`INSERT INTO zv_tenants (id, slug, name) VALUES (${T}::uuid, ${T_SLUG}, 'SSO T')`.execute(
      db,
    );
  }, 60_000);

  afterAll(async () => {
    authTesting.setAuthForTests(appAuth);
    _setTxtResolverForTests(null);
    oidcServer?.stop(true);
    for (const [k, v] of [
      ['ZVELTIO_SSO_ENABLED', saved.sso],
      ['CORS_ORIGINS', saved.cors],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const ids = Object.values(providers);
    if (ids.length) {
      await sql`DELETE FROM account WHERE "providerId" = ANY(${ids}::text[])`.execute(db);
      await sql`DELETE FROM zv_sso_providers WHERE id = ANY(${ids}::uuid[])`.execute(db);
    }
    await sql`DELETE FROM session WHERE "userId" = ANY(${users}::text[])`.execute(db);
    await sql`DELETE FROM zv_tenant_users WHERE tenant_id = ${T}::uuid`.execute(db);
    await sql`DELETE FROM "user" WHERE id = ANY(${users}::text[]) OR email LIKE ${`%@${DOMAIN}`}`.execute(
      db,
    );
    await sql`DELETE FROM zv_tenants WHERE id = ${T}::uuid`.execute(db).catch(() => {});
  });

  it('the admin API answers a tenant administrator only, and nobody while SSO is off', async () => {
    expect((await app.request('/api/admin/sso-providers')).status).toBe(401);
    const member = await createMemberSession(app, db);
    users.push(member.userId);
    const asMember = await app.request('/api/admin/sso-providers', {
      headers: { cookie: member.cookie },
    });
    expect(asMember.status).toBe(403);
    delete process.env.ZVELTIO_SSO_ENABLED;
    try {
      expect((await admin('')).status).toBe(404);
    } finally {
      process.env.ZVELTIO_SSO_ENABLED = '1';
    }
    expect((await admin('')).status).toBe(200);
  });

  it('creates a SAML provider bound to the request tenant, audited, with the URLs the IdP needs', async () => {
    const p = await createSaml('Corporate IdP');
    providers.a = p.id;
    expect(((await (await admin(`/${p.id}`)).json()) as { name: string }).name).toBe(
      'Corporate IdP',
    );
    expect(p.serviceProvider.acsUrl).toBe(`${ORIGIN}/api/auth/sso/saml2/sp/acs/${p.id}`);
    const row = (
      await sql<{
        tenant_id: string;
      }>`SELECT tenant_id::text FROM zv_sso_providers WHERE id = ${p.id}::uuid`.execute(db)
    ).rows[0];
    expect(row?.tenant_id).toBe(DEFAULT_TENANT_ID);
    const created = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<Rec>`SELECT 1 FROM zv_audit_log WHERE event_type = 'sso_provider.created'
         AND resource_id = ${p.id}`.execute(trx)
        ).rows,
    );
    expect(created).toHaveLength(1);
    // The identity of a provider does not change: a new issuer is a new provider.
    const patch = await admin(`/${p.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ issuer: 'x' }),
    });
    expect(patch.status).toBe(400);
    const listed = (await (await admin('')).json()) as { providers: { id: string }[] };
    expect(listed.providers.map((x) => x.id)).toContain(p.id);
    // Another tenant's administrator sees none of it.
    const elsewhere = (await (await admin('', {}, T_SLUG)).json()) as { providers: unknown[] };
    expect(elsewhere.providers).toEqual([]);
  });

  it("better-auth's provider-management endpoints are not served", async () => {
    const cookie = god.cookie;
    for (const [method, path] of [
      ['POST', '/sso/register'],
      ['POST', '/sso/update-provider'],
      ['POST', '/sso/delete-provider'],
      ['GET', '/sso/providers'],
      ['GET', `/sso/get-provider?providerId=${providers.a}`],
      ['POST', '/sso/request-domain-verification'],
      ['POST', '/sso/verify-domain'],
      ['GET', '/sso/callback'],
      ['POST', `/sso/saml2/sp/slo/${providers.a}`],
      ['GET', `/sso/saml2/logout/${providers.a}`],
    ] as const) {
      const res = await ba(path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ providerId: providers.a }) } : {}),
      });
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
    }
    expect((auth.api as Rec).registerSSOProvider).toBeUndefined();
    // The plugin is mounted: its SP metadata answers.
    const meta = await ba(`/sso/saml2/sp/metadata?providerId=${providers.a}`);
    expect(meta.status).toBe(200);
    expect(await meta.text()).toContain('WantAssertionsSigned="true"');
  });

  it('a signed assertion signs in a person the tenant admits; the audit row keeps ids and a hash', async () => {
    const alice = await person('alice');
    const p = {
      id: providers.a!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
      },
    };
    const { res } = await withSessionsOf(2, () => samlSignIn(p, alice.email));
    expect(await hoursLeft(alice.id)).toEqual([2]);
    expect(res.status, res.headers.get('location') ?? '').toBe(302);
    expect(new URL(res.headers.get('location')!, ORIGIN).searchParams.get('error')).toBeNull();
    expect(await sessionUser(res)).toBe(alice.id);
    expect(await secondFactors(alice.id)).toEqual([true]); // The provider's to ask (ADR 0087).
    const [row] = (await auditRows(providers.a!)).filter(
      (r) => r.event_type === 'auth.login_success',
    );
    // Exactly one: lib/auth-sign-in-audit.ts does not list the SSO callbacks.
    await _settleAuditWrites();
    const all = await asEveryTenant(
      db,
      async (trx) =>
        (
          await sql<{ n: number }>`SELECT count(*)::int AS n FROM zv_audit_log
          WHERE event_type = 'auth.login_success' AND user_id = ${alice.id}`.execute(trx)
        ).rows[0]!.n,
    );
    expect(all).toBe(1);
    expect(row).toMatchObject({ user_id: alice.id, tenant_id: DEFAULT_TENANT_ID });
    const meta = row!.metadata as Rec;
    expect(meta.subject_hash).toBe(idpIdentifierHash(alice.email, DEFAULT_TENANT_ID));
    expect(JSON.stringify(meta)).not.toContain('alice');
  });

  // Owner 2026-12-05: a provider's sign-in is the passwordless account's re-auth,
  // as an OAuth or magic-link one is. Before, it recorded no origin: such an
  // account was told to sign in again forever and could never erase itself.
  it('a sign-in through a provider is a recent sign-in for five minutes (step-up, ADR 0046)', async () => {
    const p = {
      id: providers.a!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
      },
    };
    const erase = (res: Response) =>
      app.request('/api/me', {
        method: 'DELETE',
        headers: { cookie: cookiesOf(res), 'content-type': 'application/json' },
        body: '{}',
      });
    const stale = await person('stale');
    const late = (await samlSignIn(p, stale.email)).res;
    expect(await sessionUser(late)).toBe(stale.id);
    // Five minutes on: the origin row has expired.
    const token = (
      await sql<{ token: string }>`SELECT token FROM session WHERE "userId" = ${stale.id}`.execute(
        db,
      )
    ).rows[0]!.token;
    await sql`UPDATE verification SET "expiresAt" = now() - interval '1 second'
               WHERE id = ${rowId('oauth-sign-in', token)}`.execute(db);
    const refused = await erase(late);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as Rec).code).toBe('recent_sign_in_required');

    const fresh = await person('fresh');
    const res = (await samlSignIn(p, fresh.email)).res;
    const erased = await erase(res);
    expect(erased.status, await erased.clone().text()).toBe(200);
    expect((await sql`SELECT 1 FROM "user" WHERE id = ${fresh.id}`.execute(db)).rows).toEqual([]);
    await _settleAuditWrites();
    const row = await asEveryTenant(
      db,
      sql<{ metadata: Rec }>`SELECT metadata FROM zv_audit_log
        WHERE event_type = 'user.deleted' AND resource_id = ${fresh.id}`,
    );
    expect(row.rows[0]?.metadata.confirmed_by).toBe('sso');
  });

  it('the same assertion again opens no session', async () => {
    const replayed = await person('replay');
    const p = {
      id: providers.a!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
      },
    };
    const first = await samlSignIn(p, replayed.email);
    expect(await sessionUser(first.res)).toBe(replayed.id);
    const again = await acs(p.id, first.response, first.s.relayState, first.s.cookie);
    // Its InResponseTo was spent by the first sign-in.
    expect(refusedWith(again)).toBe('invalid_saml_response: Unknown or expired request ID');
  });

  it('an assertion for another provider, an unsigned one and a wrapped one open no session', async () => {
    const b = await createSaml('Second IdP');
    providers.b = b.id;
    const mallory = await person('mallory');
    const a = {
      id: providers.a!,
      metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
    };

    // Meant for A, posted to B's ACS.
    const sa = await start(a.id);
    const forA = await assertion(a.metadataUrl, sa.requestId, mallory.email);
    expect(refusedWith(await acs(b.id, forA, sa.relayState, sa.cookie))).toBe(
      'saml_error: Invalid SAML response',
    );

    // The assertion unsigned: the response signed around it, then nothing signed at all.
    const su = await start(a.id);
    const unsigned = Buffer.from(
      await assertion(a.metadataUrl, su.requestId, mallory.email, false),
      'base64',
    ).toString();
    expect(/<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(unsigned)![0]).not.toContain(
      'Signature',
    );
    expect(unsigned).toContain('SignatureValue');
    const b64 = (xml: string) => Buffer.from(xml).toString('base64');
    expect(refusedWith(await acs(a.id, b64(unsigned), su.relayState, su.cookie))).toBe(
      'invalid_saml_response: SAML assertion signature is required',
    );
    const sn = await start(a.id);
    const bare = Buffer.from(
      await assertion(a.metadataUrl, sn.requestId, mallory.email, false),
      'base64',
    )
      .toString()
      .replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, '');
    expect(bare).not.toContain('Signature');
    expect(refusedWith(await acs(a.id, b64(bare), sn.relayState, sn.cookie))).toBe(
      'saml_error: Invalid SAML response',
    );

    // Wrapped: a forged, unsigned assertion for another person placed before the signed one.
    const sw = await start(a.id);
    const signed = Buffer.from(
      await assertion(a.metadataUrl, sw.requestId, mallory.email),
      'base64',
    ).toString();
    const original = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(signed)![0];
    const forged = original
      .replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, '')
      .replace(/ID="[^"]+"/, 'ID="_forged"')
      .replace(mallory.email, `victim-${RUN}@${DOMAIN}`);
    const wrapped = Buffer.from(signed.replace(original, forged + original)).toString('base64');
    expect(refusedWith(await acs(a.id, wrapped, sw.relayState, sw.cookie))).toBe(
      'saml_multiple_assertions: SAML response contains 2 assertions, expected exactly 1',
    );

    expect(
      (await sql`SELECT 1 FROM session WHERE "userId" = ${mallory.id}`.execute(db)).rows,
    ).toHaveLength(0);
  });

  it('an assertion posted from a browser that did not start the sign-in is refused (login CSRF)', async () => {
    const attacker = await person('attacker');
    const a = {
      id: providers.a!,
      metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
    };
    // The attacker starts a sign-in and gets an assertion for their own account…
    const s = await start(a.id);
    const forAttacker = await assertion(a.metadataUrl, s.requestId, attacker.email);
    // …and makes the victim's browser post it: no relay-state binding there.
    const victim = await acs(a.id, forAttacker, s.relayState, '');
    expect(victim.status).toBe(403);
    expect(((await victim.json()) as Rec).code).toBe('sso_state_mismatch');
    expect(victim.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
    // Nor with no RelayState at all.
    const bare = await acs(a.id, forAttacker, '', s.cookie);
    expect(bare.status).toBe(403);
    // The browser that started it still signs in.
    expect(await sessionUser(await acs(a.id, forAttacker, s.relayState, s.cookie))).toBe(
      attacker.id,
    );
  });

  it('a provider whose domain is not proven links no account and creates none; a new domain is unproven again', async () => {
    // A tenant administrator names the domain of the tenant's owner and runs an
    // IdP of their own that asserts the owner's address.
    const u = await createSaml('Unproven IdP', T_SLUG, false);
    providers.u = u.id;
    expect(u.domainVerification.verifiedAt).toBeNull();
    const owner = await person('owner', { tenant: T, tenantRole: 'owner' });
    expect(refusedWith((await samlSignIn(u, owner.email)).res)).not.toBeNull();
    expect(
      (await sql`SELECT 1 FROM account WHERE "userId" = ${owner.id}`.execute(db)).rows,
    ).toHaveLength(0);
    // The engine checks the record: none published, no proof.
    const unproven = await admin(`/${u.id}/verify-domain`, { method: 'POST' }, T_SLUG);
    expect([unproven.status, ((await unproven.json()) as Rec).code]).toEqual([
      422,
      'domain_not_verified',
    ]);
    // An unknown address in the default tenant: no account either.
    const d = await createSaml('Unproven default IdP', undefined, false);
    providers.d = d.id;
    const nobody = `nobody-${RUN}@${DOMAIN}`;
    expect(refusedWith((await samlSignIn(d, nobody)).res)).toStartWith('provider_unverified:');
    expect((await sql`SELECT 1 FROM "user" WHERE email = ${nobody}`.execute(db)).rows).toHaveLength(
      0,
    );

    // Proven, the owner of this tenant only is the tenant's to link (`mayClaim`).
    const proven = await verify(u, T_SLUG);
    expect(proven.domainVerification.verifiedAt).not.toBeNull();
    expect(await sessionUser((await samlSignIn(u, owner.email)).res)).toBe(owner.id);

    // Another domain clears the proof, with a new token to publish.
    const moved = await admin(
      `/${u.id}`,
      { method: 'PATCH', body: JSON.stringify({ domain: `other-${DOMAIN}` }) },
      T_SLUG,
    );
    const after = (await moved.json()) as Created;
    expect(after.domainVerification.verifiedAt).toBeNull();
    expect(after.domainVerification.token).not.toBe(u.domainVerification.token);
    const late = await person('late', { tenant: T });
    expect(refusedWith((await samlSignIn(u, late.email)).res)).not.toBeNull();
    expect(
      (await sql`SELECT 1 FROM account WHERE "userId" = ${late.id}`.execute(db)).rows,
    ).toHaveLength(0);
  });

  it('refuses identity-provider URLs that are not https or reach a private address', async () => {
    const oidc = (extra: Rec) =>
      admin('', {
        method: 'POST',
        body: JSON.stringify({
          protocol: 'oidc',
          name: 'Bad OIDC',
          domain: DOMAIN,
          issuer: 'https://login.microsoftonline.com/common/v2.0',
          clientId: 'x',
          clientSecret: 'y',
          authorizationUrl: 'https://login.microsoftonline.com/a',
          tokenUrl: 'https://login.microsoftonline.com/t',
          jwksUrl: 'https://login.microsoftonline.com/k',
          ...extra,
        }),
      });
    for (const extra of [
      { tokenUrl: 'http://169.254.169.254/latest/meta-data/' },
      { tokenUrl: 'https://169.254.169.254/token' },
      { jwksUrl: 'https://127.0.0.1/jwks' },
      { userinfoUrl: 'https://10.0.0.5/userinfo' },
      { issuer: 'https://127.0.0.1:1/' },
    ]) {
      const res = await oidc(extra);
      expect([JSON.stringify(extra), res.status]).toEqual([JSON.stringify(extra), 422]);
      expect(((await res.json()) as Rec).code).toBe('idp_url_refused');
    }
    for (const ssoUrl of ['javascript:alert(1)', 'data:text/html,x']) {
      const res = await admin('', {
        method: 'POST',
        body: JSON.stringify({
          protocol: 'saml',
          name: 'x',
          domain: DOMAIN,
          issuer: IDP_ENTITY,
          ssoUrl,
          certificates: [keys.cert],
        }),
      });
      expect([ssoUrl, res.status]).toEqual([ssoUrl, 400]);
    }
    const plain = await admin('', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'saml',
        name: 'x',
        domain: DOMAIN,
        issuer: IDP_ENTITY,
        ssoUrl: `http://idp.${DOMAIN}/sso`,
        certificates: [keys.cert],
      }),
    });
    expect(plain.status).toBe(422);
    // An edit is held to the same rule.
    const patched = await admin(`/${providers.a}`, {
      method: 'PATCH',
      body: JSON.stringify({ ssoUrl: 'http://idp.example.net/sso' }),
    });
    expect(patched.status).toBe(422);
  });

  it('fails closed: a sign-in path naming no provider, a link for another provider, any other write', async () => {
    const account = { providerId: providers.a!, accountId: 'x', userId: 'u' };
    await expect(
      ssoAdmitLink(db, account, { path: '/sso/callback/', params: {} }),
    ).rejects.toThrow();
    await expect(
      ssoAdmitLink(
        db,
        { ...account, providerId: 'credential' },
        {
          path: '/sso/saml2/sp/acs/:providerId',
          params: { providerId: providers.a },
        },
      ),
    ).rejects.toMatchObject({ body: { code: 'account_exists' } });
    const calls: string[] = [];
    const base = new Proxy({} as Rec, {
      get: (_t, name) => (name === 'transaction' ? undefined : () => calls.push(String(name))),
      ownKeys: () => ['findOne', 'deleteMany', 'upsert'],
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    });
    const wrapped = withEngineSsoProviders(base as never, db) as unknown as Record<
      string,
      (a: Rec) => unknown
    >;
    expect(() => wrapped.deleteMany!({ model: 'ssoProvider' })).toThrow();
    expect(() => wrapped.upsert!({ model: 'ssoProvider' })).toThrow();
    wrapped.upsert!({ model: 'user' });
    expect(calls).toEqual(['upsert']);
  });

  it('in another tenant, signs in a member only; a non-member is refused and no account is left', async () => {
    const t = await createSaml('Tenant IdP', T_SLUG);
    providers.t = t.id;
    expect(
      (
        await sql<{
          tenant_id: string;
        }>`SELECT tenant_id::text FROM zv_sso_providers WHERE id = ${t.id}::uuid`.execute(db)
      ).rows[0]?.tenant_id,
    ).toBe(T);
    const carol = await person('carol', { tenant: T });
    const bob = await person('bob');
    const stranger = `stranger-${RUN}@${DOMAIN}`;

    const ok = await samlSignIn(t, carol.email);
    expect(new URL(ok.res.headers.get('location')!, ORIGIN).searchParams.get('error')).toBeNull();
    expect(await sessionUser(ok.res)).toBe(carol.id);

    expect(refusedWith((await samlSignIn(t, bob.email)).res)).toStartWith('not_a_member:');
    expect(
      (
        await sql`SELECT 1 FROM account WHERE "userId" = ${bob.id} AND "providerId" = ${t.id}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(0);
    expect(refusedWith((await samlSignIn(t, stranger)).res)).toStartWith('not_a_member:');
    expect(
      (await sql`SELECT 1 FROM "user" WHERE email = ${stranger}`.execute(db)).rows,
    ).toHaveLength(0);

    const rows = await auditRows(t.id);
    const failed = rows.filter((r) => r.event_type === 'auth.login_failed');
    expect(failed.map((r) => [r.tenant_id, (r.metadata as Rec).reason])).toEqual([
      [T, 'not_a_member'],
      [T, 'not_a_member'],
    ]);
    expect((failed[0]!.metadata as Rec).subject_hash).toBe(idpIdentifierHash(bob.email, T));
    expect((failed[1]!.metadata as Rec).identifier_hash).toBe(idpIdentifierHash(stranger, T));
    expect(JSON.stringify(failed)).not.toContain(DOMAIN);
  });

  it('a disabled account, and an administrator of another tenant named by address, are refused', async () => {
    const t = {
      id: providers.t!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.t}`,
      },
    };
    const dave = await person('dave', { tenant: T });
    expect(await sessionUser((await samlSignIn(t, dave.email)).res)).toBe(dave.id);
    await sql`UPDATE "user" SET banned = true WHERE id = ${dave.id}`.execute(db);
    expect(refusedWith((await samlSignIn(t, dave.email)).res)).toStartWith('account_disabled:');

    // The engine's linking rule (`mayClaim`): the default tenant's provider has
    // no claim on an account that administers another tenant.
    const root = await person('root', { tenant: T, tenantRole: 'admin' });
    const a = {
      id: providers.a!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
      },
    };
    expect(refusedWith((await samlSignIn(a, root.email)).res)).toStartWith('account_exists:');
    expect(
      (await sql`SELECT 1 FROM account WHERE "userId" = ${root.id}`.execute(db)).rows,
    ).toHaveLength(0);
    const reasons = (await auditRows(providers.t!))
      .concat(await auditRows(providers.a!))
      .filter((r) => r.event_type === 'auth.login_failed')
      .map((r) => [r.user_id, (r.metadata as Rec).reason]);
    expect(reasons).toContainEqual([dave.id, 'account_disabled']);
    expect(reasons).toContainEqual([root.id, 'account_exists']);
  });

  it('OIDC: discovery at creation, then the code exchange signs a person in', async () => {
    const res = await admin('', {
      method: 'POST',
      body: JSON.stringify({
        protocol: 'oidc',
        name: 'OIDC IdP',
        domain: DOMAIN,
        issuer: oidcIssuer,
        clientId: 'zv-client',
        clientSecret: 'zv-secret',
      }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const p = (await res.json()) as Rec;
    providers.o = p.id as string;
    await verify(p as unknown as Created);
    expect(p.tokenUrl).toBe(`${oidcIssuer}/token`);
    expect(p.clientSecretSet).toBe(true);
    expect(JSON.stringify(p)).not.toContain('zv-secret');
    const stored = (
      await sql<{
        s: string;
      }>`SELECT client_secret AS s FROM zv_sso_providers WHERE id = ${providers.o}::uuid`.execute(
        db,
      )
    ).rows[0]!.s;
    expect(stored.startsWith('enc:')).toBe(true);
    // An edit reseals the secret it is given; the sign-in below opens it.
    const edited = await admin(`/${providers.o}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'OIDC IdP (renamed)', clientSecret: 'zv-secret' }),
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    expect(((await edited.json()) as Rec).name).toBe('OIDC IdP (renamed)');
    const resealed = (
      await sql<{
        s: string;
      }>`SELECT client_secret AS s FROM zv_sso_providers WHERE id = ${providers.o}::uuid`.execute(
        db,
      )
    ).rows[0]!.s;
    expect(resealed.startsWith('enc:') && resealed !== stored).toBe(true);

    const erin = await person('erin');
    const begin = await ba('/sign-in/sso', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: providers.o, callbackURL: '/after' }),
    });
    expect(begin.status, await begin.clone().text()).toBe(200);
    const authorize = new URL(((await begin.json()) as { url: string }).url);
    expect(authorize.origin + authorize.pathname).toBe(`${oidcIssuer}/authorize`);
    expect(authorize.searchParams.get('redirect_uri')).toBe(
      `${ORIGIN}/api/auth/sso/callback/${providers.o}`,
    );
    Object.assign(oidcNext, {
      sub: `oidc-${RUN}`,
      email: erin.email,
      nonce: authorize.searchParams.get('nonce') ?? undefined,
    });
    const state = encodeURIComponent(authorize.searchParams.get('state')!);
    const back = await withSessionsOf(2, () =>
      ba(`/sso/callback/${providers.o}?code=c1&state=${state}`, {
        headers: { cookie: cookiesOf(begin) },
      }),
    );
    expect(await hoursLeft(erin.id)).toEqual([2]);
    expect(back.status).toBe(302);
    expect(new URL(back.headers.get('location')!, ORIGIN).searchParams.get('error')).toBeNull();
    expect(await sessionUser(back)).toBe(erin.id);
    // The OIDC callback, like the SAML ACS, is a recent sign-in (owner 2026-12-05).
    const erinToken = (
      await sql<{ token: string }>`SELECT token FROM session WHERE "userId" = ${erin.id}`.execute(
        db,
      )
    ).rows[0]!.token;
    expect(await signInOrigin(erinToken)).toBe('sso');
    expect(await secondFactors(erin.id)).toEqual([true]);
    // The IdP's access token is stored sealed, not as the IdP sent it.
    const { accessToken } = (
      await sql<{ accessToken: string }>`SELECT "accessToken" FROM account
        WHERE "userId" = ${erin.id} AND "providerId" = ${providers.o}`.execute(db)
    ).rows[0]!;
    expect(accessToken).not.toBe('at');
    expect(await symmetricDecrypt({ key: betterAuthKey().key, data: accessToken })).toBe('at');
    const [row] = (await auditRows(providers.o)).filter(
      (r) => r.event_type === 'auth.login_success',
    );
    expect((row!.metadata as Rec).subject_hash).toBe(
      idpIdentifierHash(`oidc-${RUN}`, DEFAULT_TENANT_ID),
    );
  });

  // ADR 0087, amendment 2026-12-29: whoever made the account keeps nothing in it
  // that its owner would share.
  it('neither protocol joins an account whose address is not confirmed; confirmed, both do', async () => {
    const saml = {
      id: providers.a!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
      },
    };
    const oidc = async (email: string) => {
      const begin = await ba('/sign-in/sso', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: providers.o, callbackURL: '/after' }),
      });
      const authorize = new URL(((await begin.json()) as { url: string }).url).searchParams;
      Object.assign(oidcNext, {
        sub: `oidc-${email}`,
        email,
        nonce: authorize.get('nonce') ?? undefined,
      });
      return ba(
        `/sso/callback/${providers.o}?code=c1&state=${encodeURIComponent(authorize.get('state')!)}`,
        { headers: { cookie: cookiesOf(begin) } },
      );
    };
    for (const [tag, enter] of [
      ['squat-saml', async (email: string) => (await samlSignIn(saml, email)).res],
      ['squat-oidc', oidc],
    ] as const) {
      const who = await person(tag);
      const links = async () =>
        (await sql`SELECT 1 FROM account WHERE "userId" = ${who.id}`.execute(db)).rows.length;
      const confirm = (on: boolean) =>
        sql`UPDATE "user" SET "emailVerified" = ${on} WHERE id = ${who.id}`.execute(db);
      await confirm(false);
      expect(refusedWith(await enter(who.email)), tag).toMatch(/^account[ _]not[ _]linked:/);
      expect(await links()).toBe(0);
      await confirm(true);
      expect(await sessionUser(await enter(who.email)), tag).toBe(who.id);
      expect(await links()).toBe(1);
    }
  });

  it('an account a provider makes starts confirmed in its proven domain only', async () => {
    const saml = {
      id: providers.a!,
      serviceProvider: {
        metadataUrl: `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providers.a}`,
      },
    };
    const made: Record<string, boolean> = {};
    for (const host of [DOMAIN, `eu.${DOMAIN}`, `x${DOMAIN}`, 'elsewhere.test']) {
      const email = `new-${RUN}@${host}`;
      const { res } = await samlSignIn(saml, email);
      const id = await sessionUser(res);
      const row = await sql<{ id: string; yes: boolean }>`
        DELETE FROM "user" WHERE email = ${email} RETURNING id, "emailVerified" AS yes`.execute(db);
      expect(row.rows.map((r) => r.id)).toEqual([id!]);
      made[host] = row.rows[0]!.yes;
    }
    expect(made).toEqual({
      [DOMAIN]: true,
      [`eu.${DOMAIN}`]: true,
      [`x${DOMAIN}`]: false,
      'elsewhere.test': false,
    });
  });

  it('deleting a provider removes the accounts it linked, and it signs nobody in', async () => {
    const linked = async () =>
      (await sql`SELECT 1 FROM account WHERE "providerId" = ${providers.a}`.execute(db)).rows
        .length;
    expect(await linked()).toBeGreaterThan(0);
    const del = await admin(`/${providers.a}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await linked()).toBe(0);
    const res = await ba('/sign-in/sso', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: providers.a, callbackURL: '/after' }),
    });
    expect(res.status).toBe(404);
  });
});
