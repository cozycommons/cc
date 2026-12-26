-- Tells agent traffic apart from people in the analytics views (0126).
-- Test account ids stay here after the account is deleted, so old traffic never turns into a person's.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.analytics_agent_users (
 user_id uuid PRIMARY KEY
);
ALTER TABLE public.analytics_agent_users ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.analytics_agent_users FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.analytics_agent_users TO service_role;
INSERT INTO public.analytics_agent_users (user_id) SELECT test_user_id FROM public.commons_test_accounts;

CREATE FUNCTION public.analytics_remember_agent_user() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 INSERT INTO public.analytics_agent_users (user_id) VALUES (NEW.test_user_id) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.analytics_remember_agent_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.analytics_remember_agent_user() TO service_role;
CREATE TRIGGER analytics_remember_agent_user AFTER INSERT ON public.commons_test_accounts
 FOR EACH ROW EXECUTE FUNCTION public.analytics_remember_agent_user();

CREATE OR REPLACE VIEW analytics.events WITH (security_barrier=true) AS
 SELECT event_id, created_at, app AS project, event_type::text, event_name, session_id, user_id, identity_status, path, metadata,
 CASE WHEN metadata->>'automated' = 'true'
  OR user_id IN (SELECT agents.user_id FROM public.analytics_agent_users agents)
  THEN 'agent' ELSE 'person' END AS actor
 FROM public.analytics_events WHERE schema_version=1;
CREATE OR REPLACE VIEW analytics.route_users WITH (security_barrier=true) AS
 SELECT activity.day, activity.surface, activity.route, activity.method, activity.project,
 activity.user_id, people.display_name, activity.calls, activity.last_called_at,
 CASE WHEN activity.surface = 'mcp'
  OR activity.user_id IN (SELECT agents.user_id FROM public.analytics_agent_users agents)
  THEN 'agent' ELSE 'person' END AS actor
 FROM public.analytics_route_users_daily activity
 LEFT JOIN analytics.users people ON people.user_id = activity.user_id;

CREATE FUNCTION public.analytics_agents_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_table constant regclass := 'public.analytics_agent_users'::regclass;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 126) THEN
  RAISE EXCEPTION 'Analytics agents: migration receipt missing';
 END IF;
 IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = v_table)
  OR has_table_privilege('anon', v_table, 'SELECT,INSERT,UPDATE,DELETE')
  OR has_table_privilege('authenticated', v_table, 'SELECT,INSERT,UPDATE,DELETE')
  OR NOT has_table_privilege('service_role', v_table, 'SELECT')
  OR NOT has_table_privilege('service_role', v_table, 'INSERT') THEN
  RAISE EXCEPTION 'Analytics agents: wrong grants on %', v_table;
 END IF;
 IF NOT EXISTS (
  SELECT FROM pg_catalog.pg_trigger
  WHERE tgrelid = 'public.commons_test_accounts'::regclass
  AND tgname = 'analytics_remember_agent_user' AND tgenabled = 'O'
 ) THEN
  RAISE EXCEPTION 'Analytics agents: test account trigger missing';
 END IF;
 IF (SELECT count(*) FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'analytics' AND c.relname IN ('events', 'route_users') AND a.attname = 'actor') <> 2 THEN
  RAISE EXCEPTION 'Analytics agents: actor column missing';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.analytics_agents_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.analytics_agents_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0125_release_readiness;
CREATE FUNCTION public.dice_release_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0125_release_readiness();
 RETURN public.analytics_agents_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
