-- Remembers which save each phone last sent or loaded, so a phone that missed a newer save cannot replace it.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- `synced_save_id` is the last save this device had while it was the current one, and `sent_save_id` the last it sent. A device
-- may replace either, so one that was held goes on when the player chooses its save. Neither has a foreign key: a save that
-- was dropped is still not the current one.
CREATE TABLE public.arcade_vault_device_saves (
 device_id uuid NOT NULL REFERENCES public.arcade_vault_tokens(id) ON DELETE CASCADE,
 game_id bigint NOT NULL REFERENCES public.arcade_vault_games(id) ON DELETE CASCADE,
 synced_save_id bigint,
 sent_save_id bigint NOT NULL,
 PRIMARY KEY (device_id, game_id)
);
CREATE INDEX arcade_vault_device_saves_game ON public.arcade_vault_device_saves(game_id);
ALTER TABLE public.arcade_vault_device_saves ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_vault_device_saves FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.arcade_vault_device_saves TO service_role;

-- A player with one phone keeps syncing without a hold, because only that phone can have sent the current save.
INSERT INTO public.arcade_vault_device_saves(device_id, game_id, synced_save_id, sent_save_id)
SELECT t.id, g.id, s.id, s.id FROM public.arcade_vault_games g
 JOIN public.arcade_vault_saves s ON s.id = g.head_save_id AND s.source = 'device'
 JOIN public.arcade_vault_tokens t ON t.user_id = g.user_id AND t.created_at <= s.created_at
WHERE (SELECT count(*) FROM public.arcade_vault_tokens o WHERE o.user_id = g.user_id) = 1;

-- Does nothing unless the device, the game and the save all belong to this player.
CREATE FUNCTION public.arcade_vault_device_has(p_user_id uuid, p_device_id uuid, p_game_id bigint, p_save_id bigint,
 p_synced boolean) RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
 INSERT INTO public.arcade_vault_device_saves AS d (device_id, game_id, synced_save_id, sent_save_id)
 SELECT t.id, s.game_id, CASE WHEN p_synced THEN s.id END, s.id
 FROM public.arcade_vault_tokens t JOIN public.arcade_vault_saves s ON s.user_id = t.user_id
 WHERE t.id = p_device_id AND t.user_id = p_user_id AND s.id = p_save_id AND s.game_id = p_game_id AND s.kind = 'save'
 ON CONFLICT (device_id, game_id) DO UPDATE SET
  synced_save_id = coalesce(EXCLUDED.synced_save_id, d.synced_save_id), sent_save_id = EXCLUDED.sent_save_id;
$$;
REVOKE ALL ON FUNCTION public.arcade_vault_device_has(uuid, uuid, bigint, bigint, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_vault_device_has(uuid, uuid, bigint, bigint, boolean) TO service_role;

-- Same as 0119, and a push with `device_id` is held when the current save is neither of the two that device may replace.
-- For a device that never sent or loaded one, a Generation 3 counter still decides, and without a counter the push is held.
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
 blank boolean := coalesce(sent.info, '{}'::jsonb) ? 'blank';
 based_on bigint := (p_save ->> 'based_on')::bigint;
 chosen boolean := coalesce((p_save ->> 'chosen')::boolean, false);
 device uuid := (p_save ->> 'device_id')::uuid;
 device_has public.arcade_vault_device_saves;
 autosave public.arcade_vault_saves;
 known boolean;
 moves boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('arcade_vault:' || p_user_id::text, 0));
 SELECT * INTO game FROM public.arcade_vault_games g WHERE g.id = p_game_id AND g.user_id = p_user_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Vault game unavailable'; END IF;

 IF sent.kind = 'save' THEN
  SELECT * INTO head FROM public.arcade_vault_saves s WHERE s.id = game.head_save_id;
  hold := NOT chosen AND (blank OR (head.save_count IS NOT NULL
   AND (sent.save_count IS NULL OR (sent.trainer_id = head.trainer_id AND sent.save_count <= head.save_count))));
  IF based_on <> game.head_save_id THEN hold := true; END IF;
  IF device IS NOT NULL AND head.id IS NOT NULL THEN
   SELECT * INTO device_has FROM public.arcade_vault_device_saves d WHERE d.device_id = device AND d.game_id = game.id;
   hold := hold OR CASE WHEN device_has.device_id IS NULL THEN head.save_count IS NULL
    ELSE head.id IS DISTINCT FROM device_has.synced_save_id AND head.id <> device_has.sent_save_id END;
  END IF;
  SELECT * INTO kept FROM public.arcade_vault_saves s
   WHERE s.game_id = game.id AND s.kind = 'save' AND s.content_sha256 = sent.content_sha256;
 ELSE
  SELECT * INTO kept FROM public.arcade_vault_saves s
   WHERE s.game_id = game.id AND s.kind = 'state' AND s.file_name = sent.file_name;
 END IF;
 known := kept.id IS NOT NULL AND kept.content_sha256 = sent.content_sha256;
 moves := known AND kept.source = 'play' AND sent.source <> 'play';

 IF sent.kind = 'save' AND sent.source = 'play' AND sent.save_count IS NULL AND NOT blank AND NOT chosen THEN
  SELECT * INTO autosave FROM public.arcade_vault_saves s
   WHERE s.id = based_on AND s.game_id = game.id AND s.kind = 'save' AND s.source = 'play' AND s.save_count IS NULL
    AND s.launched_at = sent.launched_at AND s.autosave_since > now() - interval '10 minutes';
 END IF;

 SELECT coalesce(sum(s.bytes), 0) + CASE WHEN moves THEN kept.bytes
   ELSE sent.bytes - coalesce(kept.bytes, 0) - coalesce(autosave.bytes, 0) END INTO used
 FROM public.arcade_vault_saves s
 WHERE s.user_id = p_user_id AND s.kind = sent.kind AND (s.source = 'play') = (sent.source = 'play');
 IF used > p_total_bytes AND sent.kind = 'save' AND (moves OR NOT known) THEN
  WITH ranked AS (
   SELECT s.id, s.bytes, sum(s.bytes) OVER (PARTITION BY s.game_id, (s.created_at AT TIME ZONE 'UTC')::date) AS crowd
   FROM public.arcade_vault_saves s JOIN public.arcade_vault_games g ON g.id = s.game_id
   WHERE s.user_id = p_user_id AND s.kind = 'save' AND (s.source = 'play') = (sent.source = 'play')
    AND s.id IS DISTINCT FROM g.head_save_id
    AND s.id IS DISTINCT FROM autosave.id
  ), running AS (
   SELECT r.id, r.bytes, sum(r.bytes) OVER (ORDER BY r.crowd DESC, r.id DESC) AS freed FROM ranked r
  ), gone AS (
   DELETE FROM public.arcade_vault_saves s USING running r
   WHERE s.id = r.id AND r.freed - r.bytes < used - p_total_bytes
    AND (SELECT max(e.freed) FROM running e) >= used - p_total_bytes RETURNING s.blob, s.bytes
  ) SELECT coalesce(array_agg(gone.blob), '{}'), used - coalesce(sum(gone.bytes), 0) INTO dropped, used FROM gone;
 END IF;

 IF moves AND used <= p_total_bytes THEN
  UPDATE public.arcade_vault_saves s SET source = sent.source, autosave_since = NULL, launched_at = NULL
  WHERE s.id = kept.id RETURNING * INTO kept;
 END IF;
 IF known THEN
  IF based_on IS NOT NULL AND NOT hold AND kept.id IS DISTINCT FROM game.head_save_id THEN
   UPDATE public.arcade_vault_saves s SET held = false WHERE s.id = kept.id RETURNING * INTO kept;
   UPDATE public.arcade_vault_games g SET head_save_id = kept.id,
    head_at = greatest(clock_timestamp(), g.head_at + interval '1 second')
   WHERE g.id = game.id RETURNING * INTO game;
  END IF;
  IF sent.kind = 'save' AND device IS NOT NULL THEN
   PERFORM public.arcade_vault_device_has(p_user_id, device, game.id, kept.id,
    kept.id IS NOT DISTINCT FROM game.head_save_id);
  END IF;
  RETURN jsonb_build_object('save', to_jsonb(kept), 'stored', false, 'current', kept.id IS NOT DISTINCT FROM game.head_save_id,
                            'head_at', game.head_at, 'dropped_blobs', dropped);
 END IF;

 IF used > p_total_bytes THEN RAISE EXCEPTION 'Vault storage limit reached'; END IF;

 IF sent.kind = 'state' THEN
  IF kept.id IS NOT NULL THEN
   old_blob := kept.blob;
   UPDATE public.arcade_vault_saves s SET blob = sent.blob, content_sha256 = sent.content_sha256,
    file_sha256 = sent.file_sha256, bytes = sent.bytes, source = sent.source, created_at = clock_timestamp()
   WHERE s.id = kept.id RETURNING * INTO kept;
   RETURN jsonb_build_object('save', to_jsonb(kept), 'stored', true, 'current', false, 'head_at', game.head_at,
                             'dropped_blobs', array[old_blob]);
  END IF;
  IF (SELECT count(*) FROM public.arcade_vault_saves s WHERE s.game_id = game.id AND s.kind = 'state') >= p_max_states THEN
   RAISE EXCEPTION 'Vault save state limit reached';
  END IF;
 ELSE
  IF EXISTS (SELECT FROM public.arcade_vault_saves s WHERE s.user_id = p_user_id AND s.kind = 'save'
      AND s.created_at > now() - interval '1 day' AND s.id IS DISTINCT FROM autosave.id
      HAVING count(*) >= p_daily_limit
       OR (sent.source = 'play' AND count(*) FILTER (WHERE s.source = 'play') >= p_daily_limit * 2 / 3)) THEN
   RAISE EXCEPTION 'Vault daily limit reached';
  END IF;
 END IF;

 INSERT INTO public.arcade_vault_saves(game_id, user_id, kind, file_name, blob, content_sha256, bytes, save_count,
  trainer_id, info, source, held, created_at, file_sha256, autosave_since, launched_at)
 VALUES (game.id, p_user_id, sent.kind, sent.file_name, sent.blob, sent.content_sha256, sent.bytes, sent.save_count,
  sent.trainer_id, coalesce(sent.info, '{}'::jsonb), sent.source, hold, clock_timestamp(), sent.file_sha256,
  CASE WHEN sent.source = 'play' THEN coalesce(autosave.autosave_since, clock_timestamp()) END, sent.launched_at)
 RETURNING * INTO kept;
 IF sent.kind = 'save' AND NOT hold THEN
  UPDATE public.arcade_vault_games g SET head_save_id = kept.id,
   head_at = greatest(clock_timestamp(), g.head_at + interval '1 second')
  WHERE g.id = game.id RETURNING * INTO game;
 END IF;
 IF sent.kind = 'save' AND device IS NOT NULL THEN
  PERFORM public.arcade_vault_device_has(p_user_id, device, game.id, kept.id,
    kept.id IS NOT DISTINCT FROM game.head_save_id);
 END IF;
 IF autosave.id IS NOT NULL THEN
  DELETE FROM public.arcade_vault_saves s WHERE s.id = autosave.id;
  dropped := dropped || autosave.blob;
 END IF;
 RETURN jsonb_build_object('save', to_jsonb(kept), 'stored', true, 'current', kept.id IS NOT DISTINCT FROM game.head_save_id,
                           'head_at', game.head_at, 'dropped_blobs', dropped);
END $$;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0121_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0121_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=122)
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_vault_device_saves','SELECT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_vault_device_saves','INSERT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_vault_device_saves','UPDATE')
  OR pg_catalog.has_table_privilege('anon','public.arcade_vault_device_saves','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.arcade_vault_device_saves','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_function_privilege('service_role','public.arcade_vault_device_has(uuid,uuid,bigint,bigint,boolean)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_vault_device_has(uuid,uuid,bigint,bigint,boolean)','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_vault_device_has(uuid,uuid,bigint,bigint,boolean)','EXECUTE') THEN
  RAISE EXCEPTION 'Arcade device save schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
