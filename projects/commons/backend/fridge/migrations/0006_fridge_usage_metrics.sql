SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.fridge_usage_daily (
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 day date NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
 app text NOT NULL DEFAULT 'direct' CHECK (char_length(app) <= 30 AND app ~ '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'),
 endpoint text NOT NULL CHECK (endpoint IN ('fridge_content', 'fridge_warm', 'arcade_map')),
 library_label text NOT NULL CHECK (library_label ~ '^[a-z0-9-]{1,48}$'),
 hot_hits bigint NOT NULL DEFAULT 0 CHECK (hot_hits >= 0),
 cold_thaws bigint NOT NULL DEFAULT 0 CHECK (cold_thaws >= 0),
 evictions bigint NOT NULL DEFAULT 0 CHECK (evictions >= 0),
 bytes_thawed bigint NOT NULL DEFAULT 0 CHECK (bytes_thawed >= 0),
 bytes_served bigint NOT NULL DEFAULT 0 CHECK (bytes_served >= 0),
 thaw_ms_total bigint NOT NULL DEFAULT 0 CHECK (thaw_ms_total >= 0),
 thaw_samples bigint NOT NULL DEFAULT 0 CHECK (thaw_samples >= 0),
 PRIMARY KEY (owner_user_id, day, app, endpoint, library_label)
);
CREATE INDEX fridge_usage_daily_owner_day ON public.fridge_usage_daily (owner_user_id, day DESC);

ALTER TABLE public.fridge_usage_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fridge_usage_daily FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fridge_usage_daily TO service_role;

CREATE FUNCTION public.fridge_record_usage(
 p_owner_user_id uuid,
 p_app text,
 p_endpoint text,
 p_library_label text,
 p_hot_hits bigint DEFAULT 0,
 p_cold_thaws bigint DEFAULT 0,
 p_evictions bigint DEFAULT 0,
 p_bytes_thawed bigint DEFAULT 0,
 p_bytes_served bigint DEFAULT 0,
 p_thaw_ms bigint DEFAULT 0,
 p_thaw_samples bigint DEFAULT 0
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 INSERT INTO public.fridge_usage_daily (
  owner_user_id, day, app, endpoint, library_label,
  hot_hits, cold_thaws, evictions, bytes_thawed, bytes_served, thaw_ms_total, thaw_samples
 ) VALUES (
  p_owner_user_id,
  (now() AT TIME ZONE 'utc')::date,
  coalesce(nullif(p_app, ''), 'direct'),
  p_endpoint,
  p_library_label,
  greatest(coalesce(p_hot_hits, 0), 0),
  greatest(coalesce(p_cold_thaws, 0), 0),
  greatest(coalesce(p_evictions, 0), 0),
  greatest(coalesce(p_bytes_thawed, 0), 0),
  greatest(coalesce(p_bytes_served, 0), 0),
  greatest(coalesce(p_thaw_ms, 0), 0),
  greatest(coalesce(p_thaw_samples, 0), 0)
 )
 ON CONFLICT (owner_user_id, day, app, endpoint, library_label) DO UPDATE SET
  hot_hits = public.fridge_usage_daily.hot_hits + excluded.hot_hits,
  cold_thaws = public.fridge_usage_daily.cold_thaws + excluded.cold_thaws,
  evictions = public.fridge_usage_daily.evictions + excluded.evictions,
  bytes_thawed = public.fridge_usage_daily.bytes_thawed + excluded.bytes_thawed,
  bytes_served = public.fridge_usage_daily.bytes_served + excluded.bytes_served,
  thaw_ms_total = public.fridge_usage_daily.thaw_ms_total + excluded.thaw_ms_total,
  thaw_samples = public.fridge_usage_daily.thaw_samples + excluded.thaw_samples;
END $$;

REVOKE ALL ON FUNCTION public.fridge_record_usage(
 uuid, text, text, text, bigint, bigint, bigint, bigint, bigint, bigint, bigint
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_record_usage(
 uuid, text, text, text, bigint, bigint, bigint, bigint, bigint, bigint, bigint
) TO service_role;

CREATE OR REPLACE FUNCTION public.fridge_release_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 table_name text;
 role_name text;
 function_name text;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_schema_migrations WHERE version = 6) THEN
  RAISE EXCEPTION 'Fridge: migration receipt missing';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['fridge_drive_accounts', 'fridge_nodes', 'fridge_enrollments', 'fridge_handoffs',
  'fridge_objects', 'fridge_object_replicas', 'fridge_tasks', 'fridge_owner_settings', 'fridge_library',
  'fridge_library_members', 'fridge_cache_items', 'fridge_usage_daily'] LOOP
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_class
   WHERE oid = pg_catalog.to_regclass('public.' || table_name) AND relrowsecurity) THEN
   RAISE EXCEPTION 'Fridge: table missing or RLS disabled';
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
   IF pg_catalog.has_any_column_privilege(role_name, 'public.' || table_name, 'SELECT,INSERT,UPDATE')
    OR pg_catalog.has_table_privilege(role_name, 'public.' || table_name, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'Fridge: unsafe browser grants';
   END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('service_role', 'public.' || table_name, 'SELECT') THEN
   RAISE EXCEPTION 'Fridge: service grants missing';
  END IF;
 END LOOP;
 FOREACH function_name IN ARRAY ARRAY['public.fridge_approve_enrollment(uuid,uuid)',
  'public.fridge_approve_enrollment(uuid,uuid,text,uuid,text)', 'public.fridge_node_approve_enrollment(uuid,uuid,text,text)',
  'public.fridge_claim_task(uuid,uuid,text[],integer)', 'public.fridge_settle_task(uuid,uuid,text,integer,jsonb,text)',
  'public.fridge_report_object(uuid,jsonb,text,text)', 'public.fridge_publish_library(uuid,text,text,text,text,jsonb)',
  'public.fridge_publish_library(uuid,text,text,text,text,jsonb,text)',
  'public.fridge_sweep_cache()', 'public.fridge_open_items(uuid,uuid,text[],text[],bigint,bigint)',
  'public.fridge_pin_item(uuid,text,bigint)', 'public.fridge_cache_usage(uuid)',
  'public.fridge_record_usage(uuid,text,text,text,bigint,bigint,bigint,bigint,bigint,bigint,bigint)'] LOOP
  IF pg_catalog.has_function_privilege('anon', function_name, 'EXECUTE')
   OR pg_catalog.has_function_privilege('authenticated', function_name, 'EXECUTE')
   OR NOT pg_catalog.has_function_privilege('service_role', function_name, 'EXECUTE') THEN
   RAISE EXCEPTION 'Fridge: unsafe RPC grants';
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.fridge_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_release_readiness() TO service_role;
