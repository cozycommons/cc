-- A shell session may start many runs. Each ranked record closes the run it
-- names, even if its reply arrives after Retry or Change mode.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION public.arcade_start_shell_run(p_session_id uuid, p_user_id uuid, p_game text) RETURNS uuid
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE run_id uuid := pg_catalog.gen_random_uuid();
BEGIN
 IF p_game IS NULL OR p_game NOT IN ('sprint','marathon','battle') THEN
  RAISE EXCEPTION 'Arcade shell mode unavailable';
 END IF;
 PERFORM 1 FROM public.arcade_sessions
 WHERE id=p_session_id AND user_id=p_user_id AND game='blocks-shell' AND package_digest IS NOT NULL
   AND expires_at > extract(epoch FROM now())::bigint FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Arcade shell session unavailable'; END IF;
 INSERT INTO public.arcade_runs(id,user_id,session_id,game) VALUES(run_id,p_user_id,p_session_id,p_game);
 RETURN run_id;
END $$;

CREATE FUNCTION public.arcade_save_shell_record(
 p_session_id uuid, p_user_id uuid, p_run_id uuid, p_game text, p_metrics jsonb, p_record text
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF p_record IS NULL THEN RAISE EXCEPTION 'Arcade shell record required'; END IF;
 PERFORM 1 FROM public.arcade_sessions
 WHERE id=p_session_id AND user_id=p_user_id AND game='blocks-shell' AND package_digest IS NOT NULL
   AND expires_at > extract(epoch FROM now())::bigint FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Arcade shell session unavailable'; END IF;

 UPDATE public.arcade_runs SET metrics=p_metrics, record=p_record
 WHERE id=p_run_id AND session_id=p_session_id AND user_id=p_user_id AND game=p_game AND record IS NULL;
 IF FOUND THEN
  PERFORM public.arcade_record_standing(p_user_id,p_game,p_metrics);
  RETURN true;
 END IF;

 -- Repeated records are acknowledged without changing the accepted result.
 IF EXISTS(SELECT FROM public.arcade_runs
   WHERE id=p_run_id AND session_id=p_session_id AND user_id=p_user_id AND game=p_game AND record IS NOT NULL) THEN
  RETURN false;
 END IF;
 RAISE EXCEPTION 'Arcade shell run unavailable';
END $$;

REVOKE ALL ON FUNCTION public.arcade_start_shell_run(uuid,uuid,text),
 public.arcade_save_shell_record(uuid,uuid,uuid,text,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.arcade_start_shell_run(uuid,uuid,text),
 public.arcade_save_shell_record(uuid,uuid,uuid,text,jsonb,text) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0098_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE signature text;
BEGIN
 PERFORM public.arcade_0098_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=102) THEN
  RAISE EXCEPTION 'Arcade shell migration missing';
 END IF;
 FOREACH signature IN ARRAY ARRAY['public.arcade_start_shell_run(uuid,uuid,text)',
                                  'public.arcade_save_shell_record(uuid,uuid,uuid,text,jsonb,text)'] LOOP
  IF NOT pg_catalog.has_function_privilege('service_role',signature,'EXECUTE')
     OR pg_catalog.has_function_privilege('anon',signature,'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated',signature,'EXECUTE') THEN
   RAISE EXCEPTION 'Arcade shell RPC permissions changed';
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
