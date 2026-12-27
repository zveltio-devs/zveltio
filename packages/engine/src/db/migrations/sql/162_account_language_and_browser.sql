-- 162_account_language_and_browser.sql
--
-- "user".language: the language the engine writes to this person in, one of
-- lib/account-mail-texts.ts; NULL = the instance's. An invitation carries the one
-- its mail was written in to the account it makes.
--
-- "user"."browserSeen": a browser has been learned for this account, so a sign-in
-- from another is mailed (lib/known-browser.ts). NULL = the next one is the first.

ALTER TABLE "user" ADD COLUMN IF NOT EXISTS language text;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "browserSeen" boolean;
ALTER TABLE zv_invitations ADD COLUMN IF NOT EXISTS language text;

-- DOWN

ALTER TABLE zv_invitations DROP COLUMN IF EXISTS language;
ALTER TABLE "user" DROP COLUMN IF EXISTS "browserSeen";
ALTER TABLE "user" DROP COLUMN IF EXISTS language;
