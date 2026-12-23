-- One row per player and match, for games that keep no match history of their own.
-- The game page names the match with a UUID, so saving it again replaces the row.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.arcade_match_results (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 id uuid NOT NULL,
 game text NOT NULL CHECK (game ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
 mode text NOT NULL CHECK (mode ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
 map text NOT NULL CHECK (map ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
 started_at timestamptz NOT NULL,
 ended_at timestamptz NOT NULL,
 result text CHECK (result IN ('won', 'lost', 'draw')),
 score integer,
 kills integer CHECK (kills >= 0),
 deaths integer CHECK (deaths >= 0),
 extras jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(extras) = 'object' AND octet_length(extras::text) <= 4096),
 room text CHECK (room ~ '^[a-z0-9][a-z0-9-]{3,31}$'),
 room_players integer CHECK (room_players > 0),
 reported_by text NOT NULL DEFAULT 'player' CHECK (reported_by IN ('player', 'server')),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, id),
 CONSTRAINT arcade_match_results_duration CHECK (ended_at >= started_at AND ended_at <= started_at + interval '1 day')
);
CREATE INDEX arcade_match_results_recent ON public.arcade_match_results(user_id, ended_at DESC, id);
ALTER TABLE public.arcade_match_results ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_match_results FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.arcade_match_results TO service_role;

CREATE FUNCTION public.arcade_save_match(p_user_id uuid, p_id uuid, p_match jsonb, p_daily_limit integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE saved public.arcade_match_results;
BEGIN
 IF NOT EXISTS (SELECT FROM public.arcade_match_results r WHERE r.user_id = p_user_id AND r.id = p_id) THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('arcade_match:' || p_user_id::text, 0));
  IF (SELECT count(*) FROM public.arcade_match_results r
      WHERE r.user_id = p_user_id AND r.created_at > now() - interval '1 day') >= p_daily_limit THEN
   RAISE EXCEPTION 'Arcade match limit reached';
  END IF;
 END IF;
 INSERT INTO public.arcade_match_results AS r(user_id, id, game, mode, map, started_at, ended_at, result, score, kills,
  deaths, extras, room, room_players, reported_by)
 SELECT p_user_id, p_id, m.game, m.mode, m.map, m.started_at, m.ended_at, m.result, m.score, m.kills,
  m.deaths, coalesce(m.extras, '{}'::jsonb), m.room, m.room_players, coalesce(m.reported_by, 'player')
 FROM jsonb_to_record(p_match) AS m(game text, mode text, map text, started_at timestamptz, ended_at timestamptz,
  result text, score integer, kills integer, deaths integer, extras jsonb, room text, room_players integer, reported_by text)
 ON CONFLICT (user_id, id) DO UPDATE SET
  mode = excluded.mode, map = excluded.map, started_at = excluded.started_at, ended_at = excluded.ended_at,
  result = excluded.result, score = excluded.score, kills = excluded.kills, deaths = excluded.deaths,
  extras = excluded.extras, room = excluded.room,
  -- A repeated save often arrives after people have left the room. Keep the most the room server saw, but only for
  -- the room, map and mode it was checked against.
  room_players = CASE WHEN (excluded.room, excluded.map, excluded.mode) = (r.room, r.map, r.mode)
                      THEN greatest(excluded.room_players, r.room_players) ELSE excluded.room_players END,
  reported_by = excluded.reported_by
 WHERE r.game = excluded.game AND (r.reported_by = 'player' OR excluded.reported_by = 'server');
 SELECT * INTO saved FROM public.arcade_match_results r WHERE r.user_id = p_user_id AND r.id = p_id;
 IF saved.game IS DISTINCT FROM p_match->>'game' THEN
  RAISE EXCEPTION 'Arcade match belongs to another game';
 END IF;
 RETURN to_jsonb(saved) - 'user_id' - 'created_at';
END $$;
REVOKE ALL ON FUNCTION public.arcade_save_match(uuid, uuid, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_save_match(uuid, uuid, jsonb, integer) TO service_role;

-- `bests` holds the highest value of each numeric extra named in p_best_of, such as the Zombies round.
CREATE FUNCTION public.arcade_match_totals(p_user_id uuid, p_best_of text[])
 RETURNS TABLE(game text, mode text, matches bigint, won bigint, lost bigint, drawn bigint, kills bigint, deaths bigint,
               seconds bigint, best_score integer, best_kills integer, last_played_at timestamptz, bests jsonb)
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 WITH mine AS (
  SELECT * FROM public.arcade_match_results r WHERE r.user_id = p_user_id
 ), extra AS (
  SELECT m.game, m.mode, e.key, max(e.value::text::numeric) AS best
  FROM mine m CROSS JOIN LATERAL jsonb_each(m.extras) e
  WHERE e.key = ANY(p_best_of) AND jsonb_typeof(e.value) = 'number'
  GROUP BY m.game, m.mode, e.key
 )
 SELECT m.game, m.mode, count(*), count(*) FILTER (WHERE m.result = 'won'), count(*) FILTER (WHERE m.result = 'lost'),
  count(*) FILTER (WHERE m.result = 'draw'), sum(m.kills), sum(m.deaths),
  sum(extract(epoch FROM m.ended_at - m.started_at))::bigint, max(m.score), max(m.kills), max(m.ended_at),
  coalesce((SELECT jsonb_object_agg(x.key, x.best) FROM extra x WHERE x.game = m.game AND x.mode = m.mode), '{}'::jsonb)
 FROM mine m
 GROUP BY m.game, m.mode
$$;
REVOKE ALL ON FUNCTION public.arcade_match_totals(uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_match_totals(uuid, text[]) TO service_role;

-- The player's best match on every map of a game: the highest `round` extra, then score, then kills.
CREATE FUNCTION public.arcade_match_bests(p_user_id uuid, p_game text) RETURNS SETOF public.arcade_match_results
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT DISTINCT ON (r.mode, r.map) r.*
 FROM public.arcade_match_results r
 WHERE r.user_id = p_user_id AND r.game = p_game
 ORDER BY r.mode, r.map,
  CASE WHEN jsonb_typeof(r.extras->'round') = 'number' THEN (r.extras->>'round')::numeric END DESC NULLS LAST,
  r.score DESC NULLS LAST, r.kills DESC NULLS LAST, r.ended_at, r.id
 LIMIT 200
$$;
REVOKE ALL ON FUNCTION public.arcade_match_bests(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_match_bests(uuid, text) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0112_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0112_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=114)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='arcade_match_results' AND c.relrowsecurity)
  OR pg_catalog.has_table_privilege('anon','public.arcade_match_results','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.arcade_match_results','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_match_results','SELECT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_match_results','INSERT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_match_results','UPDATE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_save_match(uuid,uuid,jsonb,integer)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_save_match(uuid,uuid,jsonb,integer)','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_match_totals(uuid,text[])','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_match_totals(uuid,text[])','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_match_bests(uuid,text)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_match_bests(uuid,text)','EXECUTE') THEN
  RAISE EXCEPTION 'Arcade match results schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
