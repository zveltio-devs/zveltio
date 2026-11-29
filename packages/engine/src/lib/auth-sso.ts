/**
 * Single sign-on (ADR 0064): SAML and OIDC as engine providers.
 *
 * better-auth's SSO plugin speaks the protocols — signature and anti-wrapping
 * checks, `InResponseTo` single use, assertion-ID reservation, the OIDC code
 * exchange. It is an implementation dependency and nothing more: this is the one
 * file that touches it. The engine owns everything else.
 *
 * - **The providers** are the engine's table `zv_sso_providers` (migration 137),
 *   written by its admin API under Casbin `admin`. The plugin reads them through
 *   `withEngineSsoProviders`, a projection into its own record shape, and can
 *   write none: its management endpoints are not mounted at all.
 * - **The tenant** a sign-in admits a person to is the provider row's, never one
 *   the request names (`/api/auth/*` runs in no tenant).
 * - **Who signs in** is the engine's rule, in better-auth's database hooks: a
 *   new account only where the tenant admits a person with no membership (the
 *   default tenant, behind the registration gate); an existing account linked
 *   only under the engine's linking rule (`mayClaim`, ADR 0039 d9) and only for
 *   a member; every sign-in refused to a non-member (`not_a_member`, ADR 0039
 *   owner question 3) and to a disabled account. Each refusal and each success
 *   is audited in the provider's tenant, ids only and a keyed hash of the IdP
 *   subject (ADR 0060, `idpIdentifierHash`).
 *
 * The public paths stay the engine's: `/api/auth/sign-in/sso`, the SAML ACS
 * `/api/auth/sso/saml2/sp/acs/:id`, the SP metadata and the OIDC redirect URI
 * `/api/auth/sso/callback/:id` are what identity providers are configured with,
 * so a replacement library must answer on the same paths.
 */

import { sso } from '@better-auth/sso';
import type { DBAdapter, Where } from 'better-auth';
import { APIError } from 'better-auth/api';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { auditLog, trackAuditWrite } from './audit.js';
import { safeFetch } from './edge-functions/safe-fetch.js';
import type { FieldAad } from './security/index.js';
import { membershipStanding, tenantAdmits, withTenantIsolation } from './tenancy/index.js';

/** `ZVELTIO_SSO_ENABLED=1` (or `true`): read at boot, as the plugin list is fixed then. */
export function ssoEnabled(): boolean {
  const v = process.env.ZVELTIO_SSO_ENABLED;
  return v === '1' || v === 'true';
}

/**
 * The plugin with only its sign-in endpoints: start, OIDC callback, SAML ACS,
 * SP metadata. Registration, update, deletion, listing, domain verification,
 * the shared OIDC callback and single logout are dropped from its endpoint
 * table, so neither a request nor `auth.api` can reach them; their
 * authorization is better-auth's, never the engine's (ADR 0064 d2).
 */
export function ssoPlugin() {
  const plugin = sso({
    saml: {
      enableInResponseToValidation: true,
      // ponytail: the plugin decides IdP-initiated SAML for every provider at
      // once; per provider (ADR 0064 d3) needs the engine to route it.
      allowIdpInitiated: false,
      requireTimestamps: true,
      algorithms: { onDeprecated: 'reject' },
    },
  });
  const { spMetadata, signInSSO, callbackSSO, acsEndpoint } = plugin.endpoints;
  return { ...plugin, endpoints: { spMetadata, signInSSO, callbackSSO, acsEndpoint } };
}

const BASE = () =>
  `${process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || '3000'}`}/api/auth`;

/** The engine URLs an identity provider is configured with, for provider `id`. */
export function ssoEndpoints(id: string) {
  const base = BASE();
  return {
    signIn: `${base}/sign-in/sso`,
    samlEntityId: `${base}/sso/saml2/sp/metadata?providerId=${id}`,
    samlAcsUrl: `${base}/sso/saml2/sp/acs/${id}`,
    samlMetadataUrl: `${base}/sso/saml2/sp/metadata?providerId=${id}`,
    oidcRedirectUri: `${base}/sso/callback/${id}`,
  };
}

/**
 * An OIDC issuer's endpoints, read once from its discovery document when a
 * provider is created, so a sign-in never discovers (the library would ask for
 * the issuer among the trusted origins). A public issuer is fetched through the
 * SSRF guard; one on a private address only when its origin is trusted
 * (`CORS_ORIGINS`) — the rule the library applies to the token and key fetches
 * of every sign-in.
 */
export async function discoverOidcEndpoints(issuer: string): Promise<SsoProviderConfig> {
  const at = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const { getAuth } = await import('./auth.js');
  const trusted = (await getAuth().$context).isTrustedOrigin(at);
  const res = await (trusted ? fetch : safeFetch)(at, {
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`discovery document: HTTP ${res.status} from ${at}`);
  const doc = (await res.json()) as Record<string, unknown>;
  if (
    typeof doc.issuer !== 'string' ||
    doc.issuer.replace(/\/$/, '') !== issuer.replace(/\/$/, '')
  ) {
    throw new Error('discovery document: its issuer is not the one configured');
  }
  const str = (k: string) => (typeof doc[k] === 'string' ? (doc[k] as string) : undefined);
  const out = {
    authorizationUrl: str('authorization_endpoint'),
    tokenUrl: str('token_endpoint'),
    jwksUrl: str('jwks_uri'),
    userinfoUrl: str('userinfo_endpoint'),
  };
  if (!out.authorizationUrl || !out.tokenUrl || !out.jwksUrl) {
    throw new Error(
      'discovery document: authorization_endpoint, token_endpoint or jwks_uri missing',
    );
  }
  return out;
}

/** Where a provider's OIDC client secret lives, for its `enc:v2:` envelope (ADR 0059). */
export function ssoClientSecretAad(tenant: string, id: string): FieldAad {
  return { tenant, collection: '$sso_providers', field: 'client_secret', record: id };
}

/** A row of `zv_sso_providers`, as the engine stores it. */
export interface SsoProviderRow {
  id: string;
  tenant_id: string;
  name: string;
  protocol: 'saml' | 'oidc';
  domain: string;
  issuer: string;
  config: SsoProviderConfig;
  client_secret: string | null;
  created_by: string | null;
}

/** `zv_sso_providers.config`: the engine's own names, never the library's. */
export interface SsoProviderConfig {
  // SAML
  ssoUrl?: string;
  certificates?: string[];
  nameIdFormat?: string;
  // OIDC
  clientId?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  jwksUrl?: string;
  userinfoUrl?: string;
  scopes?: string[];
  // Both: which assertion attribute or claim carries the address and the name.
  mapping?: { email?: string; name?: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function providerRow(db: Database, id: unknown): Promise<SsoProviderRow | null> {
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  const r = await sql<SsoProviderRow>`
    SELECT id::text, tenant_id::text, name, protocol, domain, issuer, config, client_secret,
           created_by
      FROM zv_sso_providers WHERE id = ${id}::uuid`.execute(db);
  return r.rows[0] ?? null;
}

/** A row in the plugin's record shape. Its config is rebuilt here on every read. */
async function projection(row: SsoProviderRow): Promise<Record<string, unknown>> {
  const c = row.config;
  const urls = ssoEndpoints(row.id);
  const common = {
    id: row.id,
    providerId: row.id,
    domain: row.domain,
    // The plugin links an existing account by address only for a provider it
    // calls domain-verified, and only in that domain. The engine's linking rule
    // then decides (`ssoAdmitLink`); the plugin's DNS proof is not used.
    domainVerified: true,
    userId: row.created_by ?? '',
  };
  if (row.protocol === 'saml') {
    return {
      ...common,
      issuer: urls.samlEntityId,
      oidcConfig: null,
      samlConfig: JSON.stringify({
        issuer: urls.samlEntityId,
        entryPoint: c.ssoUrl,
        idpMetadata: {
          entityID: row.issuer,
          cert: c.certificates,
          singleSignOnService: [
            {
              Binding: 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect',
              Location: c.ssoUrl,
            },
          ],
        },
        spMetadata: {},
        // Always: an unsigned assertion is refused, whatever the IdP sends.
        wantAssertionsSigned: true,
        ...(c.nameIdFormat ? { identifierFormat: c.nameIdFormat } : {}),
        ...(c.mapping ? { mapping: c.mapping } : {}),
      }),
    };
  }
  const { maybeDecrypt } = await import('./data/index.js');
  const clientSecret = await maybeDecrypt(
    row.client_secret,
    true,
    ssoClientSecretAad(row.tenant_id, row.id),
  );
  return {
    ...common,
    issuer: row.issuer,
    samlConfig: null,
    oidcConfig: JSON.stringify({
      issuer: row.issuer,
      clientId: c.clientId,
      clientSecret,
      discoveryEndpoint: `${row.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
      authorizationEndpoint: c.authorizationUrl,
      tokenEndpoint: c.tokenUrl,
      jwksEndpoint: c.jwksUrl,
      userInfoEndpoint: c.userinfoUrl,
      tokenEndpointAuthentication: 'client_secret_basic',
      pkce: true,
      ...(c.scopes ? { scopes: c.scopes } : {}),
      ...(c.mapping ? { mapping: c.mapping } : {}),
    }),
  };
}

/** The provider a `where` names by id, or none: by domain or anything else, none. */
function namedId(where: Where[] | undefined): string | null {
  if (!where?.length) return null;
  let id: string | null = null;
  for (const w of where) {
    if ((w.operator ?? 'eq') !== 'eq' || (w.connector ?? 'AND') !== 'AND') return null;
    if (w.field !== 'id' && w.field !== 'providerId') return null;
    if (typeof w.value !== 'string' || (id !== null && id !== w.value)) return null;
    id = w.value;
  }
  return id;
}

const MODEL = 'ssoProvider';

/**
 * better-auth's adapter, with its SSO provider model answered from the
 * engine's table. Reads by id only: a sign-in names its provider, so no lookup
 * by e-mail domain picks one tenant's provider for another's user. The plugin's
 * row lock (an update of `providerId` to itself) reads the row back; every other
 * write is refused.
 */
export function withEngineSsoProviders(adapter: DBAdapter, db: Database): DBAdapter {
  const one = async (where: Where[] | undefined) => {
    const row = await providerRow(db, namedId(where));
    return row ? projection(row) : null;
  };
  const wrapped: DBAdapter = { ...adapter };
  if (adapter.transaction) {
    wrapped.transaction = (cb) =>
      adapter.transaction((trx) => cb(withEngineSsoProviders(trx as DBAdapter, db)));
  }
  const refuse = () => {
    throw new Error('SSO providers are written by the engine admin API only');
  };
  const pass = adapter as unknown as Record<string, (arg: { model: string }) => unknown>;
  const over = wrapped as unknown as Record<string, unknown>;
  over.findOne = (arg: { model: string; where: Where[] }) =>
    arg.model === MODEL ? one(arg.where) : pass.findOne!(arg);
  over.findMany = async (arg: { model: string; where?: Where[] }) => {
    if (arg.model !== MODEL) return pass.findMany!(arg);
    const found = await one(arg.where);
    return found ? [found] : [];
  };
  over.count = async (arg: { model: string; where?: Where[] }) =>
    arg.model === MODEL ? ((await one(arg.where)) ? 1 : 0) : pass.count!(arg);
  over.update = (arg: { model: string; where: Where[]; update: Record<string, unknown> }) => {
    if (arg.model !== MODEL) return pass.update!(arg);
    const keys = Object.keys(arg.update);
    if (keys.length !== 1 || keys[0] !== 'providerId') refuse();
    return one(arg.where);
  };
  for (const name of ['create', 'delete', 'deleteMany', 'updateMany', 'consumeOne']) {
    if (typeof pass[name] !== 'function') continue;
    over[name] = (arg: { model: string }) => (arg.model === MODEL ? refuse() : pass[name]!(arg));
  }
  return wrapped;
}

// ── The engine's rules on a sign-in through a provider ─────────────────────

/** The endpoint context better-auth hands its database hooks. */
export type SsoHookCtx = {
  path?: string;
  params?: Record<string, string | undefined>;
  request?: Request;
} | null;

const SIGN_IN_PATH = /^\/sso\/(?:callback|saml2\/sp\/acs)\//;

/** The provider a sign-in runs through, when this hook runs inside one. */
function signInProvider(ctx: SsoHookCtx | undefined): string | null {
  if (!ctx?.path || !SIGN_IN_PATH.test(ctx.path)) return null;
  return ctx.params?.providerId ?? null;
}

/** IPs the engine resolved for requests it handed better-auth (`noteAuthRequestIp`). */
const requestIps = new WeakMap<Request, string | null>();

/** Record what `clientIpForAudit` answered for a request before better-auth handles it. */
export function noteAuthRequestIp(request: Request, ip: string | null): void {
  requestIps.set(request, ip);
}

function refusal(code: string, message: string): APIError {
  return new APIError('FORBIDDEN', { code, message });
}

const REFUSALS: Record<string, string> = {
  not_a_member: 'This account is not a member of this tenant.',
  account_exists: 'This provider cannot sign in to that account.',
  account_disabled: 'This account is disabled.',
  provider_unknown: 'This sign-in provider no longer exists.',
};

// Loaded on use: auth.ts imports this module, and these reach back into the
// engine's data and extension modules, which import auth.ts.
const hashOf = async (value: string, tenant: string) =>
  (await import('./extensions/sign-in.js')).idpIdentifierHash(value, tenant);

/** The provider's tenant, or a refusal when it is gone. */
async function tenantOf(db: Database, provider: string): Promise<string> {
  const row = await providerRow(db, provider);
  if (!row) throw refusal('provider_unknown', REFUSALS.provider_unknown!);
  return row.tenant_id;
}

/** The subject this provider linked to `userId`, from better-auth's account row. */
async function subjectOf(db: Database, provider: string, userId: string): Promise<string | null> {
  const r = await sql<{ subject: string }>`
    SELECT "accountId" AS subject FROM account
     WHERE "providerId" = ${provider} AND "userId" = ${userId} LIMIT 1`.execute(db);
  return r.rows[0]?.subject ?? null;
}

/** An audit row in the provider's tenant, in a transaction of its own. */
function audit(
  tenant: string,
  ctx: SsoHookCtx | undefined,
  type: 'auth.login_success' | 'auth.login_failed',
  provider: string,
  metadata: Record<string, unknown>,
  userId?: string,
): Promise<void> {
  const ip = (ctx?.request && requestIps.get(ctx.request)) ?? undefined;
  const event = {
    type,
    resourceType: 'session',
    ...(userId ? { userId } : {}),
    ...(ip ? { ip } : {}),
    metadata: {
      provider: `sso:${provider}`,
      user_agent: ctx?.request?.headers.get('user-agent') ?? undefined,
      ...metadata,
    },
  };
  return trackAuditWrite(withTenantIsolation(tenant, (trx) => auditLog(trx, event)));
}

async function refuse(
  tenant: string,
  ctx: SsoHookCtx | undefined,
  provider: string,
  reason: string,
  hashes: Record<string, string | null>,
  userId?: string,
): Promise<never> {
  await audit(tenant, ctx, 'auth.login_failed', provider, { ...hashes, reason }, userId);
  throw refusal(reason, REFUSALS[reason]!);
}

/**
 * `user.create.before`: an account is created by a sign-in only where the
 * provider's tenant admits a person with no membership — the default tenant,
 * whose registration gate then decides. Anywhere else the person is refused and
 * no account is left behind (ADR 0039 owner question 3).
 */
export async function ssoAdmitAccountCreation(
  db: Database,
  user: { email?: string },
  ctx: SsoHookCtx | undefined,
): Promise<void> {
  const provider = signInProvider(ctx);
  if (!provider) return;
  const tenant = await tenantOf(db, provider);
  if (tenantAdmits(tenant, 'none')) return;
  const hash = user.email ? await hashOf(user.email.toLowerCase(), tenant) : null;
  await refuse(tenant, ctx, provider, 'not_a_member', { identifier_hash: hash });
}

/**
 * `account.create.before`: a provider is linked to an account — a new one, or
 * an existing one with its address — only when the engine's linking rule lets
 * the provider's tenant claim it (god, an instance admin or an admin elsewhere
 * never) and the tenant admits the person.
 */
export async function ssoAdmitLink(
  db: Database,
  account: { providerId: string; accountId: string; userId: string },
  ctx: SsoHookCtx | undefined,
): Promise<void> {
  const provider = signInProvider(ctx);
  if (!provider || account.providerId !== provider) return;
  const tenant = await tenantOf(db, provider);
  const hashes = { subject_hash: await hashOf(account.accountId, tenant) };
  const { mayClaim } = await import('./identity.js');
  if (!(await mayClaim(db, account.userId, tenant))) {
    await refuse(tenant, ctx, provider, 'account_exists', hashes, account.userId);
  }
  if (!tenantAdmits(tenant, await membershipStanding(db, account.userId, tenant))) {
    await refuse(tenant, ctx, provider, 'not_a_member', hashes, account.userId);
  }
}

/**
 * `session.create.before`: every sign-in through a provider, a linked account's
 * included, needs the person admitted to the provider's tenant now; a disabled
 * account (`blocked`, decided by the caller) is refused and audited here too.
 */
export async function ssoAdmitSession(
  db: Database,
  userId: string,
  blocked: boolean,
  ctx: SsoHookCtx | undefined,
): Promise<void> {
  const provider = signInProvider(ctx);
  if (!provider) return;
  const tenant = await tenantOf(db, provider);
  const subject = await subjectOf(db, provider, userId);
  const hashes = { subject_hash: subject && (await hashOf(subject, tenant)) };
  if (blocked) await refuse(tenant, ctx, provider, 'account_disabled', hashes, userId);
  if (!tenantAdmits(tenant, await membershipStanding(db, userId, tenant))) {
    await refuse(tenant, ctx, provider, 'not_a_member', hashes, userId);
  }
}

/** `session.create.after`: the sign-in's audit row, in the provider's tenant. */
export async function ssoAuditSignIn(
  db: Database,
  userId: string,
  ctx: SsoHookCtx | undefined,
): Promise<void> {
  const provider = signInProvider(ctx);
  if (!provider) return;
  const tenant = await tenantOf(db, provider);
  const subject = await subjectOf(db, provider, userId);
  await audit(
    tenant,
    ctx,
    'auth.login_success',
    provider,
    { subject_hash: subject && (await hashOf(subject, tenant)) },
    userId,
  );
}
