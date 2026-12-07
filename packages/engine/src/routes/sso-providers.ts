/**
 * `/api/admin/sso-providers` — a tenant's SAML and OIDC sign-in providers
 * (ADR 0064 d2). The engine's own API over its own table (`zv_sso_providers`,
 * migration 137): the request and response shapes are named here, not by the
 * library that speaks the protocols (lib/auth-sso.ts).
 *
 * A tenant administrator (Casbin `admin` in the request's tenant) manages the
 * providers of that tenant only; a provider signs people in to its tenant and
 * no other. Under `/api/admin`, so every change asks a step-up and stays on the
 * console host (ADR 0006). 404 while single sign-on is off.
 */

import { toFieldErrors } from '../lib/problem.js';
import { zValidator } from '@hono/zod-validator';
import { type Context, Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { guardAdmin, type SessionSource } from '../lib/admin-guard.js';
import { auditLog } from '../lib/audit.js';
import {
  assertIdpUrl,
  discoverOidcEndpoints,
  domainPublishesToken,
  ssoDomainRecord,
  type SsoProviderConfig,
  ssoClientSecretAad,
  ssoEnabled,
  ssoEndpoints,
} from '../lib/auth-sso.js';
import { isEncryptedValue, maybeEncrypt } from '../lib/data/index.js';
import { asEngineRole } from '../lib/role-window.js';
import { reqDb, tenantId } from '../lib/route-db.js';
import { isTenantAdmin } from '../lib/tenancy/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The scheme here; https, and the address for what the engine fetches, in `checkUrls`.
const url = z
  .string()
  .url()
  .max(2048)
  .refine((u) => /^https?:\/\//i.test(u), 'an https URL');
const domain = z
  .string()
  .max(253)
  .regex(/^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i, 'a DNS domain, e.g. example.com')
  .transform((d) => d.toLowerCase());
const mapping = z
  .object({ email: z.string().min(1).max(256), name: z.string().min(1).max(256) })
  .partial()
  .strict();
const certificate = z
  .string()
  .max(16384)
  .refine((s) => s.includes('-----BEGIN CERTIFICATE-----'), 'a PEM certificate');
const secret = z
  .string()
  .min(1)
  .max(1024)
  .refine((s) => !isEncryptedValue(s), 'clientSecret: a value cannot start with "enc:"');

const samlFields = {
  name: z.string().min(1).max(200),
  domain,
  ssoUrl: url,
  certificates: z.array(certificate).min(1).max(4),
  nameIdFormat: z.string().min(1).max(256).optional(),
  mapping: mapping.optional(),
};
const oidcFields = {
  name: z.string().min(1).max(200),
  domain,
  clientId: z.string().min(1).max(512),
  clientSecret: secret,
  authorizationUrl: url.optional(),
  tokenUrl: url.optional(),
  jwksUrl: url.optional(),
  userinfoUrl: url.optional(),
  scopes: z.array(z.string().min(1).max(128)).max(20).optional(),
  mapping: mapping.optional(),
};

/** A new provider. `issuer`: the SAML IdP entity ID, or the OIDC issuer URL. */
const CreateSchema = z.discriminatedUnion('protocol', [
  z
    .object({ protocol: z.literal('saml'), issuer: z.string().min(1).max(1024), ...samlFields })
    .strict(),
  z.object({ protocol: z.literal('oidc'), issuer: url, ...oidcFields }).strict(),
]);
/** An edit: what it names. The protocol and the issuer are the provider's identity — a new one is a new provider. */
const SamlPatch = z.object(samlFields).partial().strict();
const OidcPatch = z.object(oidcFields).partial().strict();

interface Row {
  id: string;
  name: string;
  protocol: 'saml' | 'oidc';
  domain: string;
  issuer: string;
  config: SsoProviderConfig;
  has_secret: boolean;
  domain_token: string;
  domain_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

/** What the API answers for a provider: never the secret, and the URLs the IdP is given. */
function view(r: Row) {
  const e = ssoEndpoints(r.id);
  return {
    id: r.id,
    name: r.name,
    protocol: r.protocol,
    domain: r.domain,
    issuer: r.issuer,
    ...r.config,
    ...(r.protocol === 'oidc' ? { clientSecretSet: r.has_secret } : {}),
    serviceProvider:
      r.protocol === 'saml'
        ? { entityId: e.samlEntityId, acsUrl: e.samlAcsUrl, metadataUrl: e.samlMetadataUrl }
        : { redirectUri: e.oidcRedirectUri },
    signInUrl: e.signIn,
    // Publish `token` as a TXT record at `record`, then POST /:id/verify-domain.
    // Until then the provider links no existing account and creates none.
    domainVerification: {
      record: ssoDomainRecord(r.domain),
      token: r.domain_token,
      verifiedAt: r.domain_verified_at,
    },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const COLUMNS = sql`id::text, name, protocol, domain, issuer, config,
  client_secret IS NOT NULL AS has_secret, domain_token, domain_verified_at, created_at, updated_at`;

async function findRow(trx: Database, tenant: string, id: string): Promise<Row | null> {
  if (!UUID.test(id)) return null;
  const r = await sql<Row>`SELECT ${COLUMNS} FROM zv_sso_providers
     WHERE id = ${id}::uuid AND tenant_id = ${tenant}::uuid`.execute(trx);
  return r.rows[0] ?? null;
}

/** A token to publish in DNS: not a secret, only unguessable before it is shown. */
const domainToken = () =>
  `zveltio-sso=${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url')}`;

/**
 * Every URL of a provider against the identity-provider rule (`assertIdpUrl`):
 * the SAML SSO URL a browser is sent to, the OIDC issuer and endpoints the
 * engine and the library fetch. The refusal, or null.
 */
async function checkUrls(protocol: string, issuer: string, cfg: SsoProviderConfig) {
  const fetched =
    protocol === 'oidc'
      ? [issuer, cfg.authorizationUrl, cfg.tokenUrl, cfg.jwksUrl, cfg.userinfoUrl]
      : [];
  try {
    if (protocol === 'saml' && cfg.ssoUrl) await assertIdpUrl(cfg.ssoUrl, false);
    for (const u of fetched) if (u) await assertIdpUrl(u);
    return null;
  } catch (err) {
    return { code: 'idp_url_refused', error: (err as Error).message };
  }
}

const config = (c: Record<string, unknown>): SsoProviderConfig => {
  const { name: _n, domain: _d, clientSecret: _s, protocol: _p, issuer: _i, ...rest } = c;
  return rest as SsoProviderConfig;
};

export function ssoProvidersRoutes(db: Database, auth: SessionSource): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!ssoEnabled()) return c.json({ error: 'Not found' }, 404);
    const user = await guardAdmin(c, auth, isTenantAdmin);
    if (user instanceof Response) return user;
    c.set('user', user);
    await next();
  });

  // Every statement as the engine's role, in the request's tenant transaction:
  // the request role holds nothing on the table, and the policy keeps the
  // tenant's own rows (migration 137).
  const engine = <T>(c: Context, run: (trx: Database) => Promise<T>) => {
    const trx = reqDb(c, db);
    return asEngineRole(trx, () => run(trx));
  };

  app.get('/', async (c) => {
    const rows = await engine(c, (trx) =>
      sql<Row>`SELECT ${COLUMNS} FROM zv_sso_providers
         WHERE tenant_id = ${tenantId(c)}::uuid ORDER BY created_at`.execute(trx),
    );
    return c.json({ providers: rows.rows.map(view) });
  });

  app.get('/:id', async (c) => {
    const row = await engine(c, (trx) => findRow(trx, tenantId(c), c.req.param('id')));
    return row ? c.json(view(row)) : c.json({ error: 'Not found' }, 404);
  });

  app.post('/', zValidator('json', CreateSchema), async (c) => {
    const body = c.req.valid('json');
    const tenant = tenantId(c);
    const id = crypto.randomUUID();
    let cfg = config(body);
    const refused = await checkUrls(body.protocol, body.issuer, cfg);
    if (refused) return c.json(refused, 422);
    if (body.protocol === 'oidc' && !(cfg.authorizationUrl && cfg.tokenUrl && cfg.jwksUrl)) {
      try {
        cfg = { ...(await discoverOidcEndpoints(body.issuer)), ...cfg };
      } catch (err) {
        return c.json({ code: 'oidc_discovery_failed', error: (err as Error).message }, 422);
      }
    }
    const sealed =
      body.protocol === 'oidc'
        ? await maybeEncrypt(body.clientSecret, true, ssoClientSecretAad(tenant, id))
        : null;
    const user = c.get('user');
    const row = await engine(c, async (trx) => {
      await sql`INSERT INTO zv_sso_providers
          (id, tenant_id, name, protocol, domain, issuer, config, client_secret, created_by,
           domain_token)
        VALUES (${id}::uuid, ${tenant}::uuid, ${body.name}, ${body.protocol}, ${body.domain},
                ${body.issuer}, ${JSON.stringify(cfg)}::text::jsonb, ${sealed}, ${user.id},
                ${domainToken()})`.execute(trx);
      await auditLog(trx, {
        type: 'sso_provider.created',
        userId: user.id,
        resourceId: id,
        resourceType: 'sso_provider',
        metadata: { protocol: body.protocol },
      });
      return findRow(trx, tenant, id);
    });
    return c.json(view(row!), 201);
  });

  app.patch('/:id', async (c) => {
    const tenant = tenantId(c);
    const id = c.req.param('id');
    const current = await engine(c, (trx) => findRow(trx, tenant, id));
    if (!current) return c.json({ error: 'Not found' }, 404);
    const parsed = (current.protocol === 'saml' ? SamlPatch : OidcPatch).safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return c.json({ error: 'Invalid request', errors: toFieldErrors(parsed.error.issues) }, 400);
    }
    const body = parsed.data as Record<string, unknown>;
    const cfg = { ...current.config, ...config(body) };
    const refused = await checkUrls(current.protocol, current.issuer, cfg);
    if (refused) return c.json(refused, 422);
    // A new domain is unproven: a new token, and no link until it is published.
    const domain = (body.domain as string | undefined) ?? current.domain;
    const domainChanged = domain !== current.domain;
    const secretGiven = typeof body.clientSecret === 'string';
    const sealed = secretGiven
      ? await maybeEncrypt(body.clientSecret, true, ssoClientSecretAad(tenant, id))
      : null;
    const user = c.get('user');
    const row = await engine(c, async (trx) => {
      await sql`UPDATE zv_sso_providers SET
          name = ${(body.name as string | undefined) ?? current.name},
          domain = ${domain},
          domain_token = CASE WHEN ${domainChanged} THEN ${domainToken()} ELSE domain_token END,
          domain_verified_at = CASE WHEN ${domainChanged} THEN NULL ELSE domain_verified_at END,
          config = ${JSON.stringify(cfg)}::text::jsonb,
          client_secret = CASE WHEN ${secretGiven} THEN ${sealed} ELSE client_secret END,
          updated_at = now()
        WHERE id = ${id}::uuid AND tenant_id = ${tenant}::uuid`.execute(trx);
      await auditLog(trx, {
        type: 'sso_provider.updated',
        userId: user.id,
        resourceId: id,
        resourceType: 'sso_provider',
        metadata: { fields: Object.keys(body).sort() },
      });
      return findRow(trx, tenant, id);
    });
    return c.json(view(row!));
  });

  // The DNS proof of the provider's domain (ADR 0064): its TXT record
  // `_zveltio-sso.<domain>` must hold the provider's token.
  app.post('/:id/verify-domain', async (c) => {
    const tenant = tenantId(c);
    const id = c.req.param('id');
    const current = await engine(c, (trx) => findRow(trx, tenant, id));
    if (!current) return c.json({ error: 'Not found' }, 404);
    if (!(await domainPublishesToken(current.domain, current.domain_token))) {
      return c.json(
        {
          code: 'domain_not_verified',
          error: `No TXT record ${ssoDomainRecord(current.domain)} holds this provider's token.`,
          record: ssoDomainRecord(current.domain),
          token: current.domain_token,
        },
        422,
      );
    }
    const user = c.get('user');
    const row = await engine(c, async (trx) => {
      // Only the domain and token it checked: an edit in between is not proven.
      await sql`UPDATE zv_sso_providers SET domain_verified_at = now(), updated_at = now()
        WHERE id = ${id}::uuid AND tenant_id = ${tenant}::uuid
          AND domain = ${current.domain} AND domain_token = ${current.domain_token}`.execute(trx);
      await auditLog(trx, {
        type: 'sso_provider.domain_verified',
        userId: user.id,
        resourceId: id,
        resourceType: 'sso_provider',
      });
      return findRow(trx, tenant, id);
    });
    return c.json(view(row!));
  });

  app.delete('/:id', async (c) => {
    const tenant = tenantId(c);
    const id = c.req.param('id');
    const user = c.get('user');
    if (!UUID.test(id)) return c.json({ error: 'Not found' }, 404);
    // Explicit: the row and its links go together, whatever the request's boundary.
    const gone = await db.transaction().execute((trx) =>
      asEngineRole(trx, async () => {
        const r = await sql`DELETE FROM zv_sso_providers
         WHERE id = ${id}::uuid AND tenant_id = ${tenant}::uuid RETURNING id`.execute(trx);
        if (r.rows.length === 0) return false;
        // The accounts it linked sign nobody in through it any more.
        await sql`DELETE FROM account WHERE "providerId" = ${id}`.execute(trx);
        await auditLog(trx, {
          type: 'sso_provider.deleted',
          userId: user.id,
          resourceId: id,
          resourceType: 'sso_provider',
        });
        return true;
      }),
    );
    return gone ? c.json({ deleted: true }) : c.json({ error: 'Not found' }, 404);
  });

  return app;
}
