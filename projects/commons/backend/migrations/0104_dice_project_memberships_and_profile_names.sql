SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE OR REPLACE VIEW public.commons_accounts WITH (security_barrier=true) AS
 SELECT u.id AS user_id, u.email,
        coalesce(nullif(btrim(p.display_name), ''), u.raw_user_meta_data->>'full_name',
                 u.raw_user_meta_data->>'name', u.email) AS display_name,
        u.email_confirmed_at IS NOT NULL AS verified
 FROM auth.users u LEFT JOIN public.commons_profiles p ON p.user_id = u.id
 WHERE u.is_anonymous IS NOT TRUE;
REVOKE ALL ON public.commons_accounts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.commons_accounts TO service_role;

CREATE TABLE public.commons_project_memberships (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 project text NOT NULL CHECK (project ~ '^[a-z][a-z0-9-]{0,29}$'),
 user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
 invited_email text CHECK (
  invited_email IS NULL OR (
   invited_email = lower(btrim(invited_email))
   AND length(invited_email) BETWEEN 4 AND 320
   AND position('@' in invited_email) > 1
   AND position(' ' in invited_email) = 0
  )
 ),
 role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'contributor', 'owner')),
 granted_by uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 claimed_at timestamptz,
 CHECK (user_id IS NOT NULL OR invited_email IS NOT NULL),
 CHECK (user_id IS NOT NULL OR claimed_at IS NULL)
);
CREATE UNIQUE INDEX commons_project_memberships_user_uidx
 ON public.commons_project_memberships (project, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX commons_project_memberships_pending_email_uidx
 ON public.commons_project_memberships (project, invited_email)
 WHERE user_id IS NULL AND invited_email IS NOT NULL;

CREATE TABLE public.commons_project_access_history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 project text NOT NULL CHECK (project ~ '^[a-z][a-z0-9-]{0,29}$'),
 target_user_id uuid,
 target_email text,
 actor_id uuid,
 action text NOT NULL CHECK (action IN ('grant', 'revoke', 'invite', 'cancel_invite', 'claim_invite')),
 role text CHECK (role IS NULL OR role IN ('member', 'contributor', 'owner')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX commons_project_access_history_project_id_idx
 ON public.commons_project_access_history (project, id DESC);

ALTER TABLE public.commons_project_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commons_project_access_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.commons_project_memberships, public.commons_project_access_history
 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.commons_project_memberships TO service_role;
GRANT SELECT, INSERT ON public.commons_project_access_history TO service_role;
REVOKE ALL ON SEQUENCE public.commons_project_memberships_id_seq, public.commons_project_access_history_id_seq
 FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE, SELECT ON SEQUENCE public.commons_project_memberships_id_seq, public.commons_project_access_history_id_seq
 TO service_role;

CREATE FUNCTION public.commons_check_project_access(p_project text, p_user_id uuid)
 RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_email text;
 v_verified boolean;
 v_role text;
 v_invite public.commons_project_memberships%ROWTYPE;
BEGIN
 IF p_project IS NULL OR p_project !~ '^[a-z][a-z0-9-]{0,29}$' THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid project.';
 END IF;
 SELECT lower(btrim(email)), verified INTO v_email, v_verified
 FROM public.commons_accounts WHERE user_id = p_user_id;
 IF v_verified IS NOT TRUE THEN RETURN 'none'; END IF;
 IF public.commons_get_role(p_user_id) = 'admin' THEN RETURN 'admin'; END IF;

 SELECT role INTO v_role FROM public.commons_project_memberships
 WHERE project = p_project AND user_id = p_user_id;
 IF FOUND THEN RETURN v_role; END IF;

 SELECT * INTO v_invite FROM public.commons_project_memberships
 WHERE project = p_project AND user_id IS NULL AND invited_email = v_email
 FOR UPDATE;
 IF FOUND THEN
  BEGIN
   UPDATE public.commons_project_memberships SET user_id = p_user_id, claimed_at = now()
   WHERE id = v_invite.id AND user_id IS NULL;
   INSERT INTO public.commons_project_access_history (project, target_user_id, target_email, actor_id, action, role)
   VALUES (p_project, p_user_id, v_email, p_user_id, 'claim_invite', v_invite.role);
   RETURN v_invite.role;
  EXCEPTION WHEN unique_violation THEN
   IF NOT EXISTS (SELECT FROM public.commons_project_memberships
                  WHERE project = p_project AND user_id = p_user_id) THEN
    RAISE;
   END IF;
  END;
 END IF;

 SELECT role INTO v_role FROM public.commons_project_memberships
 WHERE project = p_project AND user_id = p_user_id;
 RETURN coalesce(v_role, 'none');
END $$;

CREATE FUNCTION public.commons_grant_project_access(
 p_actor_id uuid, p_project text, p_user_id uuid, p_role text DEFAULT 'member'
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_email text;
 v_verified boolean;
BEGIN
 IF p_project IS NULL OR p_project !~ '^[a-z][a-z0-9-]{0,29}$' THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid project.';
 END IF;
 IF p_role IS NULL OR p_role NOT IN ('member', 'contributor', 'owner') THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid role.';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('commons-project-access:' || p_project, 0));
 IF public.commons_get_role(p_actor_id) <> 'admin' THEN
  RAISE SQLSTATE 'PT403' USING MESSAGE = 'Access denied.';
 END IF;
 SELECT lower(btrim(email)), verified INTO v_email, v_verified
 FROM public.commons_accounts WHERE user_id = p_user_id;
 IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Account not found.'; END IF;
 IF NOT v_verified THEN RAISE SQLSTATE 'PT422' USING MESSAGE = 'Account is not verified.'; END IF;

 DELETE FROM public.commons_project_memberships
 WHERE project = p_project AND user_id IS NULL AND invited_email = v_email;
 INSERT INTO public.commons_project_memberships AS membership (project, user_id, role, granted_by)
 VALUES (p_project, p_user_id, p_role, p_actor_id)
 ON CONFLICT (project, user_id) WHERE user_id IS NOT NULL DO UPDATE
 SET role = excluded.role, granted_by = excluded.granted_by
 WHERE membership.role IS DISTINCT FROM excluded.role;
 IF FOUND THEN
  INSERT INTO public.commons_project_access_history (project, target_user_id, target_email, actor_id, action, role)
  VALUES (p_project, p_user_id, v_email, p_actor_id, 'grant', p_role);
 END IF;
 RETURN p_role;
END $$;

CREATE FUNCTION public.commons_revoke_project_access(p_actor_id uuid, p_project text, p_user_id uuid)
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_email text;
 v_pending_role text;
 v_active_role text;
BEGIN
 IF p_project IS NULL OR p_project !~ '^[a-z][a-z0-9-]{0,29}$' THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid project.';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('commons-project-access:' || p_project, 0));
 IF public.commons_get_role(p_actor_id) <> 'admin' THEN
  RAISE SQLSTATE 'PT403' USING MESSAGE = 'Access denied.';
 END IF;
 SELECT lower(btrim(email)) INTO v_email FROM public.commons_accounts WHERE user_id = p_user_id;

 DELETE FROM public.commons_project_memberships
 WHERE project = p_project AND user_id IS NULL AND invited_email = v_email
 RETURNING role INTO v_pending_role;
 DELETE FROM public.commons_project_memberships WHERE project = p_project AND user_id = p_user_id
 RETURNING role INTO v_active_role;
 IF v_pending_role IS NULL AND v_active_role IS NULL THEN RETURN false; END IF;
 INSERT INTO public.commons_project_access_history (project, target_user_id, target_email, actor_id, action, role)
 VALUES (p_project, p_user_id, v_email, p_actor_id, 'revoke', coalesce(v_active_role, v_pending_role));
 RETURN true;
END $$;

CREATE FUNCTION public.commons_invite_project_email(
 p_actor_id uuid, p_project text, p_email text, p_role text DEFAULT 'member'
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_email text := lower(btrim(p_email));
 v_user_id uuid;
 v_role text;
BEGIN
 IF p_project IS NULL OR p_project !~ '^[a-z][a-z0-9-]{0,29}$' THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid project.';
 END IF;
 IF p_role IS NULL OR p_role NOT IN ('member', 'contributor', 'owner') THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid role.';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('commons-project-access:' || p_project, 0));
 IF public.commons_get_role(p_actor_id) <> 'admin' THEN
  RAISE SQLSTATE 'PT403' USING MESSAGE = 'Access denied.';
 END IF;
 IF v_email IS NULL OR length(v_email) NOT BETWEEN 4 AND 320 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid email.';
 END IF;

 LOOP
  SELECT role INTO v_role FROM public.commons_project_memberships
  WHERE project = p_project AND user_id IS NULL AND invited_email = v_email
  FOR UPDATE;
  IF FOUND THEN
   IF v_role <> p_role THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE =
     'A pending invite already exists for this email with a different role. Cancel it before re-inviting.';
   END IF;
   EXIT;
  END IF;

  SELECT user_id INTO v_user_id FROM public.commons_accounts WHERE lower(email) = v_email AND verified
  ORDER BY user_id LIMIT 1;
  IF FOUND THEN
   PERFORM public.commons_grant_project_access(p_actor_id, p_project, v_user_id, p_role);
   RETURN jsonb_build_object('kind', 'member', 'project', p_project, 'user_id', v_user_id::text,
                             'email', v_email, 'role', p_role);
  END IF;

  INSERT INTO public.commons_project_memberships (project, invited_email, role, granted_by)
  VALUES (p_project, v_email, p_role, p_actor_id)
  ON CONFLICT (project, invited_email) WHERE user_id IS NULL AND invited_email IS NOT NULL DO NOTHING
  RETURNING role INTO v_role;
  IF FOUND THEN
   INSERT INTO public.commons_project_access_history (project, target_email, actor_id, action, role)
   VALUES (p_project, v_email, p_actor_id, 'invite', v_role);
   EXIT;
  END IF;
 END LOOP;
 RETURN jsonb_build_object('kind', 'invite', 'project', p_project, 'email', v_email, 'role', v_role);
END $$;

CREATE FUNCTION public.commons_cancel_project_invite(p_actor_id uuid, p_project text, p_email text)
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_email text := lower(btrim(p_email));
 v_role text;
BEGIN
 IF p_project IS NULL OR p_project !~ '^[a-z][a-z0-9-]{0,29}$' THEN
  RAISE SQLSTATE 'PT422' USING MESSAGE = 'Invalid project.';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('commons-project-access:' || p_project, 0));
 IF public.commons_get_role(p_actor_id) <> 'admin' THEN
  RAISE SQLSTATE 'PT403' USING MESSAGE = 'Access denied.';
 END IF;

 DELETE FROM public.commons_project_memberships
 WHERE project = p_project AND user_id IS NULL AND invited_email = v_email
 RETURNING role INTO v_role;
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO public.commons_project_access_history (project, target_email, actor_id, action, role)
 VALUES (p_project, v_email, p_actor_id, 'cancel_invite', v_role);
 RETURN true;
END $$;

CREATE FUNCTION public.commons_project_memberships_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_table regclass;
 v_sequence regclass;
 v_rpc regprocedure;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 104) THEN
  RAISE EXCEPTION 'Project membership migration missing';
 END IF;
 FOREACH v_table IN ARRAY ARRAY[
  'public.commons_project_memberships'::regclass, 'public.commons_project_access_history'::regclass
 ] LOOP
  IF EXISTS (
   SELECT FROM pg_catalog.pg_roles
   WHERE rolname = 'commons_analytics_reader' AND has_any_column_privilege(oid, v_table, 'SELECT')
  ) THEN
   RAISE EXCEPTION 'Analytics reader has access to project membership table: %', v_table;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid = v_table AND relrowsecurity)
   OR has_any_column_privilege('anon', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
   OR has_any_column_privilege('authenticated', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
   OR has_table_privilege('anon', v_table, 'DELETE,TRUNCATE,TRIGGER')
   OR has_table_privilege('authenticated', v_table, 'DELETE,TRUNCATE,TRIGGER')
   OR NOT has_table_privilege('service_role', v_table, 'SELECT')
   OR NOT has_table_privilege('service_role', v_table, 'INSERT') THEN
   RAISE EXCEPTION 'Project membership table contract changed: %', v_table;
  END IF;
 END LOOP;
 IF NOT has_table_privilege('service_role', 'public.commons_project_memberships', 'UPDATE')
  OR NOT has_table_privilege('service_role', 'public.commons_project_memberships', 'DELETE')
  OR NOT has_table_privilege('service_role', 'public.commons_accounts', 'SELECT')
  OR has_any_column_privilege('anon', 'public.commons_accounts', 'SELECT')
  OR has_any_column_privilege('authenticated', 'public.commons_accounts', 'SELECT') THEN
  RAISE EXCEPTION 'Project membership and account privileges changed';
 END IF;
 FOREACH v_sequence IN ARRAY ARRAY[
  'public.commons_project_memberships_id_seq'::regclass, 'public.commons_project_access_history_id_seq'::regclass
 ] LOOP
  IF has_sequence_privilege('anon', v_sequence, 'USAGE,SELECT,UPDATE')
   OR has_sequence_privilege('authenticated', v_sequence, 'USAGE,SELECT,UPDATE')
   OR NOT has_sequence_privilege('service_role', v_sequence, 'USAGE') THEN
   RAISE EXCEPTION 'Project membership sequence contract changed: %', v_sequence;
  END IF;
 END LOOP;
 FOREACH v_rpc IN ARRAY ARRAY[
  'public.commons_check_project_access(text,uuid)'::regprocedure,
  'public.commons_grant_project_access(uuid,text,uuid,text)'::regprocedure,
  'public.commons_revoke_project_access(uuid,text,uuid)'::regprocedure,
  'public.commons_invite_project_email(uuid,text,text,text)'::regprocedure,
  'public.commons_cancel_project_invite(uuid,text,text)'::regprocedure,
  'public.commons_project_memberships_readiness()'::regprocedure
 ] LOOP
  IF has_function_privilege('anon', v_rpc, 'EXECUTE')
   OR has_function_privilege('authenticated', v_rpc, 'EXECUTE')
   OR NOT has_function_privilege('service_role', v_rpc, 'EXECUTE')
   OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc WHERE oid = v_rpc AND NOT prosecdef
     AND proconfig @> ARRAY['search_path=""']
   ) THEN
   RAISE EXCEPTION 'Project membership RPC contract changed: %', v_rpc;
  END IF;
 END LOOP;
 RETURN true;
END $$;

REVOKE ALL ON FUNCTION
 public.commons_check_project_access(text,uuid),
 public.commons_grant_project_access(uuid,text,uuid,text),
 public.commons_revoke_project_access(uuid,text,uuid),
 public.commons_invite_project_email(uuid,text,text,text),
 public.commons_cancel_project_invite(uuid,text,text),
 public.commons_project_memberships_readiness()
 FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
 public.commons_check_project_access(text,uuid),
 public.commons_grant_project_access(uuid,text,uuid,text),
 public.commons_revoke_project_access(uuid,text,uuid),
 public.commons_invite_project_email(uuid,text,text,text),
 public.commons_cancel_project_invite(uuid,text,text),
 public.commons_project_memberships_readiness()
 TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0103_release_readiness;
CREATE FUNCTION public.dice_release_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0103_release_readiness();
 RETURN public.commons_project_memberships_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
