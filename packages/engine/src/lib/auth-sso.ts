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
import type { BetterAuthPlugin, DBAdapter, Where } from 'better-auth';

type Hook = NonNullable<NonNullable<BetterAuthPlugin['hooks']>['before']>[number];
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { auditLog, trackAuditWrite } from './audit.js';
import { resolveTxt } from 'node:dns/promises';
import { assertPublicUrl, safeFetch } from './edge-functions/safe-fetch.js';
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
      // Every sign-in answers a request this engine made: no IdP-initiated SAML.
      allowIdpInitiated: false,
      requireTimestamps: true,
      algorithms: { onDeprecated: 'reject' },
    },
  });
  const { spMetadata, signInSSO, callbackSSO, acsEndpoint } = plugin.endpoints;
  // Typed without them, but the plugin has hooks of its own (sign-out, org).
  const own = (plugin as unknown as { hooks: { before: Hook[]; after: Hook[] } }).hooks;
  return {
    ...plugin,
    endpoints: { spMetadata, signInSSO, callbackSSO, acsEndpoint },
    hooks: {
      before: [...own.before, acsBoundToBrowser],
      after: [...own.after, bindRelayState],
    },
  };
}

// ── Login CSRF on the SAML ACS ─────────────────────────────────────────────
//
// The plugin skips its relay-state cookie check on the ACS (a cross-site POST
// carries no SameSite=Lax cookie), so an assertion an attacker obtained for
// THEIR account, with their RelayState, posted from the victim's browser signed
// the victim in as the attacker. The start of every SAML sign-in now leaves a
// cookie naming its RelayState, readable on that cross-site POST
// (SameSite=None; Secure under https), and the ACS refuses a post whose
// RelayState that browser was not given.

const relayCookie = () =>
  BASE().startsWith('https:')
    ? { name: '__Host-zv_sso_relay', secure: true, sameSite: 'none' as const }
    : { name: 'zv_sso_relay', secure: false, sameSite: 'lax' as const };

const relayDigest = (relayState: string) =>
  new Bun.CryptoHasher('sha256').update(relayState).digest('hex');

const bindRelayState: Hook = {
  matcher: (ctx: { path?: string }) => ctx.path === '/sign-in/sso',
  handler: createAuthMiddleware(async (ctx) => {
    const url = (ctx.context.returned as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string') return;
    const relayState = new URL(url).searchParams.get('RelayState');
    if (!relayState || !new URL(url).searchParams.has('SAMLRequest')) return;
    const c = relayCookie();
    ctx.setCookie(c.name, relayDigest(relayState), {
      path: '/',
      httpOnly: true,
      secure: c.secure,
      sameSite: c.sameSite,
      maxAge: 600,
    });
  }),
};

const acsBoundToBrowser: Hook = {
  matcher: (ctx: { path?: string }) => !!ctx.path?.startsWith('/sso/saml2/sp/acs/'),
  handler: createAuthMiddleware(async (ctx) => {
    const relayState = (ctx.body as { RelayState?: unknown } | undefined)?.RelayState;
    const bound = ctx.getCookie(relayCookie().name);
    if (typeof relayState !== 'string' || !relayState || bound !== relayDigest(relayState)) {
      throw new APIError('FORBIDDEN', {
        code: 'sso_state_mismatch',
        message: 'This sign-in was not started in this browser.',
      });
    }
  }),
};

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
  const trusted = await assertIdpUrl(at);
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
  // What the document names is held to the rule the issuer was.
  for (const u of Object.values(out)) if (u) await assertIdpUrl(u);
  return out;
}

/**
 * May the engine send a browser to, or fetch from, `url` on behalf of an
 * identity provider? `https:` to a public address; a trusted origin
 * (`CORS_ORIGINS`) also over `http:` and on a private address — the rule the
 * library holds its sign-in fetches to. Loopback, private, link-local and
 * cloud-metadata addresses are refused otherwise, the host's DNS answers
 * included — for a URL the engine fetches; one only a browser is sent to
 * (`fetched: false`, the SAML SSO URL) is held to the scheme rule alone.
 * Throws with the reason; answers whether the origin was trusted.
 */
export async function assertIdpUrl(url: string, fetched = true): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${url}: not a URL`);
  }
  const { getAuth } = await import('./auth.js');
  if ((await getAuth().$context).isTrustedOrigin(parsed.toString())) {
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return true;
  }
  if (parsed.protocol !== 'https:') throw new Error(`${url}: an https URL is required`);
  if (!fetched) return false;
  try {
    await assertPublicUrl(parsed.toString());
  } catch (err) {
    throw new Error(`${url}: ${(err as Error).message}`);
  }
  return false;
}

/** The DNS name whose TXT record proves a provider's domain. */
export const ssoDomainRecord = (domain: string) => `_zveltio-sso.${domain}`;

let resolveTxtFn: (name: string) => Promise<string[][]> = resolveTxt;

/** Test seam: answer TXT lookups without DNS. */
export function _setTxtResolverForTests(fn: ((name: string) => Promise<string[][]>) | null) {
  resolveTxtFn = fn ?? resolveTxt;
}

/**
 * Does `_zveltio-sso.<domain>` publish `token`? The proof that whoever runs the
 * provider controls the domain whose accounts it may link (ADR 0064). A record
 * split into strings is read joined, as DNS defines it; no record is a no.
 */
export async function domainPublishesToken(domain: string, token: string): Promise<boolean> {
  let records: string[][];
  try {
    records = await resolveTxtFn(ssoDomainRecord(domain));
  } catch {
    return false;
  }
  return records.some((parts) => parts.join('') === token);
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
  domain_verified_at: string | null;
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
           created_by, domain_verified_at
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
    // calls domain-verified, and only in that domain: the engine's own DNS proof
    // (`verifySsoDomain`). Its linking rule then decides (`ssoAdmitLink`).
    domainVerified: row.domain_verified_at !== null,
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
 * method refuses the model.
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
  // An allow list: every method of the adapter refuses the provider model,
  // whatever it is called, unless it is one of the four answered below.
  for (const [name, fn] of Object.entries(pass)) {
    if (typeof fn !== 'function' || name === 'transaction') continue;
    over[name] = (arg: { model?: string }, ...rest: unknown[]) =>
      arg?.model === MODEL ? refuse() : (fn as (...a: unknown[]) => unknown)(arg, ...rest);
  }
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

/**
 * The provider a sign-in runs through, when this hook runs inside one. A
 * sign-in path that names none is refused: no rule is skipped for want of it.
 */
function signInProvider(ctx: SsoHookCtx | undefined): string | null {
  if (!ctx?.path || !SIGN_IN_PATH.test(ctx.path)) return null;
  const id = ctx.params?.providerId;
  if (!id) throw refusal('provider_unknown', REFUSALS.provider_unknown!);
  return id;
}

/** IPs the engine resolved for requests it handed better-auth (`noteAuthRequestIp`). */
const requestIps = new WeakMap<Request, string | null>();

/** Record what `clientIpForAudit` answered for a request before better-auth handles it. */
export function noteAuthRequestIp(request: Request, ip: string | null): void {
  requestIps.set(request, ip);
}

/** What `noteAuthRequestIp` recorded for `request`. */
export const authRequestIp = (request: Request): string | null => requestIps.get(request) ?? null;

function refusal(code: string, message: string): APIError {
  return new APIError('FORBIDDEN', { code, message });
}

const REFUSALS: Record<string, string> = {
  not_a_member: 'This account is not a member of this tenant.',
  account_exists: 'This provider cannot sign in to that account.',
  account_disabled: 'This account is disabled.',
  provider_unknown: 'This sign-in provider no longer exists.',
  provider_unverified: 'This provider creates no account until its domain is verified.',
};

// Loaded on use: auth.ts imports this module, and these reach back into the
// engine's data and extension modules, which import auth.ts.
const hashOf = async (value: string, tenant: string) =>
  (await import('./extensions/index.js')).idpIdentifierHash(value, tenant);

/** The provider's tenant and whether its domain is proven, or a refusal when it is gone. */
async function providerOf(
  db: Database,
  provider: string,
): Promise<{ tenant: string; verified: boolean; domain: string }> {
  const row = await providerRow(db, provider);
  if (!row) throw refusal('provider_unknown', REFUSALS.provider_unknown!);
  return {
    tenant: row.tenant_id,
    verified: row.domain_verified_at !== null,
    domain: row.domain.toLowerCase(),
  };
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
 * whose registration gate then decides — and only once the provider's domain
 * is proven. Anywhere else the person is refused and no account is left behind
 * (ADR 0039 owner question 3).
 *
 * True when the address is in that proven domain: whoever runs it runs its
 * mailboxes, so the account starts confirmed. A provider may name an address
 * elsewhere too, and proves nothing of that one.
 */
export async function ssoAdmitAccountCreation(
  db: Database,
  user: { email?: string },
  ctx: SsoHookCtx | undefined,
): Promise<boolean> {
  const provider = signInProvider(ctx);
  if (!provider) return false;
  const { tenant, verified, domain } = await providerOf(db, provider);
  const hash = {
    identifier_hash: user.email ? await hashOf(user.email.toLowerCase(), tenant) : null,
  };
  if (!tenantAdmits(tenant, 'none')) await refuse(tenant, ctx, provider, 'not_a_member', hash);
  if (!verified) await refuse(tenant, ctx, provider, 'provider_unverified', hash);
  // The rule the plugin links an existing account by: the domain, or one under it.
  const host = user.email?.slice(user.email.lastIndexOf('@') + 1).toLowerCase();
  return host === domain || !!host?.endsWith(`.${domain}`);
}

/**
 * `account.create.before`: a provider is linked to an account — a new one, or
 * an existing one with its address — only once its domain is proven by DNS
 * (else any tenant administrator could name another domain and assert its
 * people), and only when the engine's linking rule lets
 * the provider's tenant claim it (god, an instance admin or an admin elsewhere
 * never) and the tenant admits the person.
 */
export async function ssoAdmitLink(
  db: Database,
  account: { providerId: string; accountId: string; userId: string },
  ctx: SsoHookCtx | undefined,
): Promise<void> {
  const provider = signInProvider(ctx);
  if (!provider) return;
  const { tenant, verified } = await providerOf(db, provider);
  const hashes = { subject_hash: await hashOf(account.accountId, tenant) };
  // A link for another provider than the one signing in is no link of this one.
  if (account.providerId !== provider || !verified) {
    await refuse(tenant, ctx, provider, 'account_exists', hashes, account.userId);
  }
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
  const { tenant } = await providerOf(db, provider);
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
  const { tenant } = await providerOf(db, provider);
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
