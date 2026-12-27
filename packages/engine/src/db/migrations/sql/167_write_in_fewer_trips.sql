-- 167_write_in_fewer_trips.sql
--
-- Two steps of every data write, each a single statement where it was three or
-- four: a round trip each, on a transaction that holds a connection meanwhile.

-- The revision of a write (`afterWrite`, lib/data/write-pipeline.ts). It may fail
-- without failing the write, so it ran between SAVEPOINT and RELEASE; the
-- exception block is the same savepoint. As the caller: the policies and grants
-- on zv_revisions decide as they did. The JSON comes as text and is read inside the
-- block, so one that Postgres refuses is caught with the rest. Returns what went wrong, NULL when nothing.
CREATE OR REPLACE FUNCTION zveltio_log_revision(
  p_collection text,
  p_record text,
  p_action text,
  p_data text,
  p_delta text,
  p_user text,
  p_tenant uuid,
  p_actor_tenant uuid
) RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO zv_revisions
    (collection, record_id, action, data, delta, user_id, tenant_id, actor_tenant_id)
  VALUES
    (p_collection, p_record, p_action, p_data::jsonb, p_delta::jsonb, p_user, p_tenant, p_actor_tenant);
  RETURN NULL;
-- A timeout too: OTHERS leaves it out, and it was caught.
EXCEPTION WHEN query_canceled OR OTHERS THEN
  RETURN SQLSTATE || ' ' || SQLERRM;
END;
$$;

-- Who hears of a write: the unit's active webhooks and data-triggered flows for
-- `p_event` on `p_collection` (`subscribers`, lib/webhooks.ts). The request role
-- may read neither table, so it steps out of that role for the two reads and back
-- in, as `asEngineRole` does (lib/role-window.ts). The path is pinned because the
-- reads run as the engine: a table of the caller's own must not stand in for them.
-- Not for another unit than the transaction's own: a caller under the request
-- role that names one is refused.
CREATE OR REPLACE FUNCTION zveltio_change_subscribers(
  p_tenant uuid,
  p_event text,
  p_trigger text,
  p_collection text,
  OUT hooks jsonb,
  OUT flows text[],
  OUT chain text
)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role text := current_setting('role');
BEGIN
  IF v_role <> 'none'
     AND p_tenant::text IS DISTINCT FROM current_setting('zveltio.current_tenant', true) THEN
    RAISE EXCEPTION 'the subscribers of another tenant than the transaction''s'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('role', 'none', true);

  SELECT jsonb_agg(jsonb_build_object('id', w.id, 'retry_attempts', w.retry_attempts))
    INTO hooks
    FROM public.zvd_webhooks w
   WHERE w.active = true
     AND w.tenant_id = p_tenant
     AND (w.events @> ARRAY[p_event] OR w.events @> ARRAY['*'])
     AND (w.collections IS NULL OR cardinality(w.collections) = 0
          OR w.collections @> ARRAY[p_collection] OR w.collections @> ARRAY['*']);

  IF p_trigger IS NOT NULL THEN
    -- A `trigger_config` stored as a JSON string holding the object is unwrapped.
    SELECT array_agg(f.id::text) INTO flows
      FROM public.zv_flows f
     WHERE f.is_active = true
       AND f.tenant_id = p_tenant
       AND f.trigger_type = p_trigger
       AND (CASE WHEN jsonb_typeof(f.trigger_config) = 'string'
                 THEN (f.trigger_config #>> '{}')::jsonb
                 ELSE f.trigger_config END)->>'collection' = p_collection;
  END IF;
  chain := current_setting('zveltio.flow_chain', true);

  PERFORM set_config('role', v_role, true);
END;
$$;

-- DOWN

DROP FUNCTION IF EXISTS zveltio_change_subscribers(uuid, text, text, text);
DROP FUNCTION IF EXISTS zveltio_log_revision(text, text, text, text, text, text, uuid, uuid);
