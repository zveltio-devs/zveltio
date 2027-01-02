-- 177_last_before_baseline.sql
--
-- What the beta chain still owed before one baseline replaces it.
--
-- 1. The six tables of `insights` (ADR 0051, slice 4). Its route and its page
--    left in an earlier release, which said how to export them (`pg_dump -t`);
--    nothing reads or writes them. The saved queries of Studio are another
--    table, which stays. The rows are not kept: DOWN makes the tables again,
--    empty.
--
-- 2. The role `zveltio_coll_exempt`. Migration 125 took the exemption out of
--    every function, so the engine grants it to no one and nothing here reads
--    it. Roles belong to the cluster, and an engine from before 125 may still
--    serve another database there: it granted the role to its extensions' own
--    (NOLOGIN) roles, so while one of those is a member the role stays. A role
--    the engine may not drop stays too, and means nothing.
--
-- 3. A many-to-many relation records CASCADE, what its junction's keys do
--    (ADR 0079 d8). Every write path did it; now the table refuses any other.
--
-- squawk-ignore-file ban-drop-table, constraint-missing-not-valid
-- The six tables have had no reader or writer since their route left. And
-- `zvd_relations` has one row for each relation: the check reads them at once.

DROP TABLE IF EXISTS zvd_panel_cache, zvd_dashboard_shares, zvd_dashboard_subscriptions,
  zvd_insight_saved_queries, zv_panels, zv_dashboards;

DO $retire$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members a
                   JOIN pg_catalog.pg_roles g ON g.oid = a.roleid
                   JOIN pg_catalog.pg_roles m ON m.oid = a.member
                  WHERE g.rolname = 'zveltio_coll_exempt' AND NOT m.rolcanlogin) THEN
    DROP ROLE IF EXISTS zveltio_coll_exempt;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'zveltio: role zveltio_coll_exempt kept (%)', SQLERRM;
END
$retire$;

UPDATE zvd_relations SET on_delete = 'CASCADE'
 WHERE type = 'm2m' AND on_delete IS DISTINCT FROM 'CASCADE';

ALTER TABLE zvd_relations ADD CONSTRAINT zvd_relations_m2m_cascade
  CHECK (type <> 'm2m' OR on_delete IS NOT DISTINCT FROM 'CASCADE');

-- DOWN

ALTER TABLE zvd_relations DROP CONSTRAINT IF EXISTS zvd_relations_m2m_cascade;

DO $restore$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'zveltio_coll_exempt') THEN
    CREATE ROLE zveltio_coll_exempt NOLOGIN;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'zveltio: role zveltio_coll_exempt not restored (%)', SQLERRM;
END
$restore$;

CREATE TABLE zv_dashboards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    icon text DEFAULT 'BarChart'::text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    last_viewed_at timestamp with time zone,
    view_count integer DEFAULT 0 NOT NULL,
    layout jsonb DEFAULT '[]'::jsonb NOT NULL,
    is_public boolean DEFAULT false NOT NULL,
    tenant_id uuid DEFAULT COALESCE((NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text))::uuid, '00000000-0000-0000-0000-000000000001'::uuid)
);

ALTER TABLE zv_dashboards FORCE ROW LEVEL SECURITY;

CREATE TABLE zv_panels (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    dashboard_id uuid NOT NULL,
    name text,
    type text DEFAULT 'table'::text NOT NULL,
    query text DEFAULT ''::text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    position_x integer DEFAULT 0 NOT NULL,
    position_y integer DEFAULT 0 NOT NULL,
    width integer DEFAULT 6 NOT NULL,
    height integer DEFAULT 4 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_executed_at timestamp with time zone,
    avg_execution_ms integer,
    error_count integer DEFAULT 0 NOT NULL,
    "position" jsonb DEFAULT '{}'::jsonb NOT NULL,
    refresh_interval integer,
    title text
);

CREATE TABLE zvd_dashboard_shares (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    dashboard_id uuid NOT NULL,
    shared_with_user_id text,
    shared_with_role text,
    permission text DEFAULT 'view'::text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT zvd_dashboard_shares_permission_check CHECK ((permission = ANY (ARRAY['view'::text, 'edit'::text])))
);

CREATE TABLE zvd_dashboard_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    dashboard_id uuid NOT NULL,
    user_id text NOT NULL,
    email text NOT NULL,
    frequency text DEFAULT 'weekly'::text NOT NULL,
    day_of_week integer,
    hour_of_day integer DEFAULT 8 NOT NULL,
    last_sent_at timestamp with time zone,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT zvd_dashboard_subscriptions_frequency_check CHECK ((frequency = ANY (ARRAY['daily'::text, 'weekly'::text, 'monthly'::text])))
);

CREATE TABLE zvd_insight_saved_queries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    query text NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    is_public boolean DEFAULT false NOT NULL,
    use_count integer DEFAULT 0 NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    tenant_id uuid DEFAULT COALESCE((NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text))::uuid, '00000000-0000-0000-0000-000000000001'::uuid) NOT NULL
);

ALTER TABLE zvd_insight_saved_queries FORCE ROW LEVEL SECURITY;

CREATE TABLE zvd_panel_cache (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    panel_id uuid NOT NULL,
    result jsonb DEFAULT '[]'::jsonb NOT NULL,
    row_count integer DEFAULT 0 NOT NULL,
    executed_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '00:05:00'::interval) NOT NULL,
    execution_ms integer DEFAULT 0 NOT NULL
);

ALTER TABLE zv_dashboards
    ADD CONSTRAINT zv_dashboards_pkey PRIMARY KEY (id);

ALTER TABLE zv_panels
    ADD CONSTRAINT zv_panels_pkey PRIMARY KEY (id);

ALTER TABLE zvd_dashboard_shares
    ADD CONSTRAINT zvd_dashboard_shares_dashboard_id_shared_with_role_key UNIQUE (dashboard_id, shared_with_role);

ALTER TABLE zvd_dashboard_shares
    ADD CONSTRAINT zvd_dashboard_shares_dashboard_id_shared_with_user_id_key UNIQUE (dashboard_id, shared_with_user_id);

ALTER TABLE zvd_dashboard_shares
    ADD CONSTRAINT zvd_dashboard_shares_pkey PRIMARY KEY (id);

ALTER TABLE zvd_dashboard_subscriptions
    ADD CONSTRAINT zvd_dashboard_subscriptions_dashboard_id_user_id_key UNIQUE (dashboard_id, user_id);

ALTER TABLE zvd_dashboard_subscriptions
    ADD CONSTRAINT zvd_dashboard_subscriptions_pkey PRIMARY KEY (id);

ALTER TABLE zvd_insight_saved_queries
    ADD CONSTRAINT zvd_insight_saved_queries_pkey PRIMARY KEY (id);

ALTER TABLE zvd_panel_cache
    ADD CONSTRAINT zvd_panel_cache_panel_id_key UNIQUE (panel_id);

ALTER TABLE zvd_panel_cache
    ADD CONSTRAINT zvd_panel_cache_pkey PRIMARY KEY (id);

CREATE INDEX idx_panel_cache_expires ON zvd_panel_cache USING btree (expires_at);
CREATE INDEX idx_panels_dashboard ON zv_panels USING btree (dashboard_id, position_y, position_x);
CREATE INDEX idx_saved_queries_tags ON zvd_insight_saved_queries USING gin (tags);
CREATE INDEX idx_zv_dashboards_tenant ON zv_dashboards USING btree (tenant_id);
CREATE INDEX idx_zv_dashboards_tenant_created ON zv_dashboards USING btree (tenant_id, created_at DESC);
CREATE INDEX idx_zvd_insight_saved_queries_tenant ON zvd_insight_saved_queries USING btree (tenant_id);
CREATE INDEX idx_zvd_insight_saved_queries_tenant_created ON zvd_insight_saved_queries USING btree (tenant_id, created_at DESC);

ALTER TABLE zv_dashboards
    ADD CONSTRAINT zv_dashboards_created_by_fkey FOREIGN KEY (created_by) REFERENCES "user"(id) ON DELETE SET NULL;

ALTER TABLE zv_panels
    ADD CONSTRAINT zv_panels_dashboard_id_fkey FOREIGN KEY (dashboard_id) REFERENCES zv_dashboards(id) ON DELETE CASCADE;

ALTER TABLE zvd_dashboard_shares
    ADD CONSTRAINT zvd_dashboard_shares_dashboard_id_fkey FOREIGN KEY (dashboard_id) REFERENCES zv_dashboards(id) ON DELETE CASCADE;

ALTER TABLE zvd_dashboard_subscriptions
    ADD CONSTRAINT zvd_dashboard_subscriptions_dashboard_id_fkey FOREIGN KEY (dashboard_id) REFERENCES zv_dashboards(id) ON DELETE CASCADE;

ALTER TABLE zvd_panel_cache
    ADD CONSTRAINT zvd_panel_cache_panel_id_fkey FOREIGN KEY (panel_id) REFERENCES zv_panels(id) ON DELETE CASCADE;

CREATE POLICY tenant_isolation_zv_dashboards ON zv_dashboards USING ((tenant_id = ANY (( SELECT zveltio_visible_tenants() AS zveltio_visible_tenants)::uuid[]))) WITH CHECK (zveltio_tenant_write_ok(tenant_id));

CREATE POLICY tenant_isolation_zvd_insight_saved_queries ON zvd_insight_saved_queries USING ((tenant_id = ANY (( SELECT zveltio_visible_tenants() AS zveltio_visible_tenants)::uuid[]))) WITH CHECK (zveltio_tenant_write_ok(tenant_id));

CREATE POLICY tenant_own_node_delete ON zv_dashboards AS RESTRICTIVE FOR DELETE USING ((zveltio_tenant_write_ok(tenant_id) OR ( SELECT (NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text) IS NULL))));

CREATE POLICY tenant_own_node_delete ON zvd_insight_saved_queries AS RESTRICTIVE FOR DELETE USING ((zveltio_tenant_write_ok(tenant_id) OR ( SELECT (NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text) IS NULL))));

CREATE POLICY tenant_own_node_update ON zv_dashboards AS RESTRICTIVE FOR UPDATE USING ((zveltio_tenant_write_ok(tenant_id) OR ( SELECT (NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text) IS NULL))));

CREATE POLICY tenant_own_node_update ON zvd_insight_saved_queries AS RESTRICTIVE FOR UPDATE USING ((zveltio_tenant_write_ok(tenant_id) OR ( SELECT (NULLIF(current_setting('zveltio.current_tenant'::text, true), ''::text) IS NULL))));

ALTER TABLE zv_dashboards ENABLE ROW LEVEL SECURITY;

ALTER TABLE zvd_insight_saved_queries ENABLE ROW LEVEL SECURITY;

DO $grants$
BEGIN
  GRANT SELECT, INSERT, UPDATE, DELETE ON zv_dashboards, zv_panels, zvd_dashboard_shares,
    zvd_dashboard_subscriptions, zvd_insight_saved_queries, zvd_panel_cache
    TO zveltio_rls;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'zveltio: no role zveltio_rls to grant to';
END
$grants$;
