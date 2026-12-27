-- 161_flow_steps_that_write.sql
--
-- ADR 0094: a flow step creates, updates or deletes a record, or runs an
-- extension's action, as the flow's role. The CHECK lists exactly what the
-- executor runs (EXECUTABLE_STEP_TYPES). NOT VALID as in 124: a stored
-- `query_db` step is kept, inert.
-- Re-runnable.
--
-- The CHECK is dropped to be put back wider in the same transaction: nothing it
-- refused before is let in but the four new types, which the engine below runs.
-- squawk-ignore-file ban-drop-constraint

ALTER TABLE zv_flow_steps DROP CONSTRAINT IF EXISTS zv_flow_steps_type_check;
ALTER TABLE zv_flow_steps
  ADD CONSTRAINT zv_flow_steps_type_check
  CHECK (type IN (
    'run_script',
    'send_email',
    'webhook',
    'send_notification',
    'export_collection',
    'condition',
    'create_record',
    'update_record',
    'delete_record',
    'run_action'
  ))
  NOT VALID;

-- DOWN
-- The engine before this migration does not run the four types; a stored step of
-- one stays and fails its run by name.
ALTER TABLE zv_flow_steps DROP CONSTRAINT IF EXISTS zv_flow_steps_type_check;
ALTER TABLE zv_flow_steps
  ADD CONSTRAINT zv_flow_steps_type_check
  CHECK (type IN (
    'run_script',
    'send_email',
    'webhook',
    'send_notification',
    'export_collection',
    'condition'
  ))
  NOT VALID;
