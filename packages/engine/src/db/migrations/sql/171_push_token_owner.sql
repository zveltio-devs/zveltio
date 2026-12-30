-- 171_push_token_owner.sql
--
-- `zvd_push_tokens.user_id` named an account without a foreign key, unlike
-- `zv_push_subscriptions`. So the phones of a deleted account stayed in the table,
-- and a registration under way when an account is banned or reset did not wait for
-- the account's row: it could be written after the deletion of its devices, and
-- the phone went on receiving notifications.
--
-- The rows of accounts that are gone are deleted: nothing is sent for them. Both
-- tables hold one row per device or user, so checking the key under its lock is
-- short. Re-runnable.

DELETE FROM zvd_push_tokens t
 WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = t.user_id);

ALTER TABLE zvd_push_tokens DROP CONSTRAINT IF EXISTS zvd_push_tokens_user_id_fkey;
ALTER TABLE zvd_push_tokens
  ADD CONSTRAINT zvd_push_tokens_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;

-- DOWN

ALTER TABLE zvd_push_tokens DROP CONSTRAINT IF EXISTS zvd_push_tokens_user_id_fkey;
