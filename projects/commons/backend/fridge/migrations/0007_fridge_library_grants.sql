SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.fridge_library_grants (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 library_id uuid NOT NULL REFERENCES public.fridge_library(id) ON DELETE CASCADE,
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 grantee_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz,
 CHECK (owner_user_id <> grantee_user_id)
);

CREATE UNIQUE INDEX fridge_library_grants_active_unique
 ON public.fridge_library_grants (library_id, grantee_user_id)
 WHERE revoked_at IS NULL;

CREATE INDEX fridge_library_grants_grantee
 ON public.fridge_library_grants (grantee_user_id, library_id)
 WHERE revoked_at IS NULL;

CREATE INDEX fridge_library_grants_library
 ON public.fridge_library_grants (library_id, created_at)
 WHERE revoked_at IS NULL;

ALTER TABLE public.fridge_library_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fridge_library_grants FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fridge_library_grants TO service_role;

CREATE FUNCTION public.fridge_find_member(p_identifier text)
 RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
 trimmed text := btrim(coalesce(p_identifier, ''));
 found uuid;
BEGIN
 IF trimmed = '' OR char_length(trimmed) > 320 THEN
  RETURN NULL;
 END IF;
 IF trimmed ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
  SELECT u.id INTO found FROM auth.users u
   WHERE u.id = trimmed::uuid AND u.is_anonymous IS NOT TRUE
   LIMIT 1;
  RETURN found;
 END IF;
 IF position('@' in trimmed) > 1 THEN
  SELECT u.id INTO found FROM auth.users u
   WHERE lower(u.email) = lower(trimmed) AND u.is_anonymous IS NOT TRUE
   LIMIT 1;
  RETURN found;
 END IF;
 RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.fridge_find_member(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_find_member(text) TO service_role;

CREATE OR REPLACE FUNCTION public.fridge_release_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 table_name text;
 role_name text;
 function_name text;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_schema_migrations WHERE version = 7) THEN
  RAISE EXCEPTION 'Fridge: migration receipt missing';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['fridge_drive_accounts', 'fridge_nodes', 'fridge_enrollments', 'fridge_handoffs',
  'fridge_objects', 'fridge_object_replicas', 'fridge_tasks', 'fridge_owner_settings', 'fridge_library',
  'fridge_library_members', 'fridge_cache_items', 'fridge_usage_daily', 'fridge_library_grants'] LOOP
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
  'public.fridge_record_usage(uuid,text,text,text,bigint,bigint,bigint,bigint,bigint,bigint,bigint)',
  'public.fridge_find_member(text)'] LOOP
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
