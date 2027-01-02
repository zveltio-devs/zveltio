-- 170_confirm_invited_addresses.sql
--
-- A password reset by mail takes the second factors out of an account whose
-- address was never confirmed (ADR 0087, amendment 2026-12-29). Up to
-- v3.0.0-beta.156 accepting an invitation did not confirm the address, so that
-- was nearly every invited account, administrators included: their mailbox alone
-- would have passed their second factor.
--
-- Confirmed here:
--   - an account an invitation MADE. An address that had an account could not
--     accept one then, so nobody else can have registered it first. An existing
--     account could accept on a build between that release and this one, and stays
--     as it is: it is older than the acceptance, where an account the invitation
--     made is a fraction of a second old (both times come from the engine's clock).
--     Not one whose address changed since: the invitation was for the other.
--   - the instance owner, whose address counts as confirmed.
--
-- A self-registered account, or one imported without `email_verified`, stays
-- unconfirmed: that is what the amendment is about. Re-runnable.

UPDATE "user" u
   SET "emailVerified" = true
 WHERE NOT u."emailVerified"
   AND (u.role = 'god'
        OR EXISTS (
          SELECT 1 FROM zv_invitations i
           WHERE i.accepted_by = u.id
             AND lower(i.email) = lower(u.email)
             AND u."createdAt" > i.accepted_at - interval '1 minute'));

-- DOWN

-- Not reversed: which of them were confirmed here is not kept, and an account
-- unconfirmed again would lose its second factors at a reset.
SELECT 1;
