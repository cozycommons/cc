-- Games a player adds from the Saves page. The file sits in private Storage until it is removed or Fridge can take it.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.arcade_vault_games
 ADD COLUMN rom_blob uuid UNIQUE,
 ADD COLUMN rom_bytes integer CHECK (rom_bytes > 0),
 ADD CONSTRAINT arcade_vault_games_rom CHECK ((rom_blob IS NULL) = (rom_bytes IS NULL));

-- `stored` says whether the caller's file is now in use.
CREATE FUNCTION public.arcade_vault_keep_rom(p_user_id uuid, p_rom_sha256 text, p_file_name text, p_platform text,
 p_blob uuid, p_bytes integer, p_max_roms integer, p_max_games integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE game public.arcade_vault_games;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('arcade_vault:' || p_user_id::text, 0));
 SELECT * INTO game FROM public.arcade_vault_games g WHERE g.user_id = p_user_id AND g.rom_sha256 = p_rom_sha256;
 IF game.rom_blob IS NOT NULL THEN
  RETURN jsonb_build_object('id', game.id, 'stored', false);
 END IF;
 IF (SELECT count(*) FROM public.arcade_vault_games g WHERE g.user_id = p_user_id AND g.rom_blob IS NOT NULL) >= p_max_roms
  OR (game.id IS NULL AND (SELECT count(*) FROM public.arcade_vault_games g WHERE g.user_id = p_user_id) >= p_max_games) THEN
  RAISE EXCEPTION 'Vault game limit reached';
 END IF;
 INSERT INTO public.arcade_vault_games(user_id, rom_sha256, file_name, platform, rom_blob, rom_bytes)
 VALUES (p_user_id, p_rom_sha256, p_file_name, p_platform, p_blob, p_bytes)
 ON CONFLICT (user_id, rom_sha256) DO UPDATE SET rom_blob = excluded.rom_blob, rom_bytes = excluded.rom_bytes
 RETURNING * INTO game;
 RETURN jsonb_build_object('id', game.id, 'stored', true);
END $$;

-- Forgets the game file and returns it so the caller can delete it. The saves stay.
CREATE FUNCTION public.arcade_vault_drop_rom(p_user_id uuid, p_game_id bigint) RETURNS uuid
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE dropped uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('arcade_vault:' || p_user_id::text, 0));
 SELECT g.rom_blob INTO dropped FROM public.arcade_vault_games g WHERE g.id = p_game_id AND g.user_id = p_user_id;
 IF dropped IS NULL THEN RAISE EXCEPTION 'Vault game unavailable'; END IF;
 UPDATE public.arcade_vault_games g SET rom_blob = NULL, rom_bytes = NULL WHERE g.id = p_game_id AND g.user_id = p_user_id;
 RETURN dropped;
END $$;

REVOKE ALL ON FUNCTION public.arcade_vault_keep_rom(uuid, text, text, text, uuid, integer, integer, integer)
 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.arcade_vault_drop_rom(uuid, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_vault_keep_rom(uuid, text, text, text, uuid, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.arcade_vault_drop_rom(uuid, bigint) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0115_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE vault_function text;
BEGIN
 PERFORM public.arcade_0115_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=116)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_attribute WHERE attrelid='public.arcade_vault_games'::regclass
     AND attname='rom_blob' AND NOT attisdropped) THEN
  RAISE EXCEPTION 'Arcade vault game file schema contract changed';
 END IF;
 FOREACH vault_function IN ARRAY ARRAY['arcade_vault_keep_rom(uuid,text,text,text,uuid,integer,integer,integer)',
   'arcade_vault_drop_rom(uuid,bigint)'] LOOP
  IF NOT pg_catalog.has_function_privilege('service_role','public.'||vault_function,'EXECUTE')
   OR pg_catalog.has_function_privilege('anon','public.'||vault_function,'EXECUTE')
   OR pg_catalog.has_function_privilege('authenticated','public.'||vault_function,'EXECUTE') THEN
   RAISE EXCEPTION 'Arcade vault game file schema contract changed';
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
