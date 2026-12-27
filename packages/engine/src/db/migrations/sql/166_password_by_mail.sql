-- 166_password_by_mail.sql
--
-- Whether this account's password was last set by a link in a mail while the
-- account had a second factor (ADR 0087, amended 2026-12-27). A sign-in with it
-- then owes that factor, as a sign-in by the link itself does. NULL = no. Written
-- by lib/second-factor.ts: set by the reset, cleared by a change of password from
-- inside the account, or once no factor is left.

ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "passwordByMail" boolean;

-- DOWN

ALTER TABLE "user" DROP COLUMN IF EXISTS "passwordByMail";
