-- Emulator saves. Each new battery save is its own row. `head_save_id` is the one their devices should load.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.arcade_vault_tokens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
 token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz
);
CREATE INDEX arcade_vault_tokens_owner ON public.arcade_vault_tokens(user_id);

CREATE TABLE public.arcade_vault_games (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 rom_sha256 text NOT NULL CHECK (rom_sha256 ~ '^[0-9a-f]{64}$'),
 file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
 platform text NOT NULL CHECK (platform IN ('gba', 'gbc', 'gb')),
 head_save_id bigint,
 head_at timestamptz,
 play_ms bigint NOT NULL DEFAULT 0 CHECK (play_ms >= 0),
 last_played_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (user_id, rom_sha256),
 UNIQUE (id, user_id),
 CHECK ((head_save_id IS NULL) = (head_at IS NULL))
);

CREATE TABLE public.arcade_vault_saves (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 game_id bigint NOT NULL,
 user_id uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('save', 'state')),
 file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
 blob uuid NOT NULL UNIQUE,
 content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
 bytes integer NOT NULL CHECK (bytes > 0),
 save_count bigint,
 trainer_id bigint,
 info jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(info) = 'object' AND octet_length(info::text) <= 1024),
 source text NOT NULL CHECK (source IN ('device', 'web')),
 held boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (game_id, id),
 FOREIGN KEY (game_id, user_id) REFERENCES public.arcade_vault_games(id, user_id) ON DELETE CASCADE,
 CHECK ((save_count IS NULL) = (trainer_id IS NULL))
);
CREATE UNIQUE INDEX arcade_vault_saves_content ON public.arcade_vault_saves(game_id, content_sha256) WHERE kind = 'save';
CREATE UNIQUE INDEX arcade_vault_saves_state ON public.arcade_vault_saves(game_id, file_name) WHERE kind = 'state';
CREATE INDEX arcade_vault_saves_owner ON public.arcade_vault_saves(user_id, created_at DESC);
ALTER TABLE public.arcade_vault_games ADD CONSTRAINT arcade_vault_games_head
 FOREIGN KEY (id, head_save_id) REFERENCES public.arcade_vault_saves(game_id, id);

ALTER TABLE public.arcade_vault_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arcade_vault_games ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arcade_vault_saves ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_vault_tokens, public.arcade_vault_games, public.arcade_vault_saves
 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.arcade_vault_tokens TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.arcade_vault_games TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.arcade_vault_saves TO service_role;

-- Stores one upload. `stored` says whether the caller's blob is now in use, and `dropped_blobs` names those
-- that no longer are. When battery saves reach the storage limit, the oldest one that is not current goes, from the game
-- with the most. A save goes on hold when it would move the player backwards: it is blank, or
-- the current save has a Generation 3 save counter and this one has none, or has the same trainer without a higher
-- counter.
CREATE FUNCTION public.arcade_vault_push(p_user_id uuid, p_game_id bigint, p_save jsonb, p_daily_limit integer,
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
   SELECT s.id, s.bytes, count(*) OVER (PARTITION BY s.game_id) AS crowd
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

-- The player picks which save their devices load next. The time moves forward so devices see it as new.
CREATE FUNCTION public.arcade_vault_use(p_user_id uuid, p_game_id bigint, p_save_id bigint) RETURNS timestamptz
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE at timestamptz;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('arcade_vault:' || p_user_id::text, 0));
 UPDATE public.arcade_vault_saves s SET held = false
  WHERE s.id = p_save_id AND s.game_id = p_game_id AND s.user_id = p_user_id AND s.kind = 'save';
 IF NOT FOUND THEN RAISE EXCEPTION 'Vault save unavailable'; END IF;
 UPDATE public.arcade_vault_games g SET head_save_id = p_save_id,
  head_at = greatest(clock_timestamp(), g.head_at + interval '1 second')
 WHERE g.id = p_game_id AND g.user_id = p_user_id RETURNING g.head_at INTO at;
 RETURN at;
END $$;

CREATE FUNCTION public.arcade_vault_played(p_user_id uuid, p_game_id bigint, p_ms bigint) RETURNS boolean
 LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
 WITH changed AS (
  UPDATE public.arcade_vault_games g SET play_ms = g.play_ms + greatest(p_ms, 0), last_played_at = now()
  WHERE g.id = p_game_id AND g.user_id = p_user_id RETURNING 1
 ) SELECT EXISTS (SELECT FROM changed)
$$;

REVOKE ALL ON FUNCTION public.arcade_vault_push(uuid, bigint, jsonb, integer, bigint, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.arcade_vault_use(uuid, bigint, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.arcade_vault_played(uuid, bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_vault_push(uuid, bigint, jsonb, integer, bigint, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.arcade_vault_use(uuid, bigint, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.arcade_vault_played(uuid, bigint, bigint) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0114_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE vault_table text; vault_function text; browser_role text;
BEGIN
 PERFORM public.arcade_0114_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=115) THEN
  RAISE EXCEPTION 'Arcade save vault schema contract changed';
 END IF;
 FOREACH vault_table IN ARRAY ARRAY['arcade_vault_tokens','arcade_vault_games','arcade_vault_saves'] LOOP
  IF NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     WHERE n.nspname='public' AND c.relname=vault_table AND c.relrowsecurity)
   OR pg_catalog.has_table_privilege('anon','public.'||vault_table,'SELECT,INSERT,UPDATE,DELETE')
   OR pg_catalog.has_table_privilege('authenticated','public.'||vault_table,'SELECT,INSERT,UPDATE,DELETE')
   OR NOT pg_catalog.has_table_privilege('service_role','public.'||vault_table,'SELECT')
   OR NOT pg_catalog.has_table_privilege('service_role','public.'||vault_table,'INSERT')
   OR NOT pg_catalog.has_table_privilege('service_role','public.'||vault_table,'UPDATE') THEN
   RAISE EXCEPTION 'Arcade save vault schema contract changed';
  END IF;
 END LOOP;
 FOREACH vault_function IN ARRAY ARRAY['arcade_vault_push(uuid,bigint,jsonb,integer,bigint,integer)',
   'arcade_vault_use(uuid,bigint,bigint)','arcade_vault_played(uuid,bigint,bigint)'] LOOP
  IF NOT pg_catalog.has_function_privilege('service_role','public.'||vault_function,'EXECUTE') THEN
   RAISE EXCEPTION 'Arcade save vault schema contract changed';
  END IF;
  FOREACH browser_role IN ARRAY ARRAY['anon','authenticated'] LOOP
   IF pg_catalog.has_function_privilege(browser_role,'public.'||vault_function,'EXECUTE') THEN
    RAISE EXCEPTION 'Arcade save vault schema contract changed';
   END IF;
  END LOOP;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
