CREATE TABLE public.analytics_route_inventory (
 surface text NOT NULL CHECK (surface IN ('http', 'mcp')),
 route text NOT NULL CHECK (char_length(route) BETWEEN 1 AND 300),
 method text NOT NULL CHECK (char_length(method) BETWEEN 1 AND 16),
 project text CHECK (char_length(project) <= 80),
 first_registered_at timestamptz NOT NULL DEFAULT now(),
 last_registered_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (surface, route, method)
);

CREATE TABLE public.analytics_route_usage_daily (
 day date NOT NULL,
 surface text NOT NULL CHECK (surface IN ('http', 'mcp')),
 route text NOT NULL CHECK (char_length(route) BETWEEN 1 AND 300),
 method text NOT NULL CHECK (char_length(method) BETWEEN 1 AND 16),
 status_class smallint NOT NULL CHECK (status_class BETWEEN 1 AND 5),
 project text CHECK (char_length(project) <= 80),
 calls bigint NOT NULL CHECK (calls > 0),
 last_called_at timestamptz NOT NULL,
 PRIMARY KEY (day, surface, route, method, status_class)
);

CREATE TABLE public.analytics_route_users_daily (
 day date NOT NULL,
 surface text NOT NULL CHECK (surface IN ('http', 'mcp')),
 route text NOT NULL CHECK (char_length(route) BETWEEN 1 AND 300),
 method text NOT NULL CHECK (char_length(method) BETWEEN 1 AND 16),
 user_id uuid NOT NULL,
 project text CHECK (char_length(project) <= 80),
 calls bigint NOT NULL CHECK (calls > 0),
 last_called_at timestamptz NOT NULL,
 PRIMARY KEY (day, surface, route, method, user_id)
);

ALTER TABLE public.analytics_route_inventory ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analytics_route_usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analytics_route_users_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.analytics_route_inventory, public.analytics_route_usage_daily, public.analytics_route_users_daily
 FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.analytics_route_inventory, public.analytics_route_usage_daily TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.analytics_route_users_daily TO service_role;

CREATE FUNCTION public.analytics_register_routes(p_routes jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF p_routes IS NULL OR jsonb_typeof(p_routes) <> 'array' THEN
  RAISE EXCEPTION 'p_routes must be a JSON array';
 END IF;
 INSERT INTO public.analytics_route_inventory AS inventory (surface, route, method, project)
 SELECT DISTINCT ON (r.surface, r.route, r.method) r.surface, r.route, r.method, r.project
 FROM jsonb_to_recordset(p_routes) AS r(surface text, route text, method text, project text)
 ORDER BY r.surface, r.route, r.method
 ON CONFLICT (surface, route, method) DO UPDATE
 SET last_registered_at = now(), project = excluded.project;
END $$;
REVOKE ALL ON FUNCTION public.analytics_register_routes(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.analytics_register_routes(jsonb) TO service_role;

CREATE FUNCTION public.analytics_record_route_usage(p_usage jsonb, p_users jsonb) RETURNS void
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF p_usage IS NULL OR jsonb_typeof(p_usage) <> 'array' OR p_users IS NULL OR jsonb_typeof(p_users) <> 'array' THEN
  RAISE EXCEPTION 'p_usage and p_users must be JSON arrays';
 END IF;
 INSERT INTO public.analytics_route_usage_daily AS usage
  (day, surface, route, method, status_class, project, calls, last_called_at)
 SELECT r.day, r.surface, r.route, r.method, r.status_class, max(r.project), sum(r.calls), max(r.last_called_at)
 FROM jsonb_to_recordset(p_usage) AS r(day date, surface text, route text, method text, status_class smallint,
  project text, calls bigint, last_called_at timestamptz)
 GROUP BY r.day, r.surface, r.route, r.method, r.status_class
 ORDER BY r.day, r.surface, r.route, r.method, r.status_class
 ON CONFLICT (day, surface, route, method, status_class) DO UPDATE
 SET calls = usage.calls + excluded.calls,
  last_called_at = greatest(usage.last_called_at, excluded.last_called_at);
 INSERT INTO public.analytics_route_users_daily AS users
  (day, surface, route, method, user_id, project, calls, last_called_at)
 SELECT r.day, r.surface, r.route, r.method, r.user_id, max(r.project), sum(r.calls), max(r.last_called_at)
 FROM jsonb_to_recordset(p_users) AS r(day date, surface text, route text, method text, user_id uuid,
  project text, calls bigint, last_called_at timestamptz)
 GROUP BY r.day, r.surface, r.route, r.method, r.user_id
 ORDER BY r.day, r.surface, r.route, r.method, r.user_id
 ON CONFLICT (day, surface, route, method, user_id) DO UPDATE
 SET calls = users.calls + excluded.calls,
  last_called_at = greatest(users.last_called_at, excluded.last_called_at);
 DELETE FROM public.analytics_route_users_daily WHERE day < current_date - 400;
END $$;
REVOKE ALL ON FUNCTION public.analytics_record_route_usage(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.analytics_record_route_usage(jsonb, jsonb) TO service_role;

CREATE VIEW analytics.route_inventory WITH (security_barrier=true) AS
 SELECT surface, route, method, project, first_registered_at, last_registered_at,
 last_registered_at >= max(last_registered_at) OVER () - interval '15 minutes' AS is_current
 FROM public.analytics_route_inventory;
CREATE VIEW analytics.route_usage WITH (security_barrier=true) AS
 SELECT day, surface, route, method, status_class, project, calls, last_called_at
 FROM public.analytics_route_usage_daily;
CREATE VIEW analytics.route_users WITH (security_barrier=true) AS
 SELECT activity.day, activity.surface, activity.route, activity.method, activity.project,
 activity.user_id, people.display_name, activity.calls, activity.last_called_at
 FROM public.analytics_route_users_daily activity
 LEFT JOIN analytics.users people ON people.user_id = activity.user_id;
REVOKE ALL ON analytics.route_inventory, analytics.route_usage, analytics.route_users FROM PUBLIC, anon, authenticated;
GRANT SELECT ON analytics.route_inventory, analytics.route_usage, analytics.route_users TO commons_analytics_reader;

INSERT INTO public.analytics_saved_queries(title, sql, visualization, position) VALUES
('Route usage', $query$
WITH traffic AS (
 SELECT surface, route, method, sum(calls) AS calls,
 sum(calls) FILTER (WHERE status_class = 4) AS client_errors,
 sum(calls) FILTER (WHERE status_class = 5) AS server_errors,
 max(last_called_at) AS last_called_at
 FROM analytics.route_usage
 WHERE day >= $1::timestamptz::date AND day::timestamptz < $2::timestamptz
 AND ($3::text IS NULL OR project = $3::text)
 GROUP BY surface, route, method
), people AS (
 SELECT surface, route, method, count(DISTINCT user_id) AS users
 FROM analytics.route_users
 WHERE day >= $1::timestamptz::date AND day::timestamptz < $2::timestamptz
 AND ($3::text IS NULL OR project = $3::text)
 GROUP BY surface, route, method
)
SELECT traffic.surface, traffic.route, traffic.method, traffic.calls, coalesce(people.users, 0) AS users,
traffic.client_errors, traffic.server_errors, traffic.last_called_at
FROM traffic LEFT JOIN people
ON people.surface = traffic.surface AND people.route = traffic.route AND people.method = traffic.method
ORDER BY traffic.calls DESC, traffic.route
$query$, '{"type":"table"}', 10),
('Unused routes', $query$
SELECT inventory.surface, inventory.project, inventory.route, inventory.method, inventory.first_registered_at,
(SELECT max(ever.last_called_at) FROM analytics.route_usage ever
 WHERE ever.surface = inventory.surface AND ever.route = inventory.route
 AND (inventory.method = '*' OR ever.method = inventory.method)) AS last_called_at
FROM analytics.route_inventory inventory
WHERE inventory.is_current
AND ($3::text IS NULL OR inventory.project = $3::text)
AND NOT EXISTS (
 SELECT 1 FROM analytics.route_usage used
 WHERE used.surface = inventory.surface AND used.route = inventory.route
 AND (inventory.method = '*' OR used.method = inventory.method)
 AND used.day >= $1::timestamptz::date AND used.day::timestamptz < $2::timestamptz
)
ORDER BY inventory.surface, inventory.project, inventory.route, inventory.method
$query$, '{"type":"table"}', 11),
('Route users', $query$
SELECT coalesce(display_name, user_id::text) AS person, surface, route, method,
sum(calls) AS calls, max(last_called_at) AS last_called_at
FROM analytics.route_users
WHERE day >= $1::timestamptz::date AND day::timestamptz < $2::timestamptz
AND ($3::text IS NULL OR project = $3::text)
GROUP BY user_id, display_name, surface, route, method
ORDER BY calls DESC, person, route
$query$, '{"type":"table"}', 12);

CREATE FUNCTION public.analytics_route_usage_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 object_name text;
 view_oid oid;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 118) THEN
  RAISE EXCEPTION 'Route usage: migration receipt missing';
 END IF;
 FOREACH object_name IN ARRAY ARRAY['analytics_route_inventory', 'analytics_route_usage_daily', 'analytics_route_users_daily'] LOOP
  IF to_regclass('public.' || object_name) IS NULL THEN
   RAISE EXCEPTION 'Route usage: missing table public.%', object_name;
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = ('public.' || object_name)::regclass) THEN
   RAISE EXCEPTION 'Route usage: RLS disabled on public.%', object_name;
  END IF;
  IF has_table_privilege('anon', 'public.' || object_name, 'SELECT,INSERT,UPDATE,DELETE')
  OR has_table_privilege('authenticated', 'public.' || object_name, 'SELECT,INSERT,UPDATE,DELETE')
  OR NOT has_table_privilege('service_role', 'public.' || object_name, 'SELECT')
  OR NOT has_table_privilege('service_role', 'public.' || object_name, 'INSERT')
  OR NOT has_table_privilege('service_role', 'public.' || object_name, 'UPDATE') THEN
   RAISE EXCEPTION 'Route usage: wrong grants on public.%', object_name;
  END IF;
 END LOOP;
 IF NOT has_table_privilege('service_role', 'public.analytics_route_users_daily', 'DELETE') THEN
  RAISE EXCEPTION 'Route usage: service_role cannot apply user retention';
 END IF;
 FOREACH object_name IN ARRAY ARRAY['public.analytics_register_routes(jsonb)', 'public.analytics_record_route_usage(jsonb,jsonb)'] LOOP
  IF to_regprocedure(object_name) IS NULL
  OR has_function_privilege('anon', object_name, 'EXECUTE')
  OR has_function_privilege('authenticated', object_name, 'EXECUTE')
  OR NOT has_function_privilege('service_role', object_name, 'EXECUTE') THEN
   RAISE EXCEPTION 'Route usage: wrong grants on %', object_name;
  END IF;
 END LOOP;
 FOREACH object_name IN ARRAY ARRAY['route_inventory', 'route_usage', 'route_users'] LOOP
  SELECT c.oid INTO view_oid
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'analytics' AND c.relname = object_name AND c.relkind = 'v';
  IF view_oid IS NULL
  OR NOT pg_catalog.has_table_privilege('commons_analytics_reader', view_oid, 'SELECT')
  OR pg_catalog.has_table_privilege('anon', view_oid, 'SELECT')
  OR pg_catalog.has_table_privilege('authenticated', view_oid, 'SELECT') THEN
   RAISE EXCEPTION 'Route usage: wrong grants on analytics.%', object_name;
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.analytics_route_usage_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.analytics_route_usage_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0109_release_readiness;
CREATE FUNCTION public.dice_release_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0109_release_readiness();
 RETURN public.analytics_route_usage_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
