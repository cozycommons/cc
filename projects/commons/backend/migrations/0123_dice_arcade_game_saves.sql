-- Progress of a web game with its own save format, such as Pokémon. `rom_sha256` is the hash of the slot's name.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.arcade_vault_games
 DROP CONSTRAINT arcade_vault_games_platform_check,
 ADD CONSTRAINT arcade_vault_games_platform_check CHECK (platform IN ('gba', 'gbc', 'gb', 'nds', 'g1r'));

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0122_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0122_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=123)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_constraint WHERE conrelid='public.arcade_vault_games'::regclass
      AND conname='arcade_vault_games_platform_check' AND pg_catalog.pg_get_constraintdef(oid) LIKE '%g1r%') THEN
  RAISE EXCEPTION 'Arcade game save schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
