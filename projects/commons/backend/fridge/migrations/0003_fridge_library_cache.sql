SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.fridge_nodes
 ADD COLUMN approved_by_node_id uuid REFERENCES public.fridge_nodes(id) ON DELETE SET NULL,
 ADD COLUMN approval_witness text CHECK (approval_witness IN ('tailnet_owner')),
 ADD CHECK (approval_witness IS NOT NULL OR approved_by_node_id IS NULL);

CREATE TABLE public.fridge_owner_settings (
 owner_user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
 auto_approve_tailnet boolean NOT NULL DEFAULT true,
 cache_ttl_hours integer NOT NULL DEFAULT 168 CHECK (cache_ttl_hours BETWEEN 1 AND 720),
 updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.fridge_library (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL,
 object_sha256 text NOT NULL,
 label text NOT NULL CHECK (label ~ '^[a-z0-9-]{1,48}$'),
 kind text NOT NULL CHECK (kind IN ('media', 'site', 'game')),
 entry text NOT NULL DEFAULT '' CHECK (octet_length(entry) <= 1024),
 member_count integer NOT NULL CHECK (member_count BETWEEN 1 AND 20000),
 bytes bigint NOT NULL CHECK (bytes >= 0),
 published_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (owner_user_id, object_sha256),
 FOREIGN KEY (owner_user_id, object_sha256) REFERENCES public.fridge_objects(owner_user_id, sha256) ON DELETE CASCADE
);
CREATE INDEX fridge_library_owner ON public.fridge_library (owner_user_id, published_at);

CREATE TABLE public.fridge_library_members (
 library_id uuid NOT NULL REFERENCES public.fridge_library(id) ON DELETE CASCADE,
 path text COLLATE "C" NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 1024),
 size bigint NOT NULL CHECK (size >= 0),
 sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 content_type text NOT NULL CHECK (octet_length(content_type) <= 160),
 PRIMARY KEY (library_id, path)
);

CREATE TABLE public.fridge_cache_items (
 item_id text PRIMARY KEY CHECK (item_id ~ '^[0-9a-f]{32}$'),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 library_id uuid NOT NULL,
 path text COLLATE "C" NOT NULL,
 size bigint NOT NULL CHECK (size >= 0),
 sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'queued' CHECK (state IN ('cold', 'queued', 'filling', 'hot')),
 bytes_ready bigint NOT NULL DEFAULT 0 CHECK (bytes_ready BETWEEN 0 AND size),
 pinned boolean NOT NULL DEFAULT false,
 task_id uuid REFERENCES public.fridge_tasks(id) ON DELETE SET NULL,
 last_access_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (library_id, path),
 FOREIGN KEY (library_id, path) REFERENCES public.fridge_library_members(library_id, path) ON DELETE CASCADE,
 CHECK (state <> 'hot' OR bytes_ready = size),
 CHECK (state <> 'cold' OR bytes_ready = 0)
);
CREATE INDEX fridge_cache_items_owner ON public.fridge_cache_items (owner_user_id, last_access_at);
CREATE INDEX fridge_cache_items_lru ON public.fridge_cache_items (last_access_at) WHERE state = 'hot' AND NOT pinned;
CREATE INDEX fridge_cache_items_expiry ON public.fridge_cache_items (expires_at) WHERE NOT pinned;

ALTER TABLE public.fridge_owner_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_library ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_library_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_cache_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fridge_owner_settings, public.fridge_library, public.fridge_library_members,
 public.fridge_cache_items FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fridge_owner_settings, public.fridge_library,
 public.fridge_library_members, public.fridge_cache_items TO service_role;

CREATE FUNCTION public.fridge_approve_enrollment(p_enrollment_id uuid, p_user_id uuid, p_age_public_key text,
 p_by_node_id uuid, p_witness text)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 enrollment public.fridge_enrollments%ROWTYPE;
 new_node uuid;
 drive_nodes uuid[];
BEGIN
 IF (p_by_node_id IS NULL) <> (p_witness IS NULL) THEN
  RAISE EXCEPTION 'Fridge: witness needs a node';
 END IF;
 SELECT * INTO enrollment FROM public.fridge_enrollments WHERE id = p_enrollment_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN 'not_found';
 END IF;
 IF p_age_public_key IS NOT NULL AND enrollment.age_public_key <> p_age_public_key THEN
  RETURN 'key_mismatch';
 END IF;
 IF enrollment.state = 'approved' AND enrollment.owner_user_id = p_user_id THEN
  RETURN 'approved';
 END IF;
 IF enrollment.state <> 'pending' THEN
  RETURN 'conflict';
 END IF;
 IF enrollment.expires_at <= now() THEN
  RETURN 'expired';
 END IF;
 SELECT coalesce(array_agg(id ORDER BY approved_at), '{}') INTO drive_nodes FROM public.fridge_nodes
  WHERE owner_user_id = p_user_id AND revoked_at IS NULL AND has_drive;
 INSERT INTO public.fridge_nodes (owner_user_id, name, platform, age_public_key, fingerprint, approved_by_node_id,
  approval_witness)
  VALUES (p_user_id, enrollment.name, enrollment.platform, enrollment.age_public_key, enrollment.fingerprint,
   p_by_node_id, p_witness)
  RETURNING id INTO new_node;
 UPDATE public.fridge_enrollments SET state = 'approved', owner_user_id = p_user_id, node_id = new_node,
  decided_at = now() WHERE id = p_enrollment_id;
 IF cardinality(drive_nodes) > 0 THEN
  INSERT INTO public.fridge_tasks (owner_user_id, kind, params, eligible_node_ids)
   VALUES (p_user_id, 'handoff', jsonb_build_object('to_node_id', new_node), drive_nodes);
 END IF;
 RETURN 'approved';
END $$;

CREATE OR REPLACE FUNCTION public.fridge_approve_enrollment(p_enrollment_id uuid, p_user_id uuid)
 RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
 SELECT public.fridge_approve_enrollment(p_enrollment_id, p_user_id, NULL, NULL, NULL);
$$;

CREATE FUNCTION public.fridge_node_approve_enrollment(p_enrollment_id uuid, p_node_id uuid, p_age_public_key text,
 p_witness text)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 owner uuid;
BEGIN
 IF p_witness <> 'tailnet_owner' THEN
  RETURN 'forbidden';
 END IF;
 SELECT owner_user_id INTO owner FROM public.fridge_nodes WHERE id = p_node_id AND revoked_at IS NULL;
 IF owner IS NULL THEN
  RETURN 'forbidden';
 END IF;
 IF NOT coalesce((SELECT auto_approve_tailnet FROM public.fridge_owner_settings WHERE owner_user_id = owner), true) THEN
  RETURN 'forbidden';
 END IF;
 RETURN public.fridge_approve_enrollment(p_enrollment_id, owner, p_age_public_key, p_node_id, p_witness);
END $$;

CREATE FUNCTION public.fridge_publish_library(p_owner_user_id uuid, p_object_sha256 text, p_label text, p_kind text,
 p_entry text, p_members jsonb)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 existing uuid;
 created uuid;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_objects WHERE owner_user_id = p_owner_user_id AND sha256 = p_object_sha256) THEN
  RETURN 'not_found';
 END IF;
 SELECT id INTO existing FROM public.fridge_library
  WHERE owner_user_id = p_owner_user_id AND object_sha256 = p_object_sha256 FOR UPDATE;
 IF existing IS NOT NULL THEN
  IF p_entry <> '' AND NOT EXISTS (SELECT FROM public.fridge_library_members WHERE library_id = existing AND path = p_entry) THEN
   RETURN 'invalid_request';
  END IF;
  UPDATE public.fridge_library SET label = p_label, kind = p_kind, entry = p_entry WHERE id = existing;
  RETURN existing::text;
 END IF;
 INSERT INTO public.fridge_library (owner_user_id, object_sha256, label, kind, entry, member_count, bytes)
  SELECT p_owner_user_id, p_object_sha256, p_label, p_kind, p_entry, count(*), coalesce(sum((m->>'size')::bigint), 0)
  FROM jsonb_array_elements(p_members) m
  RETURNING id INTO created;
 INSERT INTO public.fridge_library_members (library_id, path, size, sha256, content_type)
  SELECT created, m.path, m.size, m.sha256, m.content_type
  FROM jsonb_to_recordset(p_members) AS m(path text, size bigint, sha256 text, content_type text);
 RETURN created::text;
END $$;

CREATE FUNCTION public.fridge_sweep_cache()
 RETURNS text[] LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
 WITH swept AS (DELETE FROM public.fridge_cache_items WHERE NOT pinned AND expires_at <= now() RETURNING item_id)
 SELECT coalesce(array_agg(item_id), '{}') FROM swept;
$$;

CREATE FUNCTION public.fridge_open_items(p_owner_user_id uuid, p_library_id uuid, p_paths text[], p_item_ids text[],
 p_cap bigint, p_item_cap bigint)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 ttl interval;
 member public.fridge_library_members%ROWTYPE;
 item public.fridge_cache_items%ROWTYPE;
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
  UPDATE public.fridge_cache_items SET last_access_at = now(), expires_at = now() + ttl
   WHERE item_id = p_item_ids[i] AND owner_user_id = p_owner_user_id AND state <> 'cold'
   RETURNING * INTO item;
  IF FOUND AND (item.state = 'hot' OR EXISTS (SELECT FROM public.fridge_tasks t
   WHERE t.id = item.task_id AND t.state IN ('queued', 'running'))) THEN
   answers := answers || jsonb_build_object('path', member.path, 'item_id', item.item_id, 'state', item.state);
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
  IF FOUND AND item.state <> 'cold' AND (item.state = 'hot' OR EXISTS (SELECT FROM public.fridge_tasks t
   WHERE t.id = item.task_id AND t.state IN ('queued', 'running'))) THEN
   answers := answers || jsonb_build_object('path', member.path, 'item_id', item.item_id, 'state', item.state);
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
   answers := answers || jsonb_build_object('path', member.path, 'item_id', item.item_id, 'state', item.state);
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
  answers := answers || jsonb_build_object('path', member.path, 'item_id', item.item_id, 'state', item.state);
 END LOOP;
 RETURN jsonb_build_object('items', answers, 'evicted', to_jsonb(evicted));
END $$;

CREATE FUNCTION public.fridge_pin_item(p_owner_user_id uuid, p_item_id text, p_pin_cap bigint)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 item public.fridge_cache_items%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('fridge_cache'));
 SELECT * INTO item FROM public.fridge_cache_items WHERE item_id = p_item_id AND owner_user_id = p_owner_user_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN 'not_found';
 END IF;
 IF item.pinned THEN
  RETURN 'pinned';
 END IF;
 IF (SELECT coalesce(sum(size), 0) FROM public.fridge_cache_items WHERE pinned) + item.size > p_pin_cap THEN
  RETURN 'pin_limit';
 END IF;
 UPDATE public.fridge_cache_items SET pinned = true WHERE item_id = p_item_id;
 RETURN 'pinned';
END $$;

CREATE FUNCTION public.fridge_cache_usage(p_owner_user_id uuid)
 RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
 SELECT jsonb_build_object(
  'used_bytes', coalesce(sum(size) FILTER (WHERE state = 'hot'), 0),
  'reserved_bytes', coalesce(sum(size) FILTER (WHERE state IN ('queued', 'filling')), 0),
  'pinned_bytes', coalesce(sum(size) FILTER (WHERE pinned), 0))
 FROM public.fridge_cache_items WHERE owner_user_id = p_owner_user_id;
$$;

REVOKE ALL ON FUNCTION public.fridge_approve_enrollment(uuid, uuid, text, uuid, text),
 public.fridge_node_approve_enrollment(uuid, uuid, text, text),
 public.fridge_publish_library(uuid, text, text, text, text, jsonb), public.fridge_sweep_cache(),
 public.fridge_open_items(uuid, uuid, text[], text[], bigint, bigint), public.fridge_pin_item(uuid, text, bigint),
 public.fridge_cache_usage(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_approve_enrollment(uuid, uuid, text, uuid, text),
 public.fridge_node_approve_enrollment(uuid, uuid, text, text),
 public.fridge_publish_library(uuid, text, text, text, text, jsonb), public.fridge_sweep_cache(),
 public.fridge_open_items(uuid, uuid, text[], text[], bigint, bigint), public.fridge_pin_item(uuid, text, bigint),
 public.fridge_cache_usage(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.fridge_release_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 table_name text;
 role_name text;
 function_name text;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_schema_migrations WHERE version = 3) THEN
  RAISE EXCEPTION 'Fridge: migration receipt missing';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['fridge_drive_accounts', 'fridge_nodes', 'fridge_enrollments', 'fridge_handoffs',
  'fridge_objects', 'fridge_object_replicas', 'fridge_tasks', 'fridge_owner_settings', 'fridge_library',
  'fridge_library_members', 'fridge_cache_items'] LOOP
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
  'public.fridge_sweep_cache()', 'public.fridge_open_items(uuid,uuid,text[],text[],bigint,bigint)',
  'public.fridge_pin_item(uuid,text,bigint)', 'public.fridge_cache_usage(uuid)'] LOOP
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
