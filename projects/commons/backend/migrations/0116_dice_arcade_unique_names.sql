-- One arcade name per player. The Commons display name stays the real name and may repeat.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- "Soggy Noodle", "soggy_noodle" and "SoggyNoodle" are the same name.
CREATE FUNCTION public.arcade_name_key(p_name text) RETURNS text
 LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT regexp_replace(lower(normalize(p_name, NFKC)), '[[:space:][:punct:]]+', '', 'g')
$$;
REVOKE ALL ON FUNCTION public.arcade_name_key(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_name_key(text) TO service_role;

ALTER TABLE public.arcade_profiles
 ADD COLUMN nickname text,
 -- The account name this player's launches of external games used before 0116. NULL for later players.
 ADD COLUMN legacy_launch_name text,
 -- Someone else may have used the same account name, so a person has to decide whose account it is.
 ADD COLUMN legacy_launch_shared boolean NOT NULL DEFAULT false;

-- Launches sent the nickname, else the start of the email address. Setting or clearing a nickname
-- switched accounts, so both names count as used. The key is the clean-up the external game applied.
WITH used AS (
 SELECT p.user_id, n.name, n.priority, lower(left(regexp_replace(regexp_replace(btrim(n.name),
   '[^A-Za-z0-9_.-]+', '_', 'g'), '^[_.-]+|[_.-]+$', '', 'g'), 24)) AS key
 FROM public.arcade_profiles p JOIN auth.users u ON u.id = p.user_id
  CROSS JOIN LATERAL (VALUES
   (nullif(btrim(p.settings->>'nickname'), ''), 1),
   (CASE WHEN u.email LIKE '%@%' THEN nullif(split_part(u.email, '@', 1), '') END, 2),
   ('cozy_' || left(p.user_id::text, 8), 3)) AS n(name, priority)
 WHERE n.name IS NOT NULL
), latest AS (
 SELECT DISTINCT ON (user_id) user_id, name, key FROM used ORDER BY user_id, priority
)
UPDATE public.arcade_profiles p SET legacy_launch_name = l.name,
 legacy_launch_shared = length(l.key) >= 3
  AND EXISTS (SELECT FROM used o WHERE o.user_id <> l.user_id AND o.key = l.key)
FROM latest l WHERE l.user_id = p.user_id;

-- The oldest account keeps a repeated nickname. Later ones get the next free number.
DO $$
DECLARE rec record; candidate text; suffix integer;
BEGIN
 FOR rec IN
  SELECT p.user_id, btrim(left(btrim(p.settings->>'nickname'), 16)) AS name
  FROM public.arcade_profiles p JOIN auth.users u ON u.id = p.user_id
  WHERE public.arcade_name_key(left(btrim(p.settings->>'nickname'), 16)) <> ''
  ORDER BY u.created_at NULLS LAST, p.user_id
 LOOP
  candidate := rec.name;
  suffix := 2;
  -- A number must not take the name another player already chose.
  WHILE EXISTS (SELECT FROM public.arcade_profiles p
                WHERE public.arcade_name_key(p.nickname) = public.arcade_name_key(candidate)
                 OR (suffix > 2 AND p.user_id <> rec.user_id
                  AND public.arcade_name_key(left(btrim(p.settings->>'nickname'), 16)) = public.arcade_name_key(candidate))) LOOP
   candidate := btrim(left(rec.name, 15 - length(suffix::text))) || ' ' || suffix;
   suffix := suffix + 1;
  END LOOP;
  UPDATE public.arcade_profiles p SET nickname = candidate WHERE p.user_id = rec.user_id;
 END LOOP;
END $$;

ALTER TABLE public.arcade_profiles
 ADD CONSTRAINT arcade_profiles_nickname_check
  CHECK (length(nickname) <= 16 AND public.arcade_name_key(nickname) <> '');
CREATE UNIQUE INDEX arcade_profiles_nickname_uniq ON public.arcade_profiles (public.arcade_name_key(nickname));

-- NULL clears the nickname. A name someone else goes by on Commons is refused too.
CREATE FUNCTION public.arcade_set_nickname(p_user_id uuid, p_nickname text) RETURNS text
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE wanted text := nullif(btrim(p_nickname), ''); wanted_key text := public.arcade_name_key(nullif(btrim(p_nickname), ''));
BEGIN
 IF wanted_key IS NOT NULL
  AND NOT EXISTS (SELECT FROM public.arcade_profiles p
   WHERE p.user_id = p_user_id AND public.arcade_name_key(p.nickname) = wanted_key)
  AND EXISTS (SELECT FROM public.commons_profiles c WHERE c.user_id <> p_user_id
   AND wanted_key IN (public.arcade_name_key(c.username), public.arcade_name_key(c.display_name))) THEN
  RAISE EXCEPTION 'Arcade name taken';
 END IF;
 INSERT INTO public.arcade_profiles (user_id) VALUES (p_user_id) ON CONFLICT (user_id) DO NOTHING;
 -- The release before 0116 reads the name from settings, so a rollback keeps it.
 UPDATE public.arcade_profiles p SET nickname = wanted,
  settings = p.settings || jsonb_build_object('nickname', coalesce(wanted, '')) WHERE p.user_id = p_user_id;
 RETURN wanted;
EXCEPTION WHEN unique_violation THEN
 RAISE EXCEPTION 'Arcade name taken';
END $$;
REVOKE ALL ON FUNCTION public.arcade_set_nickname(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_set_nickname(uuid, text) TO service_role;

-- The nickname, else the @username, with part of the user id when that is someone else's nickname.
CREATE FUNCTION public.arcade_handle(p_user_id uuid) RETURNS text
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT coalesce(
  (SELECT p.nickname FROM public.arcade_profiles p WHERE p.user_id = p_user_id),
  (SELECT c.username || CASE WHEN EXISTS (SELECT FROM public.arcade_profiles a WHERE a.user_id <> c.user_id
     AND public.arcade_name_key(a.nickname) = public.arcade_name_key(c.username))
    THEN '-' || left(c.user_id::text, 4) ELSE '' END
   FROM public.commons_profiles c WHERE c.user_id = p_user_id))
$$;
REVOKE ALL ON FUNCTION public.arcade_handle(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_handle(uuid) TO service_role;

-- The nickname, else the real name, else the handle when that real name is shared or someone's nickname.
CREATE FUNCTION public.arcade_own_name(p_user_id uuid) RETURNS text
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT coalesce(
  (SELECT p.nickname FROM public.arcade_profiles p WHERE p.user_id = p_user_id),
  (SELECT CASE
     WHEN EXISTS (SELECT FROM public.commons_profiles o WHERE o.user_id <> c.user_id
       AND public.arcade_name_key(o.display_name) = public.arcade_name_key(c.display_name))
      OR EXISTS (SELECT FROM public.arcade_profiles a WHERE a.user_id <> c.user_id
       AND public.arcade_name_key(a.nickname) = public.arcade_name_key(c.display_name))
     THEN coalesce(public.arcade_handle(c.user_id), c.display_name || '-' || left(c.user_id::text, 4))
     ELSE c.display_name END
   FROM public.commons_profiles c WHERE c.user_id = p_user_id))
$$;
REVOKE ALL ON FUNCTION public.arcade_own_name(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_own_name(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.arcade_player_name(p_user_id uuid) RETURNS text
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT coalesce(public.arcade_own_name(p_user_id), 'Player')
$$;

-- One JSON value, so the API's row limit cannot cut the list short.
CREATE FUNCTION public.arcade_members(p_user_id uuid DEFAULT NULL) RETURNS jsonb
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('sub', c.user_id, 'handle', coalesce(public.arcade_handle(c.user_id), ''),
   'displayName', c.display_name, 'legacyUsername', CASE WHEN p.legacy_launch_shared THEN ''
    ELSE coalesce(p.legacy_launch_name, 'cozy_' || left(c.user_id::text, 8)) END) ORDER BY c.created_at, c.user_id), '[]')
 FROM public.commons_profiles c LEFT JOIN public.arcade_profiles p ON p.user_id = c.user_id
 WHERE p_user_id IS NULL OR c.user_id = p_user_id
$$;
REVOKE ALL ON FUNCTION public.arcade_members(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_members(uuid) TO service_role;

DROP FUNCTION public.arcade_leaderboard(text, uuid, boolean, integer);
CREATE FUNCTION public.arcade_leaderboard(p_game text, p_user_id uuid, p_friends boolean, p_limit integer)
 RETURNS TABLE(place bigint, me boolean, name text, avatar text, best_time_ms integer, best_score bigint,
               best_level integer, rank integer, half_stars integer, user_id uuid, real_name text, username text)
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
  r.best_time_ms, r.best_score, r.best_level, r.rank, r.half_stars, r.user_id, c.display_name, c.username
 FROM ranked r LEFT JOIN public.arcade_profiles p ON p.user_id = r.user_id
  LEFT JOIN public.commons_profiles c ON c.user_id = r.user_id
 WHERE r.position <= greatest(p_limit, 0) OR r.user_id = p_user_id
 ORDER BY r.position
$$;
REVOKE ALL ON FUNCTION public.arcade_leaderboard(text, uuid, boolean, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_leaderboard(text, uuid, boolean, integer) TO service_role;

DROP FUNCTION public.arcade_rivals(uuid, integer);
CREATE FUNCTION public.arcade_rivals(p_user_id uuid, p_limit integer)
 RETURNS TABLE(name text, avatar text, wins integer, losses integer, draws integer, last_played_at timestamptz,
               user_id uuid, real_name text, username text)
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT public.arcade_player_name(h.opponent_id), p.avatar, h.wins, h.losses, h.draws, h.last_played_at,
  h.opponent_id, c.display_name, c.username
 FROM public.arcade_head_to_head h LEFT JOIN public.arcade_profiles p ON p.user_id = h.opponent_id
  LEFT JOIN public.commons_profiles c ON c.user_id = h.opponent_id
 WHERE h.user_id = p_user_id
 ORDER BY h.last_played_at DESC, h.opponent_id
 LIMIT greatest(p_limit, 0)
$$;
REVOKE ALL ON FUNCTION public.arcade_rivals(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_rivals(uuid, integer) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0115_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE name_function text; browser_role text;
BEGIN
 PERFORM public.arcade_0115_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=116)
  OR (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='arcade_profiles'
      AND column_name IN ('nickname','legacy_launch_name','legacy_launch_shared')) <> 3
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname='arcade_profiles_nickname_uniq' AND i.indisunique AND i.indisvalid) THEN
  RAISE EXCEPTION 'Arcade names schema contract changed';
 END IF;
 FOREACH name_function IN ARRAY ARRAY['arcade_name_key(text)','arcade_set_nickname(uuid,text)','arcade_handle(uuid)','arcade_own_name(uuid)',
   'arcade_members(uuid)','arcade_player_name(uuid)','arcade_leaderboard(text,uuid,boolean,integer)','arcade_rivals(uuid,integer)'] LOOP
  IF NOT pg_catalog.has_function_privilege('service_role','public.'||name_function,'EXECUTE') THEN
   RAISE EXCEPTION 'Arcade names schema contract changed';
  END IF;
  FOREACH browser_role IN ARRAY ARRAY['anon','authenticated'] LOOP
   IF pg_catalog.has_function_privilege(browser_role,'public.'||name_function,'EXECUTE') THEN
    RAISE EXCEPTION 'Arcade names schema contract changed';
   END IF;
  END LOOP;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
