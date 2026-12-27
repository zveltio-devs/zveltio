-- What a new instance held that its first administrator tripped over.

-- `site_url` was seeded as "http://localhost:3000", and a saved address wins over
-- the instance's own (lib/site-identity.ts): every invitation of an instance whose
-- owner had not opened Settings led to the reader's own computer. Unsaved, the
-- address is the one the instance is served from. An address someone saved stays.
DELETE FROM zv_settings WHERE key = 'site_url' AND value = '"http://localhost:3000"'::jsonb;

-- Every account has the role `member`, and only a row here is offered in Studio's
-- permission matrix: what all accounts may do could be said in a file or through the
-- API, and not on the screen made for it.
INSERT INTO zv_roles (name, description)
VALUES ('member', 'Every account has this role')
ON CONFLICT (name) DO NOTHING;

-- DOWN
DELETE FROM zv_roles WHERE name = 'member' AND description = 'Every account has this role';
