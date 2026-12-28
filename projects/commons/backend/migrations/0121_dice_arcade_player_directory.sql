-- Active Arcade player directory aggregated in Postgres so GET /arcade/players never scans raw match rows in Python.
-- Only players with at least one saved match or finished Tetris run appear in the directory.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- One JSON value, so PostgREST's 1,000-row cap cannot cut the directory short.
CREATE FUNCTION public.arcade_player_directory() RETURNS jsonb
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 WITH match_agg AS (
  SELECT
   r.user_id,
   count(*)::bigint AS match_count,
   count(*) FILTER (WHERE r.result = 'won')::bigint AS total_wins,
   coalesce(sum(r.kills), 0)::bigint AS total_kills,
   array_remove(array_agg(DISTINCT CASE
    WHEN r.game = 'bo1' AND r.mode IN ('zclassic', 'zdoa') THEN 'bo1-zm'
    WHEN r.game IN ('bo1', 'mw2', 'halo-ce', 'openbf') THEN r.game
    ELSE NULL
   END), NULL) AS titles
  FROM public.arcade_match_results r
  WHERE r.game IN ('bo1', 'mw2', 'halo-ce', 'openbf')
  GROUP BY r.user_id
 ),
 standing_agg AS (
  SELECT
   s.user_id,
   coalesce(sum(s.runs_recorded), 0)::bigint AS tetris_runs,
   min(s.best_time_ms) FILTER (WHERE s.game = 'sprint' AND s.best_time_ms > 0) AS sprint_best_ms,
   max(s.rank) FILTER (WHERE s.game = 'battle' AND s.rank > 0) AS battle_rank,
   bool_or(s.runs_recorded > 0 OR s.best_time_ms IS NOT NULL OR s.best_score IS NOT NULL OR s.rank IS NOT NULL) AS has_standing
  FROM public.arcade_standings s
  GROUP BY s.user_id
 ),
 run_agg AS (
  SELECT
   r.user_id,
   count(*)::bigint AS recorded_runs
  FROM public.arcade_runs r
  WHERE r.has_record
  GROUP BY r.user_id
 ),
 active_users AS (
  SELECT user_id FROM match_agg
  UNION
  SELECT user_id FROM standing_agg WHERE has_standing
  UNION
  SELECT user_id FROM run_agg
 ),
 rows AS (
  SELECT
   u.user_id,
   public.arcade_player_name(u.user_id) AS name,
   coalesce(public.arcade_handle(u.user_id), '') AS handle,
   c.username,
   c.display_name AS real_name,
   coalesce(p.nickname, '') AS nickname,
   p.avatar,
   coalesce(p.settings->'profile', '{}'::jsonb) AS card_raw,
   CASE
    WHEN coalesce(p.settings->>'minecraft_username', '') ~ '^[A-Za-z0-9_]{3,16}$'
    THEN p.settings->>'minecraft_username'
    ELSE NULL
   END AS minecraft_username,
   (coalesce(array_length(m.titles, 1), 0)
    + CASE WHEN coalesce(s.has_standing, false) OR coalesce(rn.recorded_runs, 0) > 0 THEN 1 ELSE 0 END)::integer AS games_played,
   (coalesce(m.titles, ARRAY[]::text[]) @> ARRAY['mw2']::text[]) AS mw2_played,
   (coalesce(m.match_count, 0) + greatest(coalesce(s.tetris_runs, 0), coalesce(rn.recorded_runs, 0)))::bigint AS total_matches,
   coalesce(m.total_wins, 0)::bigint AS total_wins,
   coalesce(m.total_kills, 0)::bigint AS total_kills,
   s.sprint_best_ms,
   s.battle_rank
  FROM active_users u
  LEFT JOIN public.commons_profiles c ON c.user_id = u.user_id
  LEFT JOIN public.arcade_profiles p ON p.user_id = u.user_id
  LEFT JOIN match_agg m ON m.user_id = u.user_id
  LEFT JOIN standing_agg s ON s.user_id = u.user_id
  LEFT JOIN run_agg rn ON rn.user_id = u.user_id
 )
 SELECT coalesce(jsonb_agg(jsonb_build_object(
  'user_id', r.user_id,
  'handle', r.handle,
  'username', r.username,
  'name', r.name,
  'nickname', r.nickname,
  'real_name', r.real_name,
  'avatar', r.avatar,
  'card_raw', r.card_raw,
  'minecraft_username', r.minecraft_username,
  'games_played', r.games_played,
  'mw2_played', r.mw2_played,
  'total_matches', r.total_matches,
  'total_wins', r.total_wins,
  'total_kills', r.total_kills,
  'sprint_best_ms', r.sprint_best_ms,
  'battle_rank', r.battle_rank
 ) ORDER BY r.games_played DESC, r.total_matches DESC, lower(r.name), r.user_id), '[]'::jsonb)
 FROM rows r
$$;
REVOKE ALL ON FUNCTION public.arcade_player_directory() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_player_directory() TO service_role;

-- True all-time Tetris run totals and total head-to-head wins for a single player.
CREATE FUNCTION public.arcade_tetris_totals(p_user_id uuid) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT jsonb_build_object(
  'recorded_runs', coalesce(rn.recorded_runs, 0),
  'lines', coalesce(rn.lines, 0),
  'four_line_clears', coalesce(rn.four_line_clears, 0),
  'max_combo', coalesce(rn.max_combo, 0),
  'rival_wins', coalesce(h2h.rival_wins, 0)
 )
 FROM (
  SELECT
   count(*)::bigint AS recorded_runs,
   coalesce(sum(CASE
    WHEN jsonb_typeof(r.metrics->'lines') = 'number'
     AND (r.metrics->>'lines')::numeric BETWEEN 0 AND 1000000000
    THEN trunc((r.metrics->>'lines')::numeric)::bigint ELSE 0 END), 0)::bigint AS lines,
   coalesce(sum(CASE
    WHEN jsonb_typeof(r.metrics->'four_line_clears') = 'number'
     AND (r.metrics->>'four_line_clears')::numeric BETWEEN 0 AND 1000000000
    THEN trunc((r.metrics->>'four_line_clears')::numeric)::bigint
    WHEN jsonb_typeof(r.metrics->'tetrises') = 'number'
     AND (r.metrics->>'tetrises')::numeric BETWEEN 0 AND 1000000000
    THEN trunc((r.metrics->>'tetrises')::numeric)::bigint ELSE 0 END), 0)::bigint AS four_line_clears,
   max(CASE
    WHEN jsonb_typeof(r.metrics->'max_combo') = 'number'
     AND (r.metrics->>'max_combo')::numeric BETWEEN 0 AND 1000000000
    THEN trunc((r.metrics->>'max_combo')::numeric)::bigint END) AS max_combo
  FROM public.arcade_runs r
  WHERE r.user_id = p_user_id AND r.has_record
 ) rn
 CROSS JOIN (
  SELECT coalesce(sum(h.wins), 0)::bigint AS rival_wins
  FROM public.arcade_head_to_head h
  WHERE h.user_id = p_user_id
 ) h2h
$$;
REVOKE ALL ON FUNCTION public.arcade_tetris_totals(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_tetris_totals(uuid) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0120_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0120_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=121)
  OR NOT pg_catalog.has_function_privilege('service_role','public.arcade_player_directory()','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_player_directory()','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_player_directory()','EXECUTE')
  OR NOT pg_catalog.has_function_privilege('service_role','public.arcade_tetris_totals(uuid)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_tetris_totals(uuid)','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_tetris_totals(uuid)','EXECUTE') THEN
  RAISE EXCEPTION 'Arcade player directory schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
