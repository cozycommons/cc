SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE INDEX IF NOT EXISTS fridge_cache_items_task
 ON public.fridge_cache_items (task_id)
 WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS fridge_tasks_running_owner
 ON public.fridge_tasks (owner_user_id, lease_until)
 WHERE state = 'running';
DROP INDEX IF EXISTS public.fridge_tasks_running;

CREATE INDEX IF NOT EXISTS fridge_library_grants_owner
 ON public.fridge_library_grants (owner_user_id)
 WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS fridge_library_owner_app
 ON public.fridge_library (owner_user_id, app, published_at)
 WHERE app IS NOT NULL;

DROP INDEX IF EXISTS public.fridge_usage_daily_owner_day;

CREATE OR REPLACE FUNCTION public.fridge_sweep_cache()
 RETURNS text[] LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 swept text[];
BEGIN
 WITH removed AS (
  DELETE FROM public.fridge_cache_items
   WHERE NOT pinned AND expires_at <= now()
   RETURNING item_id
 )
 SELECT coalesce(array_agg(item_id), '{}') INTO swept FROM removed;

 DELETE FROM public.fridge_tasks
  WHERE id IN (
   SELECT id FROM public.fridge_tasks
    WHERE state IN ('done', 'failed') AND updated_at < now() - interval '14 days'
    ORDER BY updated_at
    LIMIT 500
  );

 RETURN coalesce(swept, '{}');
END $$;

REVOKE ALL ON FUNCTION public.fridge_sweep_cache() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_sweep_cache() TO service_role;

CREATE OR REPLACE FUNCTION public.fridge_open_items(p_owner_user_id uuid, p_library_id uuid, p_paths text[], p_item_ids text[],
 p_cap bigint, p_item_cap bigint)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 ttl interval;
 member public.fridge_library_members%ROWTYPE;
 item public.fridge_cache_items%ROWTYPE;
 prior_state text;
 object_sha text;
 drive_nodes uuid[];
 locked boolean := false;
 evicted text[] := '{}';
 swept text[];
 answers jsonb := '[]'::jsonb;
 committed bigint;
 victim record;
 new_task uuid;
 i integer;
BEGIN
 IF cardinality(p_paths) <> cardinality(p_item_ids) THEN
  RAISE EXCEPTION 'Fridge: paths and items differ';
 END IF;
 SELECT object_sha256 INTO object_sha FROM public.fridge_library WHERE id = p_library_id AND owner_user_id = p_owner_user_id;
 IF object_sha IS NULL THEN
  RAISE EXCEPTION 'fridge:not_found';
 END IF;
 SELECT make_interval(hours => coalesce((SELECT cache_ttl_hours FROM public.fridge_owner_settings
  WHERE owner_user_id = p_owner_user_id), 168)) INTO ttl;
 FOR i IN 1 .. coalesce(cardinality(p_paths), 0) LOOP
  SELECT * INTO member FROM public.fridge_library_members WHERE library_id = p_library_id AND path = p_paths[i];
  IF NOT FOUND THEN
   RAISE EXCEPTION 'fridge:not_found';
  END IF;
  IF member.size > p_item_cap THEN
   RAISE EXCEPTION 'fridge:too_large';
  END IF;
  SELECT * INTO item FROM public.fridge_cache_items
   WHERE item_id = p_item_ids[i] AND owner_user_id = p_owner_user_id AND state <> 'cold';
  IF FOUND AND (item.state = 'hot' OR EXISTS (SELECT FROM public.fridge_tasks t
   WHERE t.id = item.task_id AND t.state IN ('queued', 'running'))) THEN
   IF item.last_access_at < now() - interval '5 minutes' OR item.expires_at < now() + ttl - interval '5 minutes' THEN
    UPDATE public.fridge_cache_items SET last_access_at = now(), expires_at = now() + ttl
     WHERE item_id = item.item_id;
   END IF;
   answers := answers || jsonb_build_object(
    'path', member.path, 'item_id', item.item_id, 'state', item.state,
    'prior_state', item.state, 'bytes_ready', item.bytes_ready, 'size', item.size);
   CONTINUE;
  END IF;
  IF NOT locked THEN
   PERFORM pg_advisory_xact_lock(hashtext('fridge_cache'));
   locked := true;
   swept := public.fridge_sweep_cache();
   evicted := evicted || swept;
   SELECT coalesce(array_agg(id ORDER BY approved_at), '{}') INTO drive_nodes FROM public.fridge_nodes
    WHERE owner_user_id = p_owner_user_id AND revoked_at IS NULL AND has_drive;
  END IF;
  SELECT * INTO item FROM public.fridge_cache_items WHERE item_id = p_item_ids[i] FOR UPDATE;
  prior_state := CASE WHEN FOUND THEN item.state ELSE NULL END;
  IF FOUND AND item.state <> 'cold' AND (item.state = 'hot' OR EXISTS (SELECT FROM public.fridge_tasks t
   WHERE t.id = item.task_id AND t.state IN ('queued', 'running'))) THEN
   IF item.last_access_at < now() - interval '5 minutes' OR item.expires_at < now() + ttl - interval '5 minutes' THEN
    UPDATE public.fridge_cache_items SET last_access_at = now(), expires_at = now() + ttl
     WHERE item_id = item.item_id;
   END IF;
   answers := answers || jsonb_build_object(
    'path', member.path, 'item_id', item.item_id, 'state', item.state,
    'prior_state', item.state, 'bytes_ready', item.bytes_ready, 'size', item.size);
   CONTINUE;
  END IF;
  IF NOT FOUND OR item.state = 'cold' THEN
   SELECT coalesce(sum(size), 0) INTO committed FROM public.fridge_cache_items WHERE state <> 'cold';
   FOR victim IN SELECT item_id, size FROM public.fridge_cache_items
    WHERE state = 'hot' AND NOT pinned ORDER BY last_access_at, item_id LOOP
    EXIT WHEN committed + member.size <= p_cap;
    DELETE FROM public.fridge_cache_items WHERE item_id = victim.item_id;
    evicted := evicted || victim.item_id;
    committed := committed - victim.size;
   END LOOP;
   IF committed + member.size > p_cap THEN
    RAISE EXCEPTION 'fridge:cache_full';
   END IF;
  END IF;
  IF member.size = 0 THEN
   INSERT INTO public.fridge_cache_items (item_id, owner_user_id, library_id, path, size, sha256, state, expires_at)
    VALUES (p_item_ids[i], p_owner_user_id, p_library_id, member.path, 0, member.sha256, 'hot', now() + ttl)
    ON CONFLICT (item_id) DO UPDATE SET state = 'hot', bytes_ready = 0, last_access_at = now(), expires_at = now() + ttl
    RETURNING * INTO item;
   answers := answers || jsonb_build_object(
    'path', member.path, 'item_id', item.item_id, 'state', item.state,
    'prior_state', prior_state, 'bytes_ready', 0, 'size', 0);
   CONTINUE;
  END IF;
  IF EXISTS (SELECT FROM public.fridge_tasks t WHERE t.id = item.task_id AND t.state IN ('queued', 'running')) THEN
   new_task := item.task_id;
  ELSE
   IF cardinality(drive_nodes) = 0 THEN
    RAISE EXCEPTION 'fridge:unavailable';
   END IF;
   INSERT INTO public.fridge_tasks (owner_user_id, kind, sha256, params, eligible_node_ids)
    VALUES (p_owner_user_id, 'thaw', object_sha, jsonb_build_object('item_id', p_item_ids[i], 'path', member.path,
     'size', member.size, 'offset', CASE WHEN item.state IN ('queued', 'filling') THEN item.bytes_ready ELSE 0 END),
     drive_nodes)
    RETURNING id INTO new_task;
  END IF;
  INSERT INTO public.fridge_cache_items (item_id, owner_user_id, library_id, path, size, sha256, state, task_id,
   expires_at)
   VALUES (p_item_ids[i], p_owner_user_id, p_library_id, member.path, member.size, member.sha256, 'queued', new_task,
    now() + ttl)
   ON CONFLICT (item_id) DO UPDATE SET task_id = new_task, last_access_at = now(), expires_at = now() + ttl,
    state = CASE WHEN public.fridge_cache_items.state = 'cold' THEN 'queued' ELSE public.fridge_cache_items.state END
   RETURNING * INTO item;
  answers := answers || jsonb_build_object(
   'path', member.path, 'item_id', item.item_id, 'state', item.state,
   'prior_state', prior_state, 'bytes_ready', item.bytes_ready, 'size', item.size);
 END LOOP;
 RETURN jsonb_build_object('items', answers, 'evicted', to_jsonb(evicted));
END $$;

REVOKE ALL ON FUNCTION public.fridge_open_items(uuid, uuid, text[], text[], bigint, bigint)
 FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_open_items(uuid, uuid, text[], text[], bigint, bigint)
 TO service_role;

CREATE OR REPLACE FUNCTION public.fridge_release_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 table_name text;
 role_name text;
 function_name text;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_schema_migrations WHERE version = 8) THEN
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
