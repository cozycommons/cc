-- Unique, mutable Cozy Commons profile username slug (0109).
-- Gives every person a canonical, shareable, collision-free profile URL
-- across projects (e.g. /tape/@matt) while keeping display_name freeform.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.commons_profiles
 ADD COLUMN IF NOT EXISTS username text;

ALTER TABLE public.commons_profiles
 DROP CONSTRAINT IF EXISTS commons_profiles_username_check;

ALTER TABLE public.commons_profiles
 ADD CONSTRAINT commons_profiles_username_check
 CHECK (username IS NULL OR username ~ '^[a-z0-9](?:[a-z0-9_-]{0,28}[a-z0-9])$');

CREATE UNIQUE INDEX IF NOT EXISTS commons_profiles_username_uniq
 ON public.commons_profiles (username)
 WHERE username IS NOT NULL;

-- Deterministic, collision-free backfill for existing profiles.
DO $$
DECLARE
 rec record;
 base_slug text;
 candidate text;
 suffix integer;
 reserved constant text[] := ARRAY[
  'account','admin','api','arcade','bikes','chat','chefs','coach','connect','cue',
  'design','dice','fantasy','login','logout','maps','matches','playbooks','practice',
  'profile','reels','settings','share','tape','trends','trips'
 ];
BEGIN
 FOR rec IN
  SELECT user_id, display_name
  FROM public.commons_profiles
  WHERE username IS NULL
  ORDER BY created_at ASC, user_id ASC
 LOOP
  base_slug := trim(BOTH '-' FROM left(
   trim(BOTH '-' FROM regexp_replace(lower(coalesce(rec.display_name, '')), '[^a-z0-9]+', '-', 'g')),
   24
  ));
  IF base_slug IS NULL OR base_slug = '' THEN
   base_slug := 'player';
  ELSIF char_length(base_slug) < 2 THEN
   base_slug := base_slug || '-u';
  ELSIF base_slug = ANY(reserved) THEN
   base_slug := base_slug || '-u';
  END IF;

  candidate := base_slug;
  suffix := 2;
  WHILE EXISTS (SELECT 1 FROM public.commons_profiles WHERE username = candidate) LOOP
   candidate := left(base_slug, 24) || '-' || suffix::text;
   suffix := suffix + 1;
  END LOOP;

  UPDATE public.commons_profiles
  SET username = candidate
  WHERE user_id = rec.user_id;
 END LOOP;
END $$;

CREATE FUNCTION public.commons_profile_username_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 109) THEN
  RAISE EXCEPTION 'Commons profile username: migration receipt missing';
 END IF;
 IF NOT EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'commons_profiles' AND column_name = 'username'
 ) THEN
  RAISE EXCEPTION 'Commons profile username: column missing';
 END IF;
 IF NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_indexes
  WHERE schemaname = 'public' AND tablename = 'commons_profiles' AND indexname = 'commons_profiles_username_uniq'
 ) THEN
  RAISE EXCEPTION 'Commons profile username: unique index missing';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.commons_profile_username_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commons_profile_username_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0108_release_readiness;
CREATE FUNCTION public.dice_release_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0108_release_readiness();
 RETURN public.commons_profile_username_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
