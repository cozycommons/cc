SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.fridge_library_grants
 ADD COLUMN granted_by_node uuid REFERENCES public.fridge_nodes(id) ON DELETE SET NULL,
 ADD COLUMN revoked_by_node uuid REFERENCES public.fridge_nodes(id) ON DELETE SET NULL,
 ADD CONSTRAINT fridge_library_grants_revoker CHECK (revoked_by_node IS NULL OR revoked_at IS NOT NULL);

CREATE FUNCTION public.fridge_share_people(p_owner_user_id uuid)
 RETURNS TABLE (grantee_user_id uuid, until timestamptz)
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 WITH mine AS (
  SELECT g.grantee_user_id, g.expires_at, g.revoked_at, g.revoked_by_node FROM public.fridge_library_grants g
   WHERE g.owner_user_id = p_owner_user_id AND (g.expires_at IS NULL OR g.expires_at > now() OR g.revoked_at IS NOT NULL)
 ), known AS (
  SELECT m.grantee_user_id, bool_or(m.revoked_at IS NULL) AS live,
   max(m.revoked_at) FILTER (WHERE m.revoked_by_node IS NULL) AS closed_at
   FROM mine m GROUP BY m.grantee_user_id
 )
 SELECT m.grantee_user_id, CASE WHEN bool_or(m.expires_at IS NULL) THEN NULL ELSE max(m.expires_at) END
  FROM mine m JOIN known k ON k.grantee_user_id = m.grantee_user_id
  WHERE (m.expires_at IS NULL OR m.expires_at > now())
   AND CASE WHEN k.live THEN m.revoked_at IS NULL
    ELSE m.revoked_by_node IS NOT NULL AND m.revoked_at > coalesce(k.closed_at, '-infinity'::timestamptz) END
  GROUP BY m.grantee_user_id;
$$;

CREATE FUNCTION public.fridge_node_share(p_owner_user_id uuid, p_node_id uuid, p_grantee_user_id uuid,
 p_library_ids uuid[], p_shared boolean)
 RETURNS uuid[] LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 access_until timestamptz;
 changed uuid[];
 added uuid[];
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_nodes WHERE id = p_node_id AND owner_user_id = p_owner_user_id
  AND revoked_at IS NULL) THEN
  RAISE EXCEPTION 'fridge:forbidden';
 END IF;
 PERFORM FROM public.fridge_library_grants
  WHERE owner_user_id = p_owner_user_id AND grantee_user_id = p_grantee_user_id ORDER BY id FOR UPDATE;
 SELECT until INTO access_until FROM public.fridge_share_people(p_owner_user_id)
  WHERE grantee_user_id = p_grantee_user_id;
 IF NOT FOUND THEN
  RAISE EXCEPTION 'fridge:person_not_added';
 END IF;
 IF NOT p_shared THEN
  WITH gone AS (
   UPDATE public.fridge_library_grants SET revoked_at = clock_timestamp(), revoked_by_node = p_node_id
    WHERE owner_user_id = p_owner_user_id AND grantee_user_id = p_grantee_user_id
     AND library_id = ANY (p_library_ids) AND revoked_at IS NULL
    RETURNING library_id)
  SELECT coalesce(array_agg(library_id), '{}') INTO changed FROM gone;
  RETURN changed;
 END IF;
 IF EXISTS (SELECT FROM unnest(p_library_ids) wanted WHERE NOT EXISTS (SELECT FROM public.fridge_library l
  WHERE l.id = wanted AND l.owner_user_id = p_owner_user_id)) THEN
  RAISE EXCEPTION 'fridge:not_found';
 END IF;
 WITH renewed AS (
  UPDATE public.fridge_library_grants SET expires_at = access_until, granted_by_node = p_node_id
   WHERE owner_user_id = p_owner_user_id AND grantee_user_id = p_grantee_user_id
    AND library_id = ANY (p_library_ids) AND revoked_at IS NULL AND expires_at <= now()
   RETURNING library_id)
 SELECT coalesce(array_agg(library_id), '{}') INTO changed FROM renewed;
 WITH created AS (
  INSERT INTO public.fridge_library_grants (library_id, owner_user_id, grantee_user_id, expires_at, granted_by_node)
   SELECT DISTINCT wanted, p_owner_user_id, p_grantee_user_id, access_until, p_node_id FROM unnest(p_library_ids) wanted
   ON CONFLICT (library_id, grantee_user_id) WHERE revoked_at IS NULL DO NOTHING
   RETURNING library_id)
 SELECT coalesce(array_agg(library_id), '{}') INTO added FROM created;
 RETURN changed || added;
END $$;

REVOKE ALL ON FUNCTION public.fridge_share_people(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_share_people(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.fridge_node_share(uuid, uuid, uuid, uuid[], boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_node_share(uuid, uuid, uuid, uuid[], boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.fridge_release_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 table_name text;
 role_name text;
 function_name text;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_schema_migrations WHERE version = 11) THEN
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
  'public.fridge_objects_summary(uuid)',
  'public.fridge_record_usage(uuid,text,text,text,bigint,bigint,bigint,bigint,bigint,bigint,bigint)',
  'public.fridge_find_member(text)', 'public.fridge_share_people(uuid)',
  'public.fridge_node_share(uuid,uuid,uuid,uuid[],boolean)'] LOOP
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
