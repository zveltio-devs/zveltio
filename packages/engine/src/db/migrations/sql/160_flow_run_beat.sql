-- 160_flow_run_beat.sql
--
-- A flow run is marked done by the process executing it. When that process died,
-- the row said 'running' until the nightly clean-up, for up to a day. The process
-- now writes the time here every few seconds while the run goes on
-- (`lib/flows/run-beat.ts`), so any other process sees within minutes that a run
-- has nobody behind it. NULL: a run started by an engine that does not write it.
-- That run keeps the old rule, six hours.
-- Re-runnable.

ALTER TABLE zv_flow_runs ADD COLUMN IF NOT EXISTS beat_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_zv_flow_runs_running ON zv_flow_runs (beat_at) WHERE status = 'running';

-- DOWN

DROP INDEX IF EXISTS idx_zv_flow_runs_running;
ALTER TABLE zv_flow_runs DROP COLUMN IF EXISTS beat_at;
