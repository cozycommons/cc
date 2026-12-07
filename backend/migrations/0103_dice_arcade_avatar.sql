-- The movie's avatar tile per account (images/avatars/<n>.gif in the private
-- package). NULL means the default signed-in tile. 0.gif is the guest tile and
-- is never stored. The tile catalogue lives in the package, so only the shape
-- is checked here.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.arcade_profiles ADD COLUMN avatar text
 CONSTRAINT arcade_profiles_avatar_tile CHECK (avatar ~ '^[1-9][0-9]{0,3}\.gif$');

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0102_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0102_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=103) THEN
  RAISE EXCEPTION 'Arcade avatar migration missing';
 END IF;
 IF NOT EXISTS(SELECT FROM information_schema.columns
   WHERE table_schema='public' AND table_name='arcade_profiles' AND column_name='avatar') THEN
  RAISE EXCEPTION 'Arcade avatar column missing';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
