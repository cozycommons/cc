-- Arcade catalog: immutable package versions, and sessions/runs that name their game and version.
-- Additive: existing sessions and runs are Sprint, existing sessions follow the active package.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.arcade_package_versions (
 digest text PRIMARY KEY CHECK(digest ~ '^[0-9a-f]{64}$'),
 games jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(games)='array'),
 size bigint CHECK(size > 0),
 manifest_version integer,
 published_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 published_at timestamptz NOT NULL DEFAULT now()
);
-- The package installed before versions existed becomes the first recorded version.
INSERT INTO public.arcade_package_versions(digest,published_by,published_at)
 SELECT digest,installed_by,installed_at FROM public.arcade_package ON CONFLICT DO NOTHING;
ALTER TABLE public.arcade_package_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_package_versions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT,INSERT ON public.arcade_package_versions TO service_role;

ALTER TABLE public.arcade_sessions
 ADD COLUMN game text NOT NULL DEFAULT 'sprint' CHECK(game ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
 ADD COLUMN package_digest text CHECK(package_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE public.arcade_runs
 ADD COLUMN game text NOT NULL DEFAULT 'sprint' CHECK(game ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
 -- Lets run history report completion without reading the replay XML.
 ADD COLUMN has_record boolean GENERATED ALWAYS AS (record IS NOT NULL) STORED;
CREATE INDEX arcade_runs_owner_game ON public.arcade_runs(user_id, game, started_at DESC, id);

-- Same signature and grants as 0095; a run now takes its game from its session.
CREATE OR REPLACE FUNCTION public.arcade_start_run(p_session_id uuid, p_user_id uuid) RETURNS uuid
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE run_id uuid := pg_catalog.gen_random_uuid(); session_game text;
BEGIN
 SELECT game INTO session_game FROM public.arcade_sessions
 WHERE id=p_session_id AND user_id=p_user_id AND expires_at > extract(epoch FROM now())::bigint
 FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Arcade session unavailable'; END IF;
 INSERT INTO public.arcade_runs(id,user_id,session_id,game) VALUES(run_id,p_user_id,p_session_id,session_game);
 UPDATE public.arcade_sessions SET current_run=run_id WHERE id=p_session_id AND user_id=p_user_id;
 RETURN run_id;
END $$;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0096_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0096_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=97)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='arcade_package_versions' AND c.relrowsecurity)
  OR pg_catalog.has_table_privilege('anon','public.arcade_package_versions','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.arcade_package_versions','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_package_versions','SELECT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_package_versions','INSERT')
  -- Versions are immutable: the service may add them, never rewrite them.
  OR pg_catalog.has_table_privilege('service_role','public.arcade_package_versions','UPDATE')
  OR NOT EXISTS(SELECT FROM information_schema.columns WHERE table_schema='public'
    AND table_name='arcade_sessions' AND column_name='package_digest')
  OR NOT EXISTS(SELECT FROM information_schema.columns WHERE table_schema='public'
    AND table_name='arcade_runs' AND column_name='has_record') THEN
  RAISE EXCEPTION 'Arcade catalog schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
