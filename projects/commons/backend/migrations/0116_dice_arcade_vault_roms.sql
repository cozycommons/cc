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

-- Same as 0115, except that a full vault now drops the oldest save from the fullest day, not from the fullest game.
-- A flood of junk from a stolen device password then pushes out its own saves and leaves the real history.
CREATE OR REPLACE FUNCTION public.arcade_vault_push(p_user_id uuid, p_game_id bigint, p_save jsonb, p_daily_limit integer,
 p_total_bytes bigint, p_max_states integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 game public.arcade_vault_games;
 head public.arcade_vault_saves;
 kept public.arcade_vault_saves;
 sent public.arcade_vault_saves := jsonb_populate_record(NULL::public.arcade_vault_saves, p_save);
 old_blob uuid;
 dropped uuid[] := '{}';
 used bigint;
 hold boolean := false;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('arcade_vault:' || p_user_id::text, 0));
 SELECT * INTO game FROM public.arcade_vault_games g WHERE g.id = p_game_id AND g.user_id = p_user_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Vault game unavailable'; END IF;

 IF sent.kind = 'save' THEN
  SELECT * INTO kept FROM public.arcade_vault_saves s
   WHERE s.game_id = game.id AND s.kind = 'save' AND s.content_sha256 = sent.content_sha256;
 ELSE
  SELECT * INTO kept FROM public.arcade_vault_saves s
   WHERE s.game_id = game.id AND s.kind = 'state' AND s.file_name = sent.file_name;
 END IF;
 IF kept.id IS NOT NULL AND kept.content_sha256 = sent.content_sha256 THEN
  RETURN jsonb_build_object('save', to_jsonb(kept), 'stored', false, 'current', kept.id IS NOT DISTINCT FROM game.head_save_id,
                            'head_at', game.head_at, 'dropped_blobs', dropped);
 END IF;

 SELECT coalesce(sum(s.bytes), 0) - coalesce(kept.bytes, 0) + sent.bytes INTO used
 FROM public.arcade_vault_saves s WHERE s.user_id = p_user_id AND s.kind = sent.kind;
 IF used > p_total_bytes AND sent.kind = 'save' THEN
  WITH ranked AS (
   SELECT s.id, s.bytes, sum(s.bytes) OVER (PARTITION BY s.game_id, (s.created_at AT TIME ZONE 'UTC')::date) AS crowd
   FROM public.arcade_vault_saves s JOIN public.arcade_vault_games g ON g.id = s.game_id
   WHERE s.user_id = p_user_id AND s.kind = 'save' AND s.id IS DISTINCT FROM g.head_save_id
  ), running AS (
   SELECT r.id, r.bytes, sum(r.bytes) OVER (ORDER BY r.crowd DESC, r.id) AS freed FROM ranked r
  ), gone AS (
   DELETE FROM public.arcade_vault_saves s USING running r
   WHERE s.id = r.id AND r.freed - r.bytes < used - p_total_bytes RETURNING s.blob, s.bytes
  ) SELECT coalesce(array_agg(gone.blob), '{}'), used - coalesce(sum(gone.bytes), 0) INTO dropped, used FROM gone;
 END IF;
 IF used > p_total_bytes THEN RAISE EXCEPTION 'Vault storage limit reached'; END IF;

 IF sent.kind = 'state' THEN
  IF kept.id IS NOT NULL THEN
   old_blob := kept.blob;
   UPDATE public.arcade_vault_saves s SET blob = sent.blob, content_sha256 = sent.content_sha256, bytes = sent.bytes,
    source = sent.source, created_at = clock_timestamp() WHERE s.id = kept.id RETURNING * INTO kept;
   RETURN jsonb_build_object('save', to_jsonb(kept), 'stored', true, 'current', false, 'head_at', game.head_at,
                             'dropped_blobs', array[old_blob]);
  END IF;
  IF (SELECT count(*) FROM public.arcade_vault_saves s WHERE s.game_id = game.id AND s.kind = 'state') >= p_max_states THEN
   RAISE EXCEPTION 'Vault save state limit reached';
  END IF;
 ELSE
  IF (SELECT count(*) FROM public.arcade_vault_saves s WHERE s.user_id = p_user_id AND s.kind = 'save'
      AND s.created_at > now() - interval '1 day') >= p_daily_limit THEN
   RAISE EXCEPTION 'Vault daily limit reached';
  END IF;
  SELECT * INTO head FROM public.arcade_vault_saves s WHERE s.id = game.head_save_id;
  hold := coalesce(sent.info, '{}'::jsonb) ? 'blank' OR (head.save_count IS NOT NULL
   AND (sent.save_count IS NULL OR (sent.trainer_id = head.trainer_id AND sent.save_count <= head.save_count)));
 END IF;

 INSERT INTO public.arcade_vault_saves(game_id, user_id, kind, file_name, blob, content_sha256, bytes, save_count,
  trainer_id, info, source, held, created_at)
 VALUES (game.id, p_user_id, sent.kind, sent.file_name, sent.blob, sent.content_sha256, sent.bytes, sent.save_count,
  sent.trainer_id, coalesce(sent.info, '{}'::jsonb), sent.source, hold, clock_timestamp())
 RETURNING * INTO kept;
 IF sent.kind = 'save' AND NOT hold THEN
  UPDATE public.arcade_vault_games g SET head_save_id = kept.id,
   head_at = greatest(clock_timestamp(), g.head_at + interval '1 second')
  WHERE g.id = game.id RETURNING * INTO game;
 END IF;
 RETURN jsonb_build_object('save', to_jsonb(kept), 'stored', true, 'current', kept.id IS NOT DISTINCT FROM game.head_save_id,
                           'head_at', game.head_at, 'dropped_blobs', dropped);
END $$;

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
