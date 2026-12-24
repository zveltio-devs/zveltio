-- 153_uploads.sql
--
-- ADR 0083: a large file uploads in parts that survive a lost connection
-- (tus 1.0.0, `/api/storage/uploads`). Between two requests `zv_uploads`
-- remembers the upload: who started it, how far it got, what it holds of the
-- quota. The id is the file's id once whole; finishing writes the
-- `zv_media_files` row and deletes this one in one transaction (decision 9).
--
-- Who sees a row (decision 3): its uploader alone, for every command. The
-- tenant policy every tenant table has (023's shape), and beside it one
-- RESTRICTIVE policy, 115's owning rule WITHOUT `zveltio.files_all`: a tenant
-- administrator and a colleague get nothing, an extension job (owner NULL)
-- nothing. The engine's own work, which names no actor (`zveltio.actor` not
-- `on`), keeps every row: the expiry sweep reads every tenant through
-- `withEveryTenant`, as the other sweeps do, and `zveltio_media_used_bytes`
-- reads as it.
--
-- The quota is reserved from the start (decision 5): `zveltio_media_used_bytes`
-- adds the declared `size` of the open uploads of `coalesce(owner, created_by)`,
-- so every door that asks the quota sees them. Same signature, volatility and
-- attributes as 115; `CREATE OR REPLACE` keeps its EXECUTE grant.
--
-- A deleted tenant takes its rows by cascade, and with them the only record of
-- parts still in the store: `lib/tenancy/tenant-purge.ts` removes them first,
-- with the routes (ADR 0083, Migration).
--
-- Grants: none here. The request role reaches it as it reaches
-- `zv_media_files`, by 001's default privileges and the boot grant loop
-- (`ensureRlsEnforcementRole`).
--
-- Re-runnable.

CREATE TABLE IF NOT EXISTS zv_uploads (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid        NOT NULL REFERENCES zv_tenants(id) ON DELETE CASCADE,
  -- NULL hides the row from everyone and leaves it to the sweep.
  created_by         text        REFERENCES "user"(id) ON DELETE SET NULL,
  created_by_api_key uuid        REFERENCES zv_api_keys(id) ON DELETE SET NULL,
  -- An import storing for someone else (ADR 0054), `storeForRefusal`'s `owner`.
  owner              text        REFERENCES "user"(id) ON DELETE SET NULL,
  folder_id          uuid        REFERENCES zv_media_folders(id) ON DELETE SET NULL,
  original_name      text        NOT NULL,
  type_hint          text,
  is_public          boolean     NOT NULL DEFAULT false,
  size               bigint      NOT NULL,
  received           bigint      NOT NULL DEFAULT 0,
  storage_path       text,
  mimetype           text,
  width              integer,
  height             integer,
  store_upload_id    text,
  parts              jsonb       NOT NULL DEFAULT '[]'::jsonb,
  leased_until       timestamptz,
  expires_at         timestamptz NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zv_uploads_size_positive CHECK (size > 0),
  CONSTRAINT zv_uploads_received_in_size CHECK (received BETWEEN 0 AND size)
);

CREATE INDEX IF NOT EXISTS zv_uploads_expires_at ON zv_uploads (expires_at);

ALTER TABLE zv_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE zv_uploads FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_zv_uploads ON zv_uploads;
CREATE POLICY tenant_isolation_zv_uploads ON zv_uploads AS PERMISSIVE FOR ALL TO public
  USING (tenant_id = ANY ((SELECT zveltio_visible_tenants())::uuid[]))
  WITH CHECK (zveltio_tenant_write_ok(tenant_id));

-- Not `tenant_isolation_*`: the boot reconciler rewrites that name (115).
DROP POLICY IF EXISTS uploads_uploader_only ON zv_uploads;
CREATE POLICY uploads_uploader_only ON zv_uploads AS RESTRICTIVE FOR ALL TO public
  USING ((SELECT coalesce(current_setting('zveltio.actor', true), '') <> 'on')
         OR created_by = (SELECT zveltio_media_owner())
         OR created_by_api_key = (SELECT zveltio_media_owner_key()))
  WITH CHECK ((SELECT coalesce(current_setting('zveltio.actor', true), '') <> 'on')
              OR created_by = (SELECT zveltio_media_owner())
              OR created_by_api_key = (SELECT zveltio_media_owner_key()));

-- 115's body, plus the open uploads.
CREATE OR REPLACE FUNCTION zveltio_media_used_bytes(p_tenant uuid, p_user text) RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  prev text := coalesce(current_setting('zveltio.actor', true), '');
  n bigint;
BEGIN
  PERFORM set_config('zveltio.actor', 'off', true);
  SELECT (SELECT coalesce(sum(f.size), 0)
            FROM public.zv_media_files f
           WHERE f.created_by IS NOT DISTINCT FROM p_user
             AND f.deleted_at IS NULL
             AND (p_tenant IS NULL OR f.tenant_id = p_tenant))
       + (SELECT coalesce(sum(u.size), 0)
            FROM public.zv_uploads u
           WHERE coalesce(u.owner, u.created_by) IS NOT DISTINCT FROM p_user
             AND (p_tenant IS NULL OR u.tenant_id = p_tenant))
    INTO n;
  PERFORM set_config('zveltio.actor', prev, true);
  RETURN n;
END
$$;

-- DOWN

CREATE OR REPLACE FUNCTION zveltio_media_used_bytes(p_tenant uuid, p_user text) RETURNS bigint
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, public, pg_temp
  AS $$
DECLARE
  prev text := coalesce(current_setting('zveltio.actor', true), '');
  n bigint;
BEGIN
  PERFORM set_config('zveltio.actor', 'off', true);
  SELECT coalesce(sum(f.size), 0)::bigint INTO n
    FROM public.zv_media_files f
   WHERE f.created_by IS NOT DISTINCT FROM p_user
     AND f.deleted_at IS NULL
     AND (p_tenant IS NULL OR f.tenant_id = p_tenant);
  PERFORM set_config('zveltio.actor', prev, true);
  RETURN n;
END
$$;

DROP TABLE IF EXISTS zv_uploads;
