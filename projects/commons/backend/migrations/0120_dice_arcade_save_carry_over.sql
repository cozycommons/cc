-- Cartridge codes on vault games so a new hack version suggests carrying over from an earlier one.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.arcade_vault_games
 ADD COLUMN cartridge_code text CHECK (cartridge_code ~ '^[A-Z0-9]{4}$');

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0119_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0119_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=120)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid='public.arcade_vault_games'::regclass
     AND attname='cartridge_code' AND NOT attisdropped) THEN
  RAISE EXCEPTION 'Arcade save carry-over schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
