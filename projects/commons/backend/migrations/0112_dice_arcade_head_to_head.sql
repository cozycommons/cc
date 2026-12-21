SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.arcade_head_to_head (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 opponent_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 wins integer NOT NULL DEFAULT 0 CHECK (wins >= 0),
 losses integer NOT NULL DEFAULT 0 CHECK (losses >= 0),
 draws integer NOT NULL DEFAULT 0 CHECK (draws >= 0),
 last_played_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, opponent_id),
 CONSTRAINT arcade_head_to_head_two_players CHECK (user_id <> opponent_id)
);
CREATE INDEX arcade_head_to_head_recent ON public.arcade_head_to_head(user_id, last_played_at DESC);
ALTER TABLE public.arcade_head_to_head ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_head_to_head FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.arcade_head_to_head TO service_role;

CREATE FUNCTION public.arcade_record_match(p_user_id uuid, p_opponent_id uuid, p_outcome text) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF p_user_id IS NULL OR p_opponent_id IS NULL OR p_user_id = p_opponent_id
  OR p_outcome IS NULL OR p_outcome NOT IN ('win', 'lose', 'draw') THEN
  RAISE EXCEPTION 'Arcade match unavailable';
 END IF;
 INSERT INTO public.arcade_head_to_head AS h(user_id, opponent_id, wins, losses, draws, last_played_at)
 VALUES (p_user_id, p_opponent_id, (p_outcome = 'win')::int, (p_outcome = 'lose')::int, (p_outcome = 'draw')::int, now()),
        (p_opponent_id, p_user_id, (p_outcome = 'lose')::int, (p_outcome = 'win')::int, (p_outcome = 'draw')::int, now())
 ON CONFLICT (user_id, opponent_id) DO UPDATE SET
  wins = h.wins + excluded.wins,
  losses = h.losses + excluded.losses,
  draws = h.draws + excluded.draws,
  last_played_at = excluded.last_played_at;
END $$;
REVOKE ALL ON FUNCTION public.arcade_record_match(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_record_match(uuid, uuid, text) TO service_role;

CREATE FUNCTION public.arcade_player_name(p_user_id uuid) RETURNS text
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT coalesce(
  (SELECT left(nullif(btrim(p.settings->>'nickname'), ''), 16) FROM public.arcade_profiles p WHERE p.user_id = p_user_id),
  (SELECT c.display_name FROM public.commons_profiles c WHERE c.user_id = p_user_id),
  'Player')
$$;
REVOKE ALL ON FUNCTION public.arcade_player_name(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_player_name(uuid) TO service_role;

CREATE FUNCTION public.arcade_leaderboard(p_game text, p_user_id uuid, p_friends boolean, p_limit integer)
 RETURNS TABLE(place bigint, me boolean, name text, avatar text, best_time_ms integer, best_score bigint,
               best_level integer, rank integer, half_stars integer)
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 WITH pool AS (
  SELECT s.user_id, s.best_time_ms, s.best_score, s.best_level, s.rank, s.half_stars,
   CASE p_game WHEN 'sprint' THEN s.best_time_ms::numeric
               WHEN 'marathon' THEN -s.best_score::numeric
               WHEN 'battle' THEN -(s.rank::numeric * 1000 + s.half_stars) END AS sort_key
  FROM public.arcade_standings s
  WHERE s.game = p_game
   AND CASE p_game WHEN 'sprint' THEN s.best_time_ms IS NOT NULL
                   WHEN 'marathon' THEN s.best_score IS NOT NULL
                   WHEN 'battle' THEN s.rank IS NOT NULL AND s.half_stars IS NOT NULL
                   ELSE false END
   AND (NOT p_friends OR s.user_id = p_user_id OR s.user_id IN (
    SELECT h.opponent_id FROM public.arcade_head_to_head h WHERE h.user_id = p_user_id))
 ), ranked AS (
  SELECT pool.*, rank() OVER (ORDER BY pool.sort_key) AS place,
   row_number() OVER (ORDER BY pool.sort_key, pool.user_id) AS position
  FROM pool
 )
 SELECT r.place, r.user_id = p_user_id, public.arcade_player_name(r.user_id), p.avatar,
  r.best_time_ms, r.best_score, r.best_level, r.rank, r.half_stars
 FROM ranked r LEFT JOIN public.arcade_profiles p ON p.user_id = r.user_id
 WHERE r.position <= greatest(p_limit, 0) OR r.user_id = p_user_id
 ORDER BY r.position
$$;
REVOKE ALL ON FUNCTION public.arcade_leaderboard(text, uuid, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_leaderboard(text, uuid, boolean, integer) TO service_role;

CREATE FUNCTION public.arcade_rivals(p_user_id uuid, p_limit integer)
 RETURNS TABLE(name text, avatar text, wins integer, losses integer, draws integer, last_played_at timestamptz)
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT public.arcade_player_name(h.opponent_id), p.avatar, h.wins, h.losses, h.draws, h.last_played_at
 FROM public.arcade_head_to_head h LEFT JOIN public.arcade_profiles p ON p.user_id = h.opponent_id
 WHERE h.user_id = p_user_id
 ORDER BY h.last_played_at DESC, h.opponent_id
 LIMIT greatest(p_limit, 0)
$$;
REVOKE ALL ON FUNCTION public.arcade_rivals(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_rivals(uuid, integer) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0107_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0107_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=112)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='arcade_head_to_head' AND c.relrowsecurity)
  OR pg_catalog.has_table_privilege('anon','public.arcade_head_to_head','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.arcade_head_to_head','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_head_to_head','SELECT,INSERT,UPDATE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_record_match(uuid,uuid,text)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_record_match(uuid,uuid,text)','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_leaderboard(text,uuid,boolean,integer)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_leaderboard(text,uuid,boolean,integer)','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_rivals(uuid,integer)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_rivals(uuid,integer)','EXECUTE') THEN
  RAISE EXCEPTION 'Arcade head-to-head schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
