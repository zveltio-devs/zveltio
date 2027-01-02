-- 171_push_token_owner.sql
--
-- `zvd_push_tokens.user_id` named an account without a foreign key, unlike
-- `zv_push_subscriptions`. So the phones of a deleted account stayed in the table,
-- and a registration under way when an account is banned or reset did not wait for
-- the account's row: it could be written after the deletion of its devices, and
-- the phone went on receiving notifications.
--
-- NOT VALID: it holds for every new row at once, without a scan under a lock that
-- stops writes to "user". 172 removes the old rows of accounts that are gone and
-- validates it, in a transaction of its own. In this order no row can slip in
-- between that would make the validation fail.
--
-- The DROP is only for a second run: the constraint is new here.
-- squawk-ignore-file ban-drop-constraint

ALTER TABLE zvd_push_tokens DROP CONSTRAINT IF EXISTS zvd_push_tokens_user_id_fkey;
ALTER TABLE zvd_push_tokens
  ADD CONSTRAINT zvd_push_tokens_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE NOT VALID;

-- DOWN

ALTER TABLE zvd_push_tokens DROP CONSTRAINT IF EXISTS zvd_push_tokens_user_id_fkey;
