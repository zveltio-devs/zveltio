-- 138_user_ban_until.sql
--
-- ADR 0066 decision 1: a ban can end. `"user".banned` (020) is a flag with no
-- end, so a Supabase ban that would have lapsed at the source (`banned_until`)
-- never lapsed here once imported. `banned_until` is its end; NULL is a ban
-- that never ends.
--
-- A user is barred when `zveltio_user_barred(banned, banned_until)`: banned and
-- either no end or an end still ahead. That function is the rule, the one
-- place it is written; the engine's TypeScript asks it (`userBarred` in
-- lib/security/sso-session.ts) wherever it read `banned` before — every session
-- created, API keys, file grants, realtime principals. No job lifts a lapsed
-- ban: the rule is asked at every request, against now().
--
-- The ban-source trigger (035) now clears `banned_until` with the ban, so an
-- end never outlives the ban it belonged to and the next ban starts without
-- one.

ALTER TABLE "user" ADD COLUMN IF NOT EXISTS banned_until timestamptz;

-- LANGUAGE sql, STABLE, no SET: the planner inlines it into the query that
-- asks, so it costs what the expression costs. Executable by PUBLIC, like any
-- function: it reads nothing.
CREATE OR REPLACE FUNCTION zveltio_user_barred(banned boolean, banned_until timestamptz)
RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT $1 IS TRUE AND ($2 IS NULL OR $2 > now()) $$;

CREATE OR REPLACE FUNCTION zveltio_user_ban_source() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.banned IS NOT TRUE THEN
    NEW.ban_source := NULL;
    NEW.banned_at := NULL;
    NEW.banned_until := NULL;
  ELSE
    NEW.ban_source := COALESCE(NEW.ban_source, 'unknown');
    IF TG_OP = 'INSERT' OR OLD.banned IS NOT TRUE THEN
      NEW.banned_at := COALESCE(NEW.banned_at, now());
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zv_user_ban_source ON "user";
CREATE TRIGGER zv_user_ban_source
  BEFORE INSERT OR UPDATE OF banned, ban_source, banned_at, banned_until ON "user"
  FOR EACH ROW EXECUTE FUNCTION zveltio_user_ban_source();

-- DOWN

-- A ban that has lapsed is lifted first: 035 cannot tell it from a ban in
-- force. One still running becomes a ban without an end (fails closed).
UPDATE "user" SET banned = false WHERE banned IS TRUE AND banned_until <= now();
DROP TRIGGER IF EXISTS zv_user_ban_source ON "user";
CREATE OR REPLACE FUNCTION zveltio_user_ban_source() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.banned IS NOT TRUE THEN
    NEW.ban_source := NULL;
    NEW.banned_at := NULL;
  ELSE
    NEW.ban_source := COALESCE(NEW.ban_source, 'unknown');
    IF TG_OP = 'INSERT' OR OLD.banned IS NOT TRUE THEN
      NEW.banned_at := COALESCE(NEW.banned_at, now());
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER zv_user_ban_source
  BEFORE INSERT OR UPDATE OF banned, ban_source, banned_at ON "user"
  FOR EACH ROW EXECUTE FUNCTION zveltio_user_ban_source();
DROP FUNCTION IF EXISTS zveltio_user_barred(boolean, timestamptz);
ALTER TABLE "user" DROP COLUMN IF EXISTS banned_until;
