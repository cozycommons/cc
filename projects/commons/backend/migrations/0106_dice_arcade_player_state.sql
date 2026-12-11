-- Cross-device synced player state per signed-in account (run history, finesse
-- themes, coach progress, and local mode preferences). Server stores the movie's
-- opaque versioned JSON document (bounded by application size limit); empty object
-- means nothing synced yet.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.arcade_profiles
 ADD COLUMN player_state jsonb NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT arcade_profiles_player_state_object CHECK (jsonb_typeof(player_state) = 'object'),
 ADD COLUMN state_updated_at bigint NOT NULL DEFAULT 0
  CONSTRAINT arcade_profiles_state_updated_at_nonneg CHECK (state_updated_at >= 0);

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0103_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0103_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=106) THEN
  RAISE EXCEPTION 'Arcade player_state migration missing';
 END IF;
 IF NOT EXISTS(SELECT FROM information_schema.columns
   WHERE table_schema='public' AND table_name='arcade_profiles' AND column_name='player_state')
 OR NOT EXISTS(SELECT FROM information_schema.columns
   WHERE table_schema='public' AND table_name='arcade_profiles' AND column_name='state_updated_at') THEN
  RAISE EXCEPTION 'Arcade player_state columns missing';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
