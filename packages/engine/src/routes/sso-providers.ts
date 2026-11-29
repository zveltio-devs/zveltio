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

import { zValidator } from '@hono/zod-validator';
import { type Context, Hono } from 'hono';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { guardAdmin } from '../lib/admin-guard.js';
import { auditLog } from '../lib/audit.js';
import {
  discoverOidcEndpoints,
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
const url = z.string().url().max(2048);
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
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const COLUMNS = sql`id::text, name, protocol, domain, issuer, config,
  client_secret IS NOT NULL AS has_secret, created_at, updated_at`;

async function findRow(trx: Database, tenant: string, id: string): Promise<Row | null> {
  if (!UUID.test(id)) return null;
  const r = await sql<Row>`SELECT ${COLUMNS} FROM zv_sso_providers
     WHERE id = ${id}::uuid AND tenant_id = ${tenant}::uuid`.execute(trx);
  return r.rows[0] ?? null;
}

const config = (c: Record<string, unknown>): SsoProviderConfig => {
  const { name: _n, domain: _d, clientSecret: _s, protocol: _p, issuer: _i, ...rest } = c;
  return rest as SsoProviderConfig;
};

// biome-ignore lint/suspicious/noExplicitAny: routes hold better-auth as any (lib/admin-guard.ts SessionSource)
export function ssoProvidersRoutes(db: Database, auth: any): Hono {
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
          (id, tenant_id, name, protocol, domain, issuer, config, client_secret, created_by)
        VALUES (${id}::uuid, ${tenant}::uuid, ${body.name}, ${body.protocol}, ${body.domain},
                ${body.issuer}, ${JSON.stringify(cfg)}::text::jsonb, ${sealed}, ${user.id})`.execute(
        trx,
      );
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
      return c.json({ error: 'Invalid request', issues: parsed.error.issues }, 400);
    }
    const body = parsed.data as Record<string, unknown>;
    const cfg = { ...current.config, ...config(body) };
    const secretGiven = typeof body.clientSecret === 'string';
    const sealed = secretGiven
      ? await maybeEncrypt(body.clientSecret, true, ssoClientSecretAad(tenant, id))
      : null;
    const user = c.get('user');
    const row = await engine(c, async (trx) => {
      await sql`UPDATE zv_sso_providers SET
          name = ${(body.name as string | undefined) ?? current.name},
          domain = ${(body.domain as string | undefined) ?? current.domain},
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
