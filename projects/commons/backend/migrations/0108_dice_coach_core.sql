-- Cozy Coach: multi-game coaching state, private map package index, and ephemeral per-user replays.
-- All tables are server-only (RLS enabled, service_role only); raw parsed replays live in the
-- private `coach-replays` bucket with bounded per-user retention while match/fight/grade summaries
-- persist permanently in Postgres.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.coach_profiles (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 handle text NOT NULL DEFAULT '' CHECK (char_length(handle) <= 80),
 region text NOT NULL DEFAULT '' CHECK (char_length(region) <= 32),
 primary_role text NOT NULL DEFAULT '' CHECK (char_length(primary_role) <= 40),
 primary_agents jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(primary_agents) = 'array'),
 cue_settings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cue_settings) = 'object'),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, game_id)
);

CREATE TABLE public.coach_matches (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 match_id text NOT NULL CHECK (match_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
 map_id text NOT NULL DEFAULT '' CHECK (char_length(map_id) <= 64),
 mode text NOT NULL DEFAULT '' CHECK (char_length(mode) <= 64),
 played_at timestamptz,
 agent text NOT NULL DEFAULT '' CHECK (char_length(agent) <= 64),
 stats_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(stats_json) = 'object'),
 has_replay boolean NOT NULL DEFAULT false,
 replay_object_key text,
 replay_sha256 text CHECK (replay_sha256 IS NULL OR replay_sha256 ~ '^[0-9a-f]{64}$'),
 replay_bytes bigint CHECK (replay_bytes IS NULL OR replay_bytes > 0),
 replay_pinned boolean NOT NULL DEFAULT false,
 replay_uploaded_at timestamptz,
 analysis_status text NOT NULL DEFAULT 'pending' CHECK (analysis_status IN ('pending', 'queued', 'ready', 'failed')),
 study_summary_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(study_summary_json) = 'object'),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, game_id, match_id)
);
CREATE INDEX coach_matches_user_game_played_idx
 ON public.coach_matches (user_id, game_id, played_at DESC NULLS LAST, updated_at DESC);
CREATE INDEX coach_matches_user_replay_retention_idx
 ON public.coach_matches (user_id, game_id, replay_pinned, replay_uploaded_at DESC NULLS LAST)
 WHERE has_replay = true;

CREATE TABLE public.coach_fights (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 match_id text NOT NULL CHECK (match_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
 fight_id text NOT NULL CHECK (fight_id ~ '^[A-Za-z0-9._:-]{1,64}$'),
 round_num integer NOT NULL CHECK (round_num >= 0),
 t_ms integer NOT NULL CHECK (t_ms >= 0),
 category text NOT NULL CHECK (category ~ '^[a-z0-9_-]{1,32}$'),
 metrics_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metrics_json) = 'object'),
 reel_tags jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reel_tags) = 'array'),
 PRIMARY KEY (user_id, game_id, match_id, fight_id),
 FOREIGN KEY (user_id, game_id, match_id)
  REFERENCES public.coach_matches (user_id, game_id, match_id) ON DELETE CASCADE
);
CREATE INDEX coach_fights_user_game_cat_idx
 ON public.coach_fights (user_id, game_id, category, match_id);

CREATE TABLE public.coach_utility_grades (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 match_id text NOT NULL CHECK (match_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
 grade_id text NOT NULL CHECK (grade_id ~ '^[A-Za-z0-9._:-]{1,64}$'),
 round_num integer NOT NULL CHECK (round_num >= 0),
 ability text NOT NULL CHECK (char_length(ability) BETWEEN 1 AND 64),
 grade text NOT NULL CHECK (char_length(grade) BETWEEN 1 AND 16),
 better_throw_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(better_throw_json) = 'object'),
 lesson_steps_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lesson_steps_json) = 'array'),
 PRIMARY KEY (user_id, game_id, match_id, grade_id),
 FOREIGN KEY (user_id, game_id, match_id)
  REFERENCES public.coach_matches (user_id, game_id, match_id) ON DELETE CASCADE
);

CREATE TABLE public.coach_playbooks (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 map_id text NOT NULL CHECK (map_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
 side text NOT NULL CHECK (side IN ('attack', 'defense', 'both')),
 plan_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(plan_json) = 'object'),
 saved_throws_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(saved_throws_json) = 'array'),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, game_id, map_id, side)
);

CREATE TABLE public.coach_practice_runs (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 source text NOT NULL CHECK (source IN ('coach_native', 'deathmatch', 'custom', 'external_import')),
 drill_type text NOT NULL CHECK (char_length(drill_type) BETWEEN 1 AND 64),
 score_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(score_json) = 'object'),
 played_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coach_practice_runs_user_game_played_idx
 ON public.coach_practice_runs (user_id, game_id, played_at DESC);

CREATE TABLE public.coach_cues (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 active_cues_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(active_cues_json) = 'array'),
 readiness_log_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(readiness_log_json) = 'array'),
 receipts_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(receipts_json) = 'array'),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (user_id, game_id)
);

CREATE TABLE public.coach_map_packages (
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 map_id text NOT NULL CHECK (map_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
 version_sha256 text NOT NULL CHECK (version_sha256 ~ '^[0-9a-f]{64}$'),
 display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 64),
 github_repo text NOT NULL CHECK (github_repo ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
 release_tag text NOT NULL CHECK (release_tag ~ '^coach-[a-z0-9][a-z0-9._-]{1,120}$'),
 asset_name text NOT NULL CHECK (asset_name ~ '^[A-Za-z0-9._-]{1,200}$'),
 archive_size bigint NOT NULL CHECK (archive_size > 0),
 manifest_json jsonb NOT NULL CHECK (jsonb_typeof(manifest_json) = 'object'),
 active boolean NOT NULL DEFAULT false,
 installed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 installed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (game_id, map_id, version_sha256)
);
CREATE UNIQUE INDEX coach_map_packages_one_active_idx
 ON public.coach_map_packages (game_id, map_id)
 WHERE active = true;

CREATE TABLE public.coach_replay_uploads (
 upload_id text PRIMARY KEY CHECK (upload_id ~ '^[0-9a-f]{32}$'),
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game_id text NOT NULL CHECK (game_id ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
 match_id text NOT NULL CHECK (match_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
 object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 256),
 expected_sha256 text NOT NULL CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
 expected_bytes bigint NOT NULL CHECK (expected_bytes > 0 AND expected_bytes <= 26214400),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'finalized', 'expired', 'discarded')),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coach_replay_uploads_user_expires_idx
 ON public.coach_replay_uploads (user_id, expires_at DESC);

DO $$
DECLARE
 tbl text;
BEGIN
 FOREACH tbl IN ARRAY ARRAY[
  'coach_profiles',
  'coach_matches',
  'coach_fights',
  'coach_utility_grades',
  'coach_playbooks',
  'coach_practice_runs',
  'coach_cues',
  'coach_map_packages',
  'coach_replay_uploads'
 ] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', tbl);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', tbl);
 END LOOP;
END $$;

INSERT INTO storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
 VALUES('coach-replays', 'coach-replays', false, 26214400, ARRAY['application/gzip'])
 ON CONFLICT(id) DO UPDATE SET public=false, file_size_limit=26214400, allowed_mime_types=ARRAY['application/gzip'];

CREATE POLICY coach_replays_browser_deny ON storage.objects AS RESTRICTIVE
 FOR ALL TO anon, authenticated
 USING (bucket_id <> 'coach-replays')
 WITH CHECK (bucket_id <> 'coach-replays');

CREATE FUNCTION public.coach_activate_map_package(
 p_game_id text,
 p_map_id text,
 p_version_sha256 text,
 p_display_name text,
 p_github_repo text,
 p_release_tag text,
 p_asset_name text,
 p_archive_size bigint,
 p_manifest_json jsonb,
 p_installed_by uuid
) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_game_id || ':' || p_map_id, 0));
 UPDATE public.coach_map_packages
  SET active = false
  WHERE game_id = p_game_id AND map_id = p_map_id AND active = true AND version_sha256 <> p_version_sha256;
 INSERT INTO public.coach_map_packages (
  game_id, map_id, version_sha256, display_name, github_repo, release_tag,
  asset_name, archive_size, manifest_json, active, installed_by, installed_at
 ) VALUES (
  p_game_id, p_map_id, p_version_sha256, p_display_name, p_github_repo, p_release_tag,
  p_asset_name, p_archive_size, p_manifest_json, true, p_installed_by, now()
 )
 ON CONFLICT (game_id, map_id, version_sha256) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  github_repo = EXCLUDED.github_repo,
  release_tag = EXCLUDED.release_tag,
  asset_name = EXCLUDED.asset_name,
  archive_size = EXCLUDED.archive_size,
  manifest_json = EXCLUDED.manifest_json,
  active = true,
  installed_by = EXCLUDED.installed_by,
  installed_at = now();
END $$;
REVOKE ALL ON FUNCTION public.coach_activate_map_package(text, text, text, text, text, text, text, bigint, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coach_activate_map_package(text, text, text, text, text, text, text, bigint, jsonb, uuid) TO service_role;

CREATE FUNCTION public.coach_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
 tbl text;
BEGIN
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=108)
  OR NOT EXISTS(SELECT FROM storage.buckets WHERE id='coach-replays' AND public=false AND file_size_limit=26214400)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_policy WHERE polrelid='storage.objects'::regclass
    AND polname='coach_replays_browser_deny' AND polpermissive=false)
  OR to_regprocedure('public.coach_activate_map_package(text,text,text,text,text,text,text,bigint,jsonb,uuid)') IS NULL
  OR pg_catalog.has_function_privilege('anon', 'public.coach_activate_map_package(text,text,text,text,text,text,text,bigint,jsonb,uuid)', 'EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated', 'public.coach_activate_map_package(text,text,text,text,text,text,text,bigint,jsonb,uuid)', 'EXECUTE')
  OR NOT pg_catalog.has_function_privilege('service_role', 'public.coach_activate_map_package(text,text,text,text,text,text,text,bigint,jsonb,uuid)', 'EXECUTE') THEN
  RAISE EXCEPTION 'Coach schema contract changed';
 END IF;
 FOREACH tbl IN ARRAY ARRAY[
  'coach_profiles',
  'coach_matches',
  'coach_fights',
  'coach_utility_grades',
  'coach_playbooks',
  'coach_practice_runs',
  'coach_cues',
  'coach_map_packages',
  'coach_replay_uploads'
 ] LOOP
  IF NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=tbl AND c.relrowsecurity)
   OR pg_catalog.has_table_privilege('anon', 'public.' || tbl, 'SELECT,INSERT,UPDATE,DELETE')
   OR pg_catalog.has_table_privilege('authenticated', 'public.' || tbl, 'SELECT,INSERT,UPDATE,DELETE')
   OR NOT pg_catalog.has_table_privilege('service_role', 'public.' || tbl, 'SELECT')
   OR NOT pg_catalog.has_table_privilege('service_role', 'public.' || tbl, 'INSERT')
   OR NOT pg_catalog.has_table_privilege('service_role', 'public.' || tbl, 'UPDATE')
   OR NOT pg_catalog.has_table_privilege('service_role', 'public.' || tbl, 'DELETE') THEN
   RAISE EXCEPTION 'Coach boundary missing on public.%', tbl;
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.coach_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coach_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0104_release_readiness;
CREATE FUNCTION public.dice_release_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.dice_0104_release_readiness();
 RETURN public.coach_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
