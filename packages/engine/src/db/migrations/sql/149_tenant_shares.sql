-- 149_tenant_shares.sql
--
-- ADR 0080 slice a: a unit shares one collection with another unit of its tree.
-- One row = "the rows of `owner_tenant_id` in `collection` may be read (access
-- `read`) or read and written (`read_write`) by requests of `grantee_tenant_id`".
-- This slice stores and administers the rows; nothing reads them yet (no reach,
-- no policy, no data path), so a share changes no access until slice b.
--
-- Written and read only by the engine on its own role (`/api/tenants/:id/shares`,
-- the tenant move's cleanup). The request role holds no privilege on it (boot
-- revokes it, tenant-manager.ts), and it carries NO row policy: its rows name
-- two units, so no single "own node" fits, and a policy written the way the
-- engine tables' are would hide one side from the other. Not a Casbin object
-- (ADR 0002), not in schema files, not settable by extensions.
--
-- `UNIQUE (grantee, collection, owner)` is also the reach's lookup index (slice b).
-- Re-runnable.

CREATE TABLE IF NOT EXISTS zv_tenant_shares (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_tenant_id   uuid        NOT NULL REFERENCES zv_tenants(id) ON DELETE CASCADE,
  grantee_tenant_id uuid        NOT NULL REFERENCES zv_tenants(id) ON DELETE CASCADE,
  collection        text        NOT NULL REFERENCES zvd_collections(name) ON DELETE CASCADE,
  access            text        NOT NULL CHECK (access IN ('read', 'read_write')),
  expires_at        timestamptz,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zv_tenant_shares_distinct CHECK (owner_tenant_id <> grantee_tenant_id),
  CONSTRAINT zv_tenant_shares_unique UNIQUE (grantee_tenant_id, collection, owner_tenant_id)
);

CREATE INDEX IF NOT EXISTS zv_tenant_shares_owner ON zv_tenant_shares (owner_tenant_id);

COMMENT ON TABLE zv_tenant_shares IS
  'ADR 0080: owner unit shares one collection with a grantee unit of its tree. Engine-only; the request role has no privilege.';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zveltio_rls') THEN
    REVOKE ALL ON zv_tenant_shares FROM zveltio_rls;
  END IF;
END
$$;

-- DOWN

DROP TABLE IF EXISTS zv_tenant_shares;
