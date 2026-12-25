-- 155_session_second_factor.sql
--
-- Whether a session has proven a second factor (ADR 0087): signed in with one,
-- or confirmed one since. NULL = no proof. Written by lib/second-factor.ts on
-- every sign-in, whether or not the instance demands it, so turning the demand on
-- asks nothing more of who already signed in with one.
--
-- `two_factor_enabled` was accepted and read by nothing. Studio's settings form
-- saved all its fields at once, so an instance may hold a value that changed
-- nothing on the day it was stored. From this release `true` locks out every
-- session without the proof; the stored value goes, so no upgrade does that.

ALTER TABLE session ADD COLUMN IF NOT EXISTS "secondFactor" boolean;

DELETE FROM zv_settings WHERE key = 'two_factor_enabled';

-- DOWN

ALTER TABLE session DROP COLUMN IF EXISTS "secondFactor";
