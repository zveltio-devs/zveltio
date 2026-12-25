-- 154_session_expiry_setting.sql
--
-- `session_expiry_hours` was accepted and read by nothing: every session lived
-- 7 days. Studio's settings form saved all its fields at once, with 24 in this
-- one, so an instance where anyone ever pressed Save holds a 24 nobody chose.
-- From this release the setting is read (lib/session-expiry.ts); the stored value
-- goes, so no one's sessions shorten by an upgrade. Unset means 168 hours, the
-- 7 days there were.
--
-- `session_max_age_days` (a second name for the same thing) and
-- `default_collection_permissions` were read by nothing either and are no longer
-- settings.

DELETE FROM zv_settings
 WHERE key IN ('session_expiry_hours', 'session_max_age_days', 'default_collection_permissions');

-- DOWN

-- Not reversed: nothing before this migration read the values.
SELECT 1;
