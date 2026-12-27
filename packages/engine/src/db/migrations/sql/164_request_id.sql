-- One id for a request (lib/request-id.ts): the `traceId` of its error and the
-- X-Request-Id of its answer find its line and the functions it ran.
ALTER TABLE zv_request_logs ADD COLUMN IF NOT EXISTS request_id text;
CREATE INDEX IF NOT EXISTS idx_request_logs_request_id
  ON zv_request_logs(request_id) WHERE request_id IS NOT NULL;

ALTER TABLE zv_edge_function_logs ADD COLUMN IF NOT EXISTS request_id text;
CREATE INDEX IF NOT EXISTS idx_edge_function_logs_request_id
  ON zv_edge_function_logs(request_id) WHERE request_id IS NOT NULL;

-- DOWN
DROP INDEX IF EXISTS idx_edge_function_logs_request_id;
ALTER TABLE zv_edge_function_logs DROP COLUMN IF EXISTS request_id;
DROP INDEX IF EXISTS idx_request_logs_request_id;
ALTER TABLE zv_request_logs DROP COLUMN IF EXISTS request_id;
