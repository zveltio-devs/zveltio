-- 137_sso_providers.sql
--
-- ADR 0064: SAML and OIDC single sign-on are engine providers. A provider is an
-- engine record bound to ONE tenant: the tenant a sign-in through it admits the
-- person to is this row's, never one the request names. Written only by the
-- engine's admin API (`/api/admin/sso-providers`, Casbin `admin`); the library
-- that speaks the protocols (better-auth's SSO plugin) reads a projection of
-- it (lib/auth-sso.ts) and never writes it, so the shape below is the engine's
-- own and outlives the library.
--
-- `issuer` is the identity provider's identity: the SAML IdP entity ID or the
-- OIDC issuer URL. `config` holds the rest of the protocol settings, no secret.
-- `client_secret` is the OIDC client secret, sealed (`enc:v2:`, `$sso_providers`,
-- ADR 0059; `zveltio rotate-keys` reseals it).
--
-- `domain` is the address domain whose existing accounts the provider may link.
-- Until `domain_verified_at` is set — the TXT record `_zveltio-sso.<domain>`
-- published `domain_token` — it links no existing account and creates none:
-- otherwise a tenant administrator could name any domain and have an IdP of
-- their own assert its people. A new domain is a new token, unverified.
--
-- Like the four tables of 065, a sign-in resolves its tenant FROM this row: the
-- engine reads it on the pool, as its own role, with no tenant set, and that
-- context sees every row (`zveltio_engine_outside_tenant`). A tenant
-- transaction sees its visible tenants and writes its own node. The request
-- role holds no privilege on it at all (boot revokes it with the credential
-- tables, tenant-manager.ts): it decides who signs in, and holds a secret.

CREATE TABLE IF NOT EXISTS zv_sso_providers (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL
                            DEFAULT NULLIF(current_setting('zveltio.current_tenant', true), '')::uuid
                            REFERENCES zv_tenants(id) ON DELETE CASCADE,
  name          text        NOT NULL,
  protocol      text        NOT NULL CHECK (protocol IN ('saml', 'oidc')),
  domain        text        NOT NULL,
  issuer        text        NOT NULL,
  config        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  client_secret text,
  domain_token  text        NOT NULL,
  domain_verified_at timestamptz,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS zv_sso_providers_tenant ON zv_sso_providers (tenant_id);

ALTER TABLE zv_sso_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE zv_sso_providers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS zv_sso_providers_tenant_select ON zv_sso_providers;
CREATE POLICY zv_sso_providers_tenant_select ON zv_sso_providers FOR SELECT
  USING (tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[])
         OR (SELECT zveltio_engine_outside_tenant('zv_sso_providers'::regclass)));

DROP POLICY IF EXISTS zv_sso_providers_tenant_insert ON zv_sso_providers;
CREATE POLICY zv_sso_providers_tenant_insert ON zv_sso_providers FOR INSERT
  WITH CHECK (zveltio_tenant_write_ok(tenant_id)
              OR (SELECT zveltio_engine_outside_tenant('zv_sso_providers'::regclass)));

DROP POLICY IF EXISTS zv_sso_providers_tenant_update ON zv_sso_providers;
CREATE POLICY zv_sso_providers_tenant_update ON zv_sso_providers FOR UPDATE
  USING (zveltio_tenant_write_ok(tenant_id)
         OR (SELECT zveltio_engine_outside_tenant('zv_sso_providers'::regclass)))
  WITH CHECK (zveltio_tenant_write_ok(tenant_id)
              OR (SELECT zveltio_engine_outside_tenant('zv_sso_providers'::regclass)));

DROP POLICY IF EXISTS zv_sso_providers_tenant_delete ON zv_sso_providers;
CREATE POLICY zv_sso_providers_tenant_delete ON zv_sso_providers FOR DELETE
  USING (zveltio_tenant_write_ok(tenant_id)
         OR (SELECT zveltio_engine_outside_tenant('zv_sso_providers'::regclass)));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zveltio_rls') THEN
    REVOKE ALL ON zv_sso_providers FROM zveltio_rls;
  END IF;
END
$$;

-- DOWN

-- The accounts a provider linked (better-auth `account` rows whose provider is
-- its id) stop signing anyone in with it; they go with the table.
DELETE FROM account
 WHERE "providerId" IN (SELECT id::text FROM zv_sso_providers);
DROP TABLE IF EXISTS zv_sso_providers;
