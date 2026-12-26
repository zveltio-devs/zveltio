-- 156_virtual_sources.sql
--
-- ADR 0088: a virtual collection whose `virtual_config.source` is `tenant` has
-- one source per tenant: its address and credential. The collection keeps what a
-- record looks like; a row here says where one tenant's records are. A tenant
-- without a row is refused (409 `virtual_source_missing`), never answered from
-- another row.
--
-- `auth_value` is sealed (`enc:v2:`, `$virtual`, ADR 0059) with the row's tenant
-- and collection in its binding: a row copied to another tenant or collection
-- does not open. `zveltio rotate-keys` reseals it.
--
-- One policy, the own node for reading too: not `zveltio_visible_tenants()`,
-- which would show a parent the sources of its units. The engine outside a
-- tenant sees every row, as in 065: that is how it knows whether any tenant has
-- a source before a collection changes mode. The request role holds no
-- privilege on it (boot revokes it as well, tenant-manager.ts).
--
-- A row goes with its tenant and with its collection. No ON UPDATE CASCADE: the
-- collection's name is in the credential's binding. Re-runnable.

CREATE TABLE IF NOT EXISTS zv_virtual_sources (
  tenant_id  uuid        NOT NULL REFERENCES zv_tenants(id) ON DELETE CASCADE,
  collection text        NOT NULL REFERENCES zvd_collections(name) ON DELETE CASCADE,
  source_url text        NOT NULL,
  auth_type  text        NOT NULL CHECK (auth_type IN ('none', 'bearer', 'api_key', 'basic')),
  auth_value text,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, collection),
  CONSTRAINT zv_virtual_sources_credential CHECK ((auth_type = 'none') = (auth_value IS NULL))
);

ALTER TABLE zv_virtual_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE zv_virtual_sources FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS zv_virtual_sources_own_tenant ON zv_virtual_sources;
CREATE POLICY zv_virtual_sources_own_tenant ON zv_virtual_sources FOR ALL
  USING (zveltio_tenant_write_ok(tenant_id)
         OR (SELECT zveltio_engine_outside_tenant('zv_virtual_sources'::regclass)))
  WITH CHECK (zveltio_tenant_write_ok(tenant_id)
              OR (SELECT zveltio_engine_outside_tenant('zv_virtual_sources'::regclass)));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zveltio_rls') THEN
    REVOKE ALL ON zv_virtual_sources FROM zveltio_rls;
  END IF;
END
$$;

-- DOWN

-- A collection left in `tenant` mode has no source any more: it is given one
-- with PUT /api/collections/:name/virtual.
DROP TABLE IF EXISTS zv_virtual_sources;
