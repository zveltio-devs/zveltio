-- 169_open_file_permit.sql
--
-- A second permit an administrator gives on ONE field (ADR 0106), beside the one
-- of 168:
--
--   open_file   a record opens the file it owns in this field to whoever may
--               read the record (`GET /api/data/:collection/:id/files/:field`)
--
-- The CHECK is dropped to be put back wider in the same transaction: nothing it
-- refused before is let in but the one new value. NOT VALID and never
-- validated: every stored row passed the narrower CHECK, and Postgres enforces
-- this one on every later write.
-- squawk-ignore-file ban-drop-constraint

ALTER TABLE zv_field_permits DROP CONSTRAINT IF EXISTS zv_field_permits_permit_check;
ALTER TABLE zv_field_permits ADD CONSTRAINT zv_field_permits_permit_check
  CHECK (permit IN ('link_unreadable', 'open_file')) NOT VALID;

-- DOWN

DELETE FROM zv_field_permits WHERE permit = 'open_file';
ALTER TABLE zv_field_permits DROP CONSTRAINT IF EXISTS zv_field_permits_permit_check;
ALTER TABLE zv_field_permits ADD CONSTRAINT zv_field_permits_permit_check
  CHECK (permit IN ('link_unreadable'));
