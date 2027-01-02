-- 161_session_second_factor_owed.sql
--
-- Whether the account's own second factor is still asked of this session (ADR
-- 0087, amended 2026-12-26): it was opened by a link in a mail, on an account
-- that has a factor. Refused until "secondFactor" is true, whatever the instance
-- demands. NULL = no. Written by lib/second-factor.ts as the session is created;
-- the ones already open keep what they had.

ALTER TABLE session ADD COLUMN IF NOT EXISTS "secondFactorOwed" boolean;

-- DOWN

ALTER TABLE session DROP COLUMN IF EXISTS "secondFactorOwed";
