-- Arcade standings: one row per player and game, kept current by the run-save function.
-- Replaces scanning recent runs on every game start, which also lost bests older
-- than the scan window, and gives leaderboards an indexable home.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE TABLE public.arcade_standings (
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 game text NOT NULL CHECK(game ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
 runs_recorded integer NOT NULL DEFAULT 0 CHECK(runs_recorded >= 0),
 best_time_ms integer CHECK(best_time_ms >= 0),   -- Sprint: fastest run that cleared 40 lines
 best_score bigint CHECK(best_score >= 0),          -- Marathon: highest score ...
 best_level integer CHECK(best_level >= 0),         -- ... and the level that run reached
 rank integer CHECK(rank >= 0),                     -- Battle: rank and half-stars from the latest record,
 half_stars integer CHECK(half_stars >= 0),         -- which the movie promotes and demotes itself
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id, game)
);
CREATE INDEX arcade_standings_best_time ON public.arcade_standings(game, best_time_ms) WHERE best_time_ms IS NOT NULL;
CREATE INDEX arcade_standings_best_score ON public.arcade_standings(game, best_score DESC) WHERE best_score IS NOT NULL;
ALTER TABLE public.arcade_standings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_standings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.arcade_standings TO service_role;

-- A metric as an integer, or NULL when absent or not a number.
CREATE FUNCTION public.arcade_metric(p_metrics jsonb, p_name text) RETURNS bigint
 LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
 SELECT CASE WHEN jsonb_typeof(p_metrics->p_name)='number' THEN (p_metrics->>p_name)::numeric::bigint END
$$;
REVOKE ALL ON FUNCTION public.arcade_metric(jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_metric(jsonb,text) TO service_role;

-- Fold one recorded run into its player's standing. Called once per run, when its record first arrives.
CREATE FUNCTION public.arcade_record_standing(p_user_id uuid, p_game text, p_metrics jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 run_time bigint := CASE WHEN p_game='sprint' AND coalesce(public.arcade_metric(p_metrics,'lines'),0) >= 40
                         THEN public.arcade_metric(p_metrics,'elapsed_ms') END;
 run_score bigint := CASE WHEN p_game='marathon' THEN public.arcade_metric(p_metrics,'score') END;
 run_level bigint := CASE WHEN p_game='marathon' THEN public.arcade_metric(p_metrics,'level') END;
 run_rank bigint := CASE WHEN p_game='battle' THEN public.arcade_metric(p_metrics,'rank') END;
 run_stars bigint := CASE WHEN p_game='battle' THEN public.arcade_metric(p_metrics,'half_stars') END;
BEGIN
 INSERT INTO public.arcade_standings AS s(user_id,game,runs_recorded,best_time_ms,best_score,best_level,rank,half_stars)
 VALUES(p_user_id,p_game,1,run_time,run_score,CASE WHEN run_score IS NOT NULL THEN run_level END,
        CASE WHEN run_stars IS NOT NULL THEN run_rank END,CASE WHEN run_rank IS NOT NULL THEN run_stars END)
 ON CONFLICT(user_id,game) DO UPDATE SET
  runs_recorded = s.runs_recorded + 1,
  best_time_ms = CASE WHEN run_time IS NOT NULL AND (s.best_time_ms IS NULL OR run_time < s.best_time_ms)
                      THEN run_time ELSE s.best_time_ms END,
  best_level = CASE WHEN run_score IS NOT NULL AND (s.best_score IS NULL OR run_score > s.best_score)
                    THEN run_level ELSE s.best_level END,
  best_score = CASE WHEN run_score IS NOT NULL AND (s.best_score IS NULL OR run_score > s.best_score)
                    THEN run_score ELSE s.best_score END,
  rank = CASE WHEN run_rank IS NOT NULL AND run_stars IS NOT NULL THEN run_rank ELSE s.rank END,
  half_stars = CASE WHEN run_rank IS NOT NULL AND run_stars IS NOT NULL THEN run_stars ELSE s.half_stars END,
  updated_at = now();
END $$;
REVOKE ALL ON FUNCTION public.arcade_record_standing(uuid,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_record_standing(uuid,text,jsonb) TO service_role;

-- Same signature and grants as 0095. The first record of a run updates the standing
-- in the same transaction; a repeated record call does not count the run twice.
CREATE OR REPLACE FUNCTION public.arcade_save_run(p_session_id uuid, p_user_id uuid, p_metrics jsonb, p_record text)
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE run_id uuid; had_record boolean; merged jsonb; run_game text;
BEGIN
 SELECT current_run INTO run_id FROM public.arcade_sessions
 WHERE id=p_session_id AND user_id=p_user_id AND expires_at > extract(epoch FROM now())::bigint
 FOR UPDATE;
 IF NOT FOUND OR run_id IS NULL THEN RAISE EXCEPTION 'Arcade run unavailable'; END IF;
 SELECT record IS NOT NULL INTO had_record FROM public.arcade_runs
 WHERE id=run_id AND user_id=p_user_id AND session_id=p_session_id;
 UPDATE public.arcade_runs SET metrics=metrics || coalesce(p_metrics,'{}'::jsonb),
  record=coalesce(p_record,record)
 WHERE id=run_id AND user_id=p_user_id AND session_id=p_session_id
 RETURNING metrics, game INTO merged, run_game;
 IF NOT FOUND THEN RAISE EXCEPTION 'Arcade run unavailable'; END IF;
 IF p_record IS NOT NULL AND NOT had_record THEN
  PERFORM public.arcade_record_standing(p_user_id, run_game, merged);
 END IF;
 RETURN true;
END $$;

-- Existing recorded runs, folded in start order so "latest" Battle standing is the newest.
DO $$
DECLARE run record;
BEGIN
 FOR run IN SELECT user_id, game, metrics FROM public.arcade_runs WHERE record IS NOT NULL
            ORDER BY started_at, id LOOP
  PERFORM public.arcade_record_standing(run.user_id, run.game, run.metrics);
 END LOOP;
END $$;

-- Run history outlives sessions: deleting an expired session keeps its runs.
ALTER TABLE public.arcade_runs ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE public.arcade_runs DROP CONSTRAINT arcade_runs_session_id_fkey;
ALTER TABLE public.arcade_runs ADD CONSTRAINT arcade_runs_session_id_fkey
 FOREIGN KEY(session_id) REFERENCES public.arcade_sessions(id) ON DELETE SET NULL;
CREATE INDEX arcade_sessions_expiry ON public.arcade_sessions(expires_at);

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0097_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0097_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=98)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='arcade_standings' AND c.relrowsecurity)
  OR pg_catalog.has_table_privilege('anon','public.arcade_standings','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.arcade_standings','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_standings','SELECT,INSERT,UPDATE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_record_standing(uuid,text,jsonb)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_record_standing(uuid,text,jsonb)','EXECUTE')
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_constraint WHERE conname='arcade_runs_session_id_fkey'
    AND conrelid='public.arcade_runs'::regclass AND confdeltype='n') THEN
  RAISE EXCEPTION 'Arcade standings schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
