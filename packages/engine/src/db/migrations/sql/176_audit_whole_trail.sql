-- 176_audit_whole_trail.sql
--
-- Where the engine connects as a plain role (no superuser, no BYPASSRLS), the
-- owner of `zv_audit_log` is under its policies too, and they publish named
-- tenants only. A purged tenant's rows were missing from the instance's trail,
-- and a row forged under a tenant id that nothing names was missing from verify's
-- search for rows outside every chain: it would have had to be told the id.
--
-- The owner reads every row in a transaction that asks for the whole trail.
-- Nobody else can: the request role is not a member of the owner.
--
-- And two writers in REPEATABLE READ: the second one's snapshot does not hold the
-- entry the first one linked, so its own took the same `seq`, and the commit
-- failed on the unique key. It fails as the serialization failure it is (40001),
-- which a client of that isolation level retries.

DROP POLICY IF EXISTS audit_log_whole_trail ON zv_audit_log;
CREATE POLICY audit_log_whole_trail ON zv_audit_log FOR SELECT
  USING ((SELECT current_setting('zveltio.audit_whole_trail', true) = 'on'
             AND pg_has_role(current_user,
                             (SELECT c.relowner FROM pg_catalog.pg_class c
                               WHERE c.oid = 'public.zv_audit_log'::regclass), 'MEMBER')));

CREATE OR REPLACE FUNCTION zveltio_audit_chain_seal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('zveltio:audit-chain:' || coalesce(NEW.tenant_id::text, '')));
  IF current_setting('transaction_isolation') = 'read committed' THEN
    PERFORM zveltio_audit_chain_link(NEW);
    RETURN NULL;
  END IF;
  -- A subtransaction for each row, so only where the snapshot can be a stale one.
  BEGIN
    PERFORM zveltio_audit_chain_link(NEW);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'could not serialize access: another transaction linked an audit row to this chain'
      USING ERRCODE = 'serialization_failure';
  END;
  RETURN NULL;
END
$$;

-- DOWN

DROP POLICY IF EXISTS audit_log_whole_trail ON zv_audit_log;

CREATE OR REPLACE FUNCTION zveltio_audit_chain_seal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('zveltio:audit-chain:' || coalesce(NEW.tenant_id::text, '')));
  PERFORM zveltio_audit_chain_link(NEW);
  RETURN NULL;
END
$$;
