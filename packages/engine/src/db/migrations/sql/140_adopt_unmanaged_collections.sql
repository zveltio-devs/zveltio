-- 140_adopt_unmanaged_collections.sql
--
-- ADR 0054 slice 4: the unmanaged (BYOD 2.x) mode is deleted, and every
-- collection still in it is adopted in place into an ordinary managed one.
--
-- An unmanaged collection was a registry row (`is_managed = false`) served
-- from a `security_invoker` view `public.zvd_<name>` over a table of the
-- operator's (`developer/byod` 2.x, `introspectSchema`): no `tenant_id`, no
-- engine triggers, outside tenancy, row rules, column guard and masking. Here
-- each one becomes the table a collection created in Studio is: the system
-- columns, one column per field in the type its registered field claims, the
-- created_at and search indexes, the updated_at and sync-tombstone triggers,
-- and its rows copied from the view. RLS is switched on and FORCEd before the
-- commit with no permissive policy, so the table answers nothing to the
-- request role until the boot reconcile (which runs before the engine serves)
-- puts tenant isolation, collection permissions, the narrow roles' grants,
-- row-rule policies, column guard, seals, masking view and search text on it,
-- exactly as for a collection created on an older engine.
--
-- What changes for the data, said once:
--   - the rows land in the default tenant (as migration 007 and the tenant RLS
--     reconcile decided for pre-tenant rows); an unmanaged collection was
--     instance-wide, so this narrows who sees them, never widens it;
--   - a source `id` that is a uuid, unique and never NULL stays the row id;
--     any other column named like a system column (`id`, `created_at`, …) is
--     kept as the field `source_<name>`, so nothing is dropped;
--   - each value is cast to its field's type (`number` numeric, `datetime`
--     timestamptz, a zone-less timestamp, date or text read as UTC whatever
--     the server's zone, `json` jsonb; `text`
--     takes any type's text form, which is what the unmanaged field claimed);
--   - the operator's source table is NOT touched: it stays where it was, with
--     its rows; Zveltio no longer reads it. Drop it when you no longer need it.
--     It is held in SHARE mode from the first check to the commit, so no
--     write lands between the checks and the copy (a foreign table is not).
--
-- A collection that cannot be adopted exactly refuses the whole migration
-- (nothing is changed) and the message names each one and why. The way out is
-- always the same: unregister it (its view holds no data; the source table is
-- untouched), upgrade, and copy it with `zveltio adopt`.

DO $$
DECLARE
  sys CONSTANT text[] := ARRAY['id', 'created_at', 'updated_at', 'created_by', 'updated_by',
                               'tenant_id', 'search_vector', 'search_text'];
  kinds CONSTANT text[] := ARRAY['text', 'number', 'boolean', 'date', 'datetime', 'json', 'uuid'];
  c RECORD;
  col RECORD;
  src RECORD;
  v regclass;
  t text;
  tmp text;
  f jsonb;
  ftype text;
  pgtype text;
  target text;
  req boolean;
  keep_id boolean;
  defs text[];
  ins text[];
  sel text[];
  nf jsonb;
  refusals text[] := '{}';
  bypass boolean;
  tz text := current_setting('TimeZone');
BEGIN
  SELECT rolsuper OR rolbypassrls INTO bypass FROM pg_roles WHERE rolname = current_user;
  -- A zone-less value (timestamp, date, text) cast to timestamptz is read in the
  -- session zone: UTC here, so the adopted instants do not depend on the server.
  PERFORM set_config('TimeZone', 'UTC', true);

  -- Pass 1: refuse before anything is changed.
  FOR c IN SELECT name FROM zvd_collections WHERE is_managed = false ORDER BY name LOOP
    -- 44: `idx_zvd_<name>_created_at` must fit 63 bytes as written; past it the
    -- engine names indexes with a hash SQL cannot compute (lib/pg-identifier.ts).
    IF c.name !~ '^[a-z][a-z0-9_]*$' OR length(c.name) > 44 THEN
      refusals := refusals || format('%s: not a collection name the engine creates (lowercase letters, digits and _, at most 44 characters)', c.name);
      CONTINUE;
    END IF;
    v := to_regclass(format('public.%I', 'zvd_' || c.name));
    IF v IS NULL OR (SELECT relkind FROM pg_class WHERE oid = v) <> 'v' THEN
      refusals := refusals || format('%s: public.zvd_%s is not the view an import made (an import before 3.0.0-beta.102 made none, so it never served a row)', c.name, c.name);
      CONTINUE;
    END IF;
    -- Held to the commit: a write to the source between these checks and the
    -- copy (an older replica still serving the view) would be lost. Locking the
    -- view locks every table under it; a foreign table cannot be locked.
    BEGIN
      EXECUTE format('LOCK TABLE %s IN SHARE MODE', v);
    EXCEPTION WHEN OTHERS THEN
      refusals := refusals || format('%s: its source cannot be held against writes for the copy: %s', c.name, SQLERRM);
    END;
    FOR col IN
      SELECT a.attname::text AS name FROM pg_attribute a
       WHERE a.attrelid = v AND a.attnum > 0 AND NOT a.attisdropped
    LOOP
      IF col.name !~ '^[a-z][a-z0-9_]*$' THEN
        refusals := refusals || format('%s: column "%s" is not a field name the engine creates', c.name, col.name);
      ELSIF col.name = ANY (sys) AND EXISTS (
        SELECT 1 FROM pg_attribute a WHERE a.attrelid = v AND a.attname = 'source_' || col.name AND NOT a.attisdropped
      ) THEN
        refusals := refusals || format('%s: column "%s" would be kept as "source_%s", which it already has', c.name, col.name, col.name);
      END IF;
    END LOOP;
    -- Every relation under the view, through views over views: the copy must
    -- see all of its rows. Row-level security anywhere below it would hide some
    -- silently; a missing privilege only fails loudly, so it is asked of the
    -- relations the view names (depth 1).
    FOR src IN
      WITH RECURSIVE under(rel, depth) AS (
        SELECT d.refobjid, 1
          FROM pg_rewrite r
          JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
                          AND d.refclassid = 'pg_class'::regclass AND d.refobjid <> r.ev_class
         WHERE r.ev_class = v
        UNION
        SELECT d.refobjid, u.depth + 1
          FROM under u
          JOIN pg_rewrite r ON r.ev_class = u.rel
          JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
                          AND d.refclassid = 'pg_class'::regclass AND d.refobjid <> r.ev_class
         WHERE u.depth < 32
      )
      SELECT u.rel::regclass AS rel, min(u.depth) AS depth, cl.relrowsecurity AS rls,
             cl.relforcerowsecurity AS forced, pg_has_role(cl.relowner, 'MEMBER') AS owns
        FROM under u JOIN pg_class cl ON cl.oid = u.rel
       GROUP BY u.rel, cl.relrowsecurity, cl.relforcerowsecurity, cl.relowner
    LOOP
      IF src.depth = 1 AND NOT has_table_privilege(src.rel, 'SELECT') THEN
        refusals := refusals || format('%s: %s cannot read %s (GRANT SELECT ON %s TO %s, then upgrade again)', c.name, current_user, src.rel, src.rel, current_user);
      ELSIF src.rls AND NOT bypass AND (src.forced OR NOT src.owns) THEN
        refusals := refusals || format('%s: %s has row-level security, so the copy would see only some of its rows', c.name, src.rel);
      END IF;
    END LOOP;
  END LOOP;
  IF cardinality(refusals) > 0 THEN
    RAISE EXCEPTION E'Unmanaged collections cannot be adopted in place (ADR 0054); nothing was changed:\n  %\nFor each: fix the cause and upgrade again, or unregister it with DROP VIEW public.zvd_<name>; DELETE FROM zvd_collections WHERE name = ''<name>''; (the source table is not touched), upgrade, and copy it with `zveltio adopt`.',
      array_to_string(refusals, E'\n  ');
  END IF;

  -- Pass 2: adopt.
  FOR c IN SELECT name, fields FROM zvd_collections WHERE is_managed = false ORDER BY name LOOP
    t := 'zvd_' || c.name;
    v := to_regclass(format('public.%I', t));
    defs := '{}'; ins := '{}'; sel := '{}'; nf := '[]';
    keep_id := false;
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = v AND attname = 'id'
                  AND atttypid = 'uuid'::regtype AND NOT attisdropped) THEN
      -- count(DISTINCT) skips NULLs: equal counts mean unique and never NULL.
      EXECUTE format('SELECT count(*) = count(DISTINCT id) FROM %s', v) INTO keep_id;
    END IF;
    IF keep_id THEN
      ins := ins || 'id'::text;
      sel := sel || 'id'::text;
    END IF;
    FOR col IN
      SELECT a.attname::text AS name
        FROM pg_attribute a
       WHERE a.attrelid = v AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum
    LOOP
      CONTINUE WHEN keep_id AND col.name = 'id';
      SELECT e INTO f FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(c.fields) = 'array' THEN c.fields ELSE '[]'::jsonb END
      ) e WHERE e->>'name' = col.name LIMIT 1;
      ftype := coalesce(f->>'type', 'text');
      IF NOT ftype = ANY (kinds) THEN ftype := 'text'; END IF;
      -- The column types of lib/field-types (`getColumnDDL`).
      pgtype := CASE ftype WHEN 'number' THEN 'numeric' WHEN 'datetime' THEN 'timestamptz'
                           WHEN 'json' THEN 'jsonb' ELSE ftype END;
      target := CASE WHEN col.name = ANY (sys) THEN 'source_' || col.name ELSE col.name END;
      req := coalesce((f->>'required')::boolean, false);
      defs := defs || format('%I %s%s%s', target, pgtype,
                             CASE WHEN req THEN ' NOT NULL' ELSE '' END,
                             CASE WHEN ftype = 'boolean' THEN ' DEFAULT false' ELSE '' END);
      ins := ins || format('%I', target);
      sel := sel || format('%I::%s', col.name, pgtype);
      nf := nf || jsonb_build_array(
        coalesce(f, '{}'::jsonb) || jsonb_build_object(
          'name', target, 'type', ftype, 'required', req,
          'unique', false, 'indexed', false,
          'label', CASE WHEN target = col.name AND f ? 'label' THEN f->>'label'
                        ELSE initcap(replace(target, '_', ' ')) END));
    END LOOP;

    BEGIN
      -- The masking view (075) reads the old relation; the boot reconcile builds it again.
      EXECUTE format('DROP VIEW IF EXISTS %I', 'zvv_' || c.name);
      tmp := 'zv140_src_' || v::oid;
      EXECUTE format('ALTER VIEW %s RENAME TO %I', v, tmp);
      -- SYSTEM_COLUMN_DDL (lib/data/ddl-manager.ts), then the fields.
      EXECUTE format(
        'CREATE TABLE %I (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), '
        'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), '
        'created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, '
        'updated_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, '
        'tenant_id UUID NOT NULL DEFAULT COALESCE(NULLIF(current_setting(''zveltio.current_tenant'', true), '''')::uuid, ''00000000-0000-0000-0000-000000000001''::uuid)%s, '
        'search_vector tsvector)',
        t, CASE WHEN cardinality(defs) > 0 THEN ', ' || array_to_string(defs, ', ') ELSE '' END);
      IF cardinality(ins) > 0 THEN
        EXECUTE format('INSERT INTO %I (tenant_id, %s) SELECT ''00000000-0000-0000-0000-000000000001''::uuid, %s FROM %I',
                       t, array_to_string(ins, ', '), array_to_string(sel, ', '), tmp);
      ELSE
        EXECUTE format('INSERT INTO %I (tenant_id) SELECT ''00000000-0000-0000-0000-000000000001''::uuid FROM %I', t, tmp);
      END IF;
      -- Without CASCADE: a view of the operator's over it refuses, and says so.
      EXECUTE format('DROP VIEW %I', tmp);
      EXECUTE format('CREATE INDEX %I ON %I (created_at DESC)', 'idx_' || t || '_created_at', t);
      EXECUTE format('CREATE INDEX %I ON %I USING GIN (search_vector)', 'idx_' || t || '_search', t);
      EXECUTE format('CREATE OR REPLACE FUNCTION %I() RETURNS TRIGGER AS $f$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $f$ LANGUAGE plpgsql',
                     t || '_touch_updated_at');
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION %I()',
                     'update_' || t || '_updated_at', t, t || '_touch_updated_at');
      EXECUTE format('CREATE TRIGGER zv_sync_tombstone AFTER DELETE ON %I REFERENCING OLD TABLE AS zv_old_rows '
                     'FOR EACH STATEMENT EXECUTE FUNCTION zveltio_sync_tombstone()', t);
      -- Closed to the request role (granted by default privileges) until the
      -- boot reconcile writes its policies: FORCE with none answers no row.
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION E'Unmanaged collection % cannot be adopted in place (ADR 0054): %. Nothing was changed. Fix the cause and upgrade again, or unregister it with DROP VIEW public.zvd_%; DELETE FROM zvd_collections WHERE name = ''%''; (the source table is not touched), upgrade, and copy it with `zveltio adopt`.',
        c.name, SQLERRM, c.name, c.name;
    END;
    UPDATE zvd_collections SET fields = nf, is_managed = true, updated_at = now()
     WHERE name = c.name;
  END LOOP;
  PERFORM set_config('TimeZone', tz, true);
END $$;

-- An unmanaged collection cannot come back: an older replica still running
-- `introspectSchema` during a rolling upgrade is refused here. The column stays
-- one release for engines that still read it (ADR 0051 precedent) and goes with
-- the GA squash.
-- squawk-ignore-file constraint-missing-not-valid
-- Deliberate: zvd_collections holds one row per collection (tens, not
-- millions), so the scan under ACCESS EXCLUSIVE is instant, and the constraint
-- must be valid when this transaction commits, or an old replica could register
-- an unmanaged collection between the two steps.
ALTER TABLE zvd_collections ADD CONSTRAINT zvd_collections_managed_only CHECK (is_managed);
COMMENT ON COLUMN zvd_collections.is_managed IS
  'Always true since migration 140 (ADR 0054: the unmanaged mode is deleted); dropped with the GA squash.';

-- DOWN
-- The adopted collections stay managed: an older engine serves them as any
-- other, and the source tables were never touched.
ALTER TABLE zvd_collections DROP CONSTRAINT IF EXISTS zvd_collections_managed_only;
