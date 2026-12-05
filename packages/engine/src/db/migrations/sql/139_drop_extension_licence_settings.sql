-- 139_drop_extension_licence_settings.sql
--
-- ADR 0069 decision 6: the engine holds no extension licence. A paid
-- extension's licence is a registry record owned by a registry account, and the
-- engine proves that account with ZVELTIO_REGISTRY_TOKEN (environment only).
--
-- Two `zv_settings` families held secrets that nothing reads any more:
--   - `ext_license:<name>`: per-extension licence keys, sent on download under
--     a header the registry never read. The buyer's keys stay in their registry
--     account.
--   - `marketplace_auth_token`: minted locally by the retired rotate route and
--     sent nowhere; no party ever checked it.
-- A secret nothing reads is a secret a backup or a settings dump still leaks,
-- so the rows go.
--
-- `starts_with`, not LIKE: `_` is a LIKE wildcard, and `ext_license:%` would
-- also match a key such as `extXlicense:`.
--
-- `zv_license_audit` stays: no longer written, kept one release (ADR 0051
-- precedent), dropped with the GA squash.

DELETE FROM zv_settings
 WHERE starts_with(key, 'ext_license:')
    OR key = 'marketplace_auth_token';

-- DOWN

-- Not reversed: the deleted values were secrets and are gone. The engine before
-- this migration reads the keys again once an administrator re-enters them.
SELECT 1;
