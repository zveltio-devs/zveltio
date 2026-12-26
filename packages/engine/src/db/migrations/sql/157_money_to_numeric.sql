-- 157_money_to_numeric.sql
--
-- A `money` field is an exact decimal amount. Its column was Postgres `money`,
-- which is read and printed in the server's locale ("$1,250.50" whatever the
-- currency), keeps two decimals and has no place in a formula. The field type
-- makes a `numeric` column now; this converts the columns that exist.
--
-- `money::numeric` divides by the decimals of the session's `lc_monetary`. It is
-- left as it is, on purpose: that is the format the values were stored in.
--
-- The column-masking view (`zvv_<name>`, 075) depends on every column; the boot
-- reconcile builds it again, as after 108. No row rule can: a policy does not
-- cast to `money`, so its term names no column. Anything else that depends on
-- the column was made by hand; the migration fails and says so.
--
-- Copies are converted too: a column's default (`'5.50'::money` is read in the
-- locale at every insert), a field's default in the collection's definition,
-- and `zv_revisions`, whose "$1,250.50" a revert would send to a field that
-- refuses it. Only text in that one format is converted: an amount printed in
-- another locale cannot be read back with certainty and is left as it is.
--
-- RLS is lifted from the owner of `zv_revisions` for the UPDATE, as in 144:
-- under the own-node policies it would skip every tenant's rows, silently.
-- A second run changes nothing. Re-runnable.

DO $$
DECLARE
  r record;
  amount text;
BEGIN
  FOR r IN
    SELECT c.relname,
           string_agg(quote_ident(a.attname), ', ') AS cols,
           string_agg(format('ALTER COLUMN %I TYPE numeric USING %I::numeric', a.attname, a.attname), ', ') AS steps
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
     WHERE a.atttypid = 'pg_catalog.money'::regtype AND a.attnum > 0 AND NOT a.attisdropped
       AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'zvd\_%'
     GROUP BY c.relname
     ORDER BY c.relname
  LOOP
    EXECUTE format('DROP VIEW IF EXISTS public.%I', 'zvv_' || substr(r.relname, 5));
    BEGIN
      EXECUTE format('ALTER TABLE public.%I %s', r.relname, r.steps);
    EXCEPTION WHEN dependent_objects_still_exist OR feature_not_supported THEN
      RAISE EXCEPTION 'money column(s) % of % could not be converted to numeric: %. Drop what depends on them and run the migration again.',
        r.cols, r.relname, SQLERRM;
    END;
  END LOOP;

  FOR r IN
    SELECT c.relname, a.attname, pg_get_expr(d.adbin, d.adrelid) AS expr
      FROM pg_catalog.pg_attrdef d
      JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
      JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'zvd\_%'
       AND a.atttypid = 'pg_catalog.numeric'::regtype AND a.attgenerated = ''
       AND pg_get_expr(d.adbin, d.adrelid) LIKE '%::money%'
  LOOP
    EXECUTE format('SELECT ((%s)::numeric)::text', r.expr) INTO amount;
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I SET DEFAULT %s', r.relname, r.attname, amount);
  END LOOP;
END
$$;

UPDATE zvd_collections c
   SET fields = (
     SELECT jsonb_agg(
              CASE WHEN f->>'type' = 'money' AND f->>'defaultValue' ~ '^-?\$[0-9,]+(\.[0-9]+)?$'
                   THEN jsonb_set(f, '{defaultValue}', to_jsonb(translate(f->>'defaultValue', '$,', '')))
                   ELSE f END ORDER BY n)
       FROM jsonb_array_elements(c.fields) WITH ORDINALITY AS e(f, n))
 WHERE jsonb_typeof(c.fields) = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.fields) f
                WHERE f->>'type' = 'money' AND f->>'defaultValue' ~ '^-?\$[0-9,]+(\.[0-9]+)?$');

ALTER TABLE zv_revisions NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.name, f->>'name' AS field
      FROM zvd_collections c
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(c.fields) = 'array' THEN c.fields ELSE '[]'::jsonb END) f
     WHERE f->>'type' = 'money'
  LOOP
    UPDATE zv_revisions v
       SET data = CASE WHEN jsonb_typeof(v.data) = 'object' AND v.data->>r.field ~ '^-?\$[0-9,]+(\.[0-9]+)?$'
                       THEN jsonb_set(v.data, ARRAY[r.field], to_jsonb(translate(v.data->>r.field, '$,', '')))
                       ELSE v.data END,
           delta = CASE WHEN jsonb_typeof(v.delta) = 'object' AND v.delta->>r.field ~ '^-?\$[0-9,]+(\.[0-9]+)?$'
                        THEN jsonb_set(v.delta, ARRAY[r.field], to_jsonb(translate(v.delta->>r.field, '$,', '')))
                        ELSE v.delta END
     WHERE v.collection = r.name
       AND (v.data->>r.field ~ '^-?\$[0-9,]+(\.[0-9]+)?$' OR v.delta->>r.field ~ '^-?\$[0-9,]+(\.[0-9]+)?$');
  END LOOP;
END
$$;

ALTER TABLE zv_revisions FORCE ROW LEVEL SECURITY;

-- DOWN

-- Not reversed: the engine before this reads and writes a `numeric` column for a
-- `money` field too, and a column back in `money` would round to two decimals.
SELECT 1;
