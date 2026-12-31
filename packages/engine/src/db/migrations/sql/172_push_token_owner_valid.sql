-- 172_push_token_owner_valid.sql
--
-- The phones of accounts that are gone: nothing is sent for them, and they are
-- personal data of somebody who was deleted. Then the key of 171 is validated,
-- under a lock that stops no reads or writes. Re-runnable.

DELETE FROM zvd_push_tokens t
 WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = t.user_id);

ALTER TABLE zvd_push_tokens VALIDATE CONSTRAINT zvd_push_tokens_user_id_fkey;

-- DOWN

-- Not reversed: the deleted rows named accounts that no longer exist.
SELECT 1;
