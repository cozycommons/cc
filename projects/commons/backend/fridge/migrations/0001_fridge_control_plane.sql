SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.fridge_drive_accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 label text NOT NULL CHECK (label ~ '^[a-z0-9-]{1,48}$'),
 upload_bytes_24h bigint NOT NULL DEFAULT 0 CHECK (upload_bytes_24h >= 0),
 cooldown_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (owner_user_id, label)
);

CREATE TABLE public.fridge_nodes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 name text NOT NULL CHECK (name ~ '^[a-z0-9-]{1,48}$'),
 platform text NOT NULL CHECK (platform IN ('windows', 'darwin', 'linux')),
 age_public_key text NOT NULL CHECK (age_public_key ~ '^age1[02-9ac-hj-np-z]{58}$'),
 fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{4}(-[0-9a-f]{4}){3}$'),
 token_hash text UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 drive_account_id uuid REFERENCES public.fridge_drive_accounts(id) ON DELETE SET NULL,
 has_drive boolean NOT NULL DEFAULT false,
 version text CHECK (version ~ '^[0-9A-Za-z.+-]{1,32}$'),
 approved_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz,
 last_seen_at timestamptz
);
CREATE INDEX fridge_nodes_owner ON public.fridge_nodes (owner_user_id) WHERE revoked_at IS NULL;

CREATE TABLE public.fridge_enrollments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK (name ~ '^[a-z0-9-]{1,48}$'),
 platform text NOT NULL CHECK (platform IN ('windows', 'darwin', 'linux')),
 age_public_key text NOT NULL CHECK (age_public_key ~ '^age1[02-9ac-hj-np-z]{58}$'),
 fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{4}(-[0-9a-f]{4}){3}$'),
 poll_token_hash text NOT NULL UNIQUE CHECK (poll_token_hash ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'denied')),
 owner_user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
 node_id uuid REFERENCES public.fridge_nodes(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
 decided_at timestamptz,
 token_issued_at timestamptz,
 CHECK ((state = 'approved') = (owner_user_id IS NOT NULL AND node_id IS NOT NULL))
);
CREATE INDEX fridge_enrollments_pending ON public.fridge_enrollments (created_at) WHERE state = 'pending';

CREATE TABLE public.fridge_handoffs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 from_node_id uuid NOT NULL REFERENCES public.fridge_nodes(id) ON DELETE CASCADE,
 node_id uuid NOT NULL REFERENCES public.fridge_nodes(id) ON DELETE CASCADE,
 sealed_payload text NOT NULL CHECK (sealed_payload ~ '^[A-Za-z0-9+/]+={0,2}$' AND octet_length(sealed_payload) <= 16384),
 created_at timestamptz NOT NULL DEFAULT now(),
 picked_up_at timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX fridge_handoffs_target ON public.fridge_handoffs (node_id, created_at);

CREATE SEQUENCE public.fridge_objects_revision;
CREATE TABLE public.fridge_objects (
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 kind text NOT NULL CHECK (kind IN ('archive', 'table')),
 class text NOT NULL CHECK (class IN ('regenerable', 'cited', 'irreplaceable')),
 label text NOT NULL CHECK (label ~ '^[a-z0-9-]{1,48}$'),
 size bigint NOT NULL CHECK (size >= 0),
 packed bigint NOT NULL CHECK (packed >= 0),
 wrapped_key text NOT NULL CHECK (wrapped_key ~ '^[A-Za-z0-9+/]+={0,2}$' AND octet_length(wrapped_key) <= 4096),
 archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
 replicas_required integer NOT NULL CHECK (replicas_required BETWEEN 1 AND 2),
 replicas_verified integer NOT NULL DEFAULT 0 CHECK (replicas_verified >= 0),
 durable_at timestamptz,
 hot_until timestamptz,
 pinned boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 revision bigint NOT NULL DEFAULT nextval('public.fridge_objects_revision'),
 PRIMARY KEY (owner_user_id, sha256)
);
ALTER SEQUENCE public.fridge_objects_revision OWNED BY public.fridge_objects.revision;
CREATE INDEX fridge_objects_mirror ON public.fridge_objects (owner_user_id, revision);

CREATE TABLE public.fridge_object_replicas (
 owner_user_id uuid NOT NULL,
 sha256 text NOT NULL,
 drive_account_id uuid NOT NULL REFERENCES public.fridge_drive_accounts(id) ON DELETE CASCADE,
 verified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (owner_user_id, sha256, drive_account_id),
 FOREIGN KEY (owner_user_id, sha256) REFERENCES public.fridge_objects(owner_user_id, sha256) ON DELETE CASCADE
);

CREATE TABLE public.fridge_tasks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK (kind IN ('thaw', 'freeze', 'send', 'receive', 'replicate', 'handoff')),
 sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object' AND octet_length(params::text) <= 4096),
 eligible_node_ids uuid[] NOT NULL CHECK (cardinality(eligible_node_ids) >= 1),
 state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
 lease_node uuid REFERENCES public.fridge_nodes(id) ON DELETE SET NULL,
 lease_until timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
 max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
 result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 4096)),
 code text CHECK (code ~ '^[a-z][a-z0-9_]{0,47}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((state = 'running') = (lease_node IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX fridge_tasks_claimable ON public.fridge_tasks (owner_user_id, created_at) WHERE state = 'queued';
CREATE INDEX fridge_tasks_running ON public.fridge_tasks (lease_until) WHERE state = 'running';

ALTER TABLE public.fridge_drive_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_object_replicas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fridge_tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fridge_drive_accounts, public.fridge_nodes, public.fridge_enrollments, public.fridge_handoffs,
 public.fridge_objects, public.fridge_object_replicas, public.fridge_tasks FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE public.fridge_objects_revision FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.fridge_drive_accounts, public.fridge_objects TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.fridge_nodes, public.fridge_enrollments, public.fridge_handoffs,
 public.fridge_tasks TO service_role;
GRANT SELECT, INSERT ON public.fridge_object_replicas TO service_role;
GRANT USAGE ON SEQUENCE public.fridge_objects_revision TO service_role;

CREATE FUNCTION public.fridge_approve_enrollment(p_enrollment_id uuid, p_user_id uuid)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 enrollment public.fridge_enrollments%ROWTYPE;
 new_node uuid;
 drive_nodes uuid[];
BEGIN
 SELECT * INTO enrollment FROM public.fridge_enrollments WHERE id = p_enrollment_id FOR UPDATE;
 IF NOT FOUND THEN
  RETURN 'not_found';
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
 INSERT INTO public.fridge_nodes (owner_user_id, name, platform, age_public_key, fingerprint)
  VALUES (p_user_id, enrollment.name, enrollment.platform, enrollment.age_public_key, enrollment.fingerprint)
  RETURNING id INTO new_node;
 UPDATE public.fridge_enrollments SET state = 'approved', owner_user_id = p_user_id, node_id = new_node,
  decided_at = now() WHERE id = p_enrollment_id;
 IF cardinality(drive_nodes) > 0 THEN
  INSERT INTO public.fridge_tasks (owner_user_id, kind, params, eligible_node_ids)
   VALUES (p_user_id, 'handoff', jsonb_build_object('to_node_id', new_node), drive_nodes);
 END IF;
 RETURN 'approved';
END $$;

CREATE FUNCTION public.fridge_claim_task(p_node_id uuid, p_owner_user_id uuid, p_kinds text[], p_lease_seconds integer)
 RETURNS SETOF public.fridge_tasks LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 picked uuid;
BEGIN
 UPDATE public.fridge_tasks SET
  state = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
  code = CASE WHEN attempts >= max_attempts THEN 'lease_expired' ELSE code END,
  lease_node = NULL, lease_until = NULL, updated_at = now()
  WHERE owner_user_id = p_owner_user_id AND state = 'running' AND lease_until <= now();
 SELECT id INTO picked FROM public.fridge_tasks
  WHERE owner_user_id = p_owner_user_id AND state = 'queued' AND kind = ANY (p_kinds)
   AND p_node_id = ANY (eligible_node_ids)
   AND EXISTS (SELECT FROM public.fridge_nodes n
    WHERE n.id = p_node_id AND n.owner_user_id = p_owner_user_id AND n.revoked_at IS NULL)
  ORDER BY created_at, id
  LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF picked IS NULL THEN
  RETURN;
 END IF;
 RETURN QUERY UPDATE public.fridge_tasks SET state = 'running', lease_node = p_node_id,
  lease_until = now() + make_interval(secs => p_lease_seconds), attempts = attempts + 1, updated_at = now()
  WHERE id = picked RETURNING *;
END $$;

CREATE FUNCTION public.fridge_settle_task(p_task_id uuid, p_node_id uuid, p_action text, p_lease_seconds integer,
 p_result jsonb, p_code text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 settled public.fridge_tasks%ROWTYPE;
BEGIN
 IF p_action NOT IN ('heartbeat', 'complete', 'fail') THEN
  RAISE EXCEPTION 'Unknown fridge task action';
 END IF;
 UPDATE public.fridge_tasks SET
  state = CASE p_action WHEN 'heartbeat' THEN 'running' WHEN 'complete' THEN 'done'
   ELSE CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END END,
  lease_node = CASE WHEN p_action = 'heartbeat' THEN lease_node END,
  lease_until = CASE WHEN p_action = 'heartbeat' THEN now() + make_interval(secs => p_lease_seconds) END,
  result = CASE WHEN p_action = 'complete' THEN p_result ELSE result END,
  code = CASE WHEN p_action = 'fail' THEN p_code ELSE code END,
  updated_at = now()
  WHERE id = p_task_id AND state = 'running' AND lease_node = p_node_id AND lease_until > now()
  RETURNING * INTO settled;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('state', 'lease_lost');
 END IF;
 RETURN jsonb_build_object('state', settled.state, 'lease_until', settled.lease_until);
END $$;

CREATE FUNCTION public.fridge_report_object(p_owner_user_id uuid, p_object jsonb, p_drive_label text,
 p_verified_sha256 text)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 account uuid;
 saved public.fridge_objects%ROWTYPE;
 verified integer;
BEGIN
 INSERT INTO public.fridge_objects (owner_user_id, sha256, kind, class, label, size, packed, wrapped_key,
  archive_sha256, replicas_required)
  VALUES (p_owner_user_id, p_object->>'sha256', p_object->>'kind', p_object->>'class', p_object->>'label',
   (p_object->>'size')::bigint, (p_object->>'packed')::bigint, p_object->>'wrapped_key', p_verified_sha256,
   CASE WHEN p_object->>'class' = 'irreplaceable' THEN 2 ELSE 1 END)
  ON CONFLICT (owner_user_id, sha256) DO NOTHING;
 SELECT * INTO saved FROM public.fridge_objects
  WHERE owner_user_id = p_owner_user_id AND sha256 = p_object->>'sha256' FOR UPDATE;
 IF saved.archive_sha256 <> p_verified_sha256 THEN
  RETURN 'replica_mismatch';
 END IF;
 INSERT INTO public.fridge_drive_accounts (owner_user_id, label) VALUES (p_owner_user_id, p_drive_label)
  ON CONFLICT (owner_user_id, label) DO NOTHING;
 SELECT id INTO account FROM public.fridge_drive_accounts WHERE owner_user_id = p_owner_user_id AND label = p_drive_label;
 INSERT INTO public.fridge_object_replicas (owner_user_id, sha256, drive_account_id)
  VALUES (p_owner_user_id, saved.sha256, account) ON CONFLICT DO NOTHING;
 SELECT count(*) INTO verified FROM public.fridge_object_replicas
  WHERE owner_user_id = p_owner_user_id AND sha256 = saved.sha256;
 IF verified <> saved.replicas_verified THEN
  UPDATE public.fridge_objects SET replicas_verified = verified,
   durable_at = CASE WHEN durable_at IS NULL AND verified >= replicas_required THEN now() ELSE durable_at END,
   revision = nextval('public.fridge_objects_revision')
   WHERE owner_user_id = p_owner_user_id AND sha256 = saved.sha256
   RETURNING * INTO saved;
 END IF;
 RETURN CASE WHEN saved.durable_at IS NULL THEN 'pending' ELSE 'durable' END;
END $$;

REVOKE ALL ON FUNCTION public.fridge_approve_enrollment(uuid, uuid), public.fridge_claim_task(uuid, uuid, text[], integer),
 public.fridge_settle_task(uuid, uuid, text, integer, jsonb, text), public.fridge_report_object(uuid, jsonb, text, text)
 FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fridge_approve_enrollment(uuid, uuid), public.fridge_claim_task(uuid, uuid, text[], integer),
 public.fridge_settle_task(uuid, uuid, text, integer, jsonb, text), public.fridge_report_object(uuid, jsonb, text, text) TO service_role;

CREATE FUNCTION public.fridge_release_readiness() RETURNS boolean
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 table_name text;
 role_name text;
 function_name text;
BEGIN
 IF NOT EXISTS (SELECT FROM public.fridge_schema_migrations WHERE version = 1) THEN
  RAISE EXCEPTION 'Fridge: migration receipt missing';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['fridge_drive_accounts', 'fridge_nodes', 'fridge_enrollments', 'fridge_handoffs',
  'fridge_objects', 'fridge_object_replicas', 'fridge_tasks'] LOOP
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
  'public.fridge_claim_task(uuid,uuid,text[],integer)', 'public.fridge_settle_task(uuid,uuid,text,integer,jsonb,text)',
  'public.fridge_report_object(uuid,jsonb,text,text)'] LOOP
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
