-- Fungible test account pools, 20-account connect cardinality, and revocable
-- per-computer pool keys owned by verified Commons admins (0129).
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

DO $$
DECLARE
 v_con record;
BEGIN
 FOR v_con IN
  SELECT conname
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.commons_test_connects'::regclass
    AND contype = 'c'
    AND (
     pg_catalog.pg_get_constraintdef(oid) LIKE '%cardinality(accounts) <= 4%'
     OR pg_catalog.pg_get_constraintdef(oid) LIKE '%cardinality(allowed_ids) <= 4%'
     OR pg_catalog.pg_get_constraintdef(oid) LIKE '%claimed_at IS NULL%'
    )
 LOOP
  EXECUTE format('ALTER TABLE public.commons_test_connects DROP CONSTRAINT %I', v_con.conname);
 END LOOP;
END $$;

ALTER TABLE public.commons_test_connects
 ADD COLUMN pool boolean NOT NULL DEFAULT false,
 ADD COLUMN allowed_owner_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
 ADD CONSTRAINT commons_test_connects_accounts_check
  CHECK (cardinality(accounts) <= 20 AND array_position(accounts, NULL) IS NULL),
 ADD CONSTRAINT commons_test_connects_allowed_ids_check
  CHECK (cardinality(allowed_ids) BETWEEN 1 AND 20 AND array_position(allowed_ids, NULL) IS NULL),
 ADD CONSTRAINT commons_test_connects_claimed_check
  CHECK (claimed_at IS NULL OR allowed_ids IS NOT NULL OR allowed_owner_id IS NOT NULL),
 ADD CONSTRAINT commons_test_connects_pool_owner_check
  CHECK (allowed_owner_id IS NULL OR (pool AND answered_at IS NOT NULL)),
 ADD CONSTRAINT commons_test_connects_pool_accounts_check
  CHECK (NOT pool OR cardinality(accounts) = 0),
 ADD CONSTRAINT commons_test_connects_exclusive_allow_check
  CHECK (NOT (allowed_ids IS NOT NULL AND allowed_owner_id IS NOT NULL));

CREATE TABLE public.commons_test_pool_tokens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 4 AND 24),
 name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 40),
 opens_everything boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz,
 revoked_at timestamptz
);
CREATE INDEX commons_test_pool_tokens_owner_active_idx
 ON public.commons_test_pool_tokens (owner_user_id)
 WHERE revoked_at IS NULL;

ALTER TABLE public.commons_test_pool_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.commons_test_pool_tokens FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.commons_test_pool_tokens TO service_role;

-- 7-argument overload keeps the 0125 6-argument overload intact for rolling deploys
-- and commons_test_connect_readiness().
CREATE FUNCTION public.commons_start_test_connect(
 p_code text, p_secret_hash text, p_name text, p_accounts text[],
 p_seconds integer, p_cap integer, p_pool boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF p_cap IS NULL OR p_cap <= 0 THEN
  RETURN false;
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('commons_test_connects'));
 DELETE FROM public.commons_test_connects WHERE expires_at < now() - interval '1 hour';
 IF (SELECT count(*) FROM public.commons_test_connects WHERE answered_at IS NULL AND expires_at > now()) >= p_cap THEN
  RETURN false;
 END IF;
 INSERT INTO public.commons_test_connects (code, secret_hash, name, accounts, expires_at, pool)
  VALUES (p_code, p_secret_hash, p_name, p_accounts, now() + make_interval(secs => p_seconds), coalesce(p_pool, false));
 RETURN true;
END $$;

CREATE FUNCTION public.commons_claim_test_pool_connect(
 p_secret_hash text, p_token_hash text, p_token_prefix text, p_cap integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_ask public.commons_test_connects%ROWTYPE;
BEGIN
 IF p_secret_hash IS NULL OR p_secret_hash !~ '^[0-9a-f]{64}$'
  OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
  OR p_token_prefix IS NULL OR p_cap IS NULL OR p_cap <= 0 THEN
  RETURN jsonb_build_object('status', 'expired');
 END IF;
 SELECT * INTO v_ask FROM public.commons_test_connects WHERE secret_hash = p_secret_hash FOR UPDATE;
 IF NOT FOUND OR NOT v_ask.pool OR v_ask.claimed_at IS NOT NULL OR v_ask.expires_at <= now() THEN
  RETURN jsonb_build_object('status', 'expired');
 END IF;
 IF v_ask.answered_at IS NULL THEN
  RETURN jsonb_build_object('status', 'waiting');
 END IF;
 IF v_ask.allowed_owner_id IS NULL
  OR public.commons_get_role(v_ask.allowed_owner_id) IS DISTINCT FROM 'admin' THEN
  RETURN jsonb_build_object('status', 'denied');
 END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(
  pg_catalog.hashtext('commons_test_pool_tokens:' || v_ask.allowed_owner_id::text)
 );
 IF (SELECT count(*) FROM public.commons_test_pool_tokens
  WHERE owner_user_id = v_ask.allowed_owner_id AND revoked_at IS NULL) >= p_cap THEN
  RETURN jsonb_build_object('status', 'full', 'label', 'Agent pool');
 END IF;
 INSERT INTO public.commons_test_pool_tokens (owner_user_id, token_hash, token_prefix, name, opens_everything)
  VALUES (v_ask.allowed_owner_id, p_token_hash, p_token_prefix, v_ask.name, true);
 UPDATE public.commons_test_connects SET claimed_at = now() WHERE id = v_ask.id;
 RETURN jsonb_build_object('status', 'connected', 'pool', true, 'name', v_ask.name);
END $$;

REVOKE ALL ON FUNCTION
 public.commons_start_test_connect(text,text,text,text[],integer,integer,boolean),
 public.commons_claim_test_pool_connect(text,text,text,integer)
 FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
 public.commons_start_test_connect(text,text,text,text[],integer,integer,boolean),
 public.commons_claim_test_pool_connect(text,text,text,integer)
 TO service_role;

CREATE FUNCTION public.commons_test_pool_readiness()
 RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_table constant regclass := 'public.commons_test_pool_tokens'::regclass;
 v_rpc regprocedure;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 129) THEN
  RAISE EXCEPTION 'Test pool migration receipt missing';
 END IF;
 IF (SELECT count(*) FROM pg_catalog.pg_attribute WHERE NOT attisdropped
   AND attrelid = 'public.commons_test_connects'::regclass
   AND ((attname = 'pool' AND attnotnull) OR attname = 'allowed_owner_id')) <> 2 THEN
  RAISE EXCEPTION 'Test pool connect columns missing';
 END IF;
 IF EXISTS (
  SELECT FROM pg_catalog.pg_roles
  WHERE rolname = 'commons_analytics_reader' AND has_any_column_privilege(oid, v_table, 'SELECT')
 ) THEN
  RAISE EXCEPTION 'Analytics reader has access to test pool tokens';
 END IF;
 IF NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity)
  OR has_any_column_privilege('anon', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
  OR has_any_column_privilege('authenticated', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
  OR has_table_privilege('anon', v_table, 'DELETE,TRUNCATE,TRIGGER')
  OR has_table_privilege('authenticated', v_table, 'DELETE,TRUNCATE,TRIGGER')
  OR NOT has_table_privilege('service_role', v_table, 'SELECT')
  OR NOT has_table_privilege('service_role', v_table, 'INSERT')
  OR NOT has_table_privilege('service_role', v_table, 'UPDATE')
  OR NOT has_table_privilege('service_role', v_table, 'DELETE') THEN
  RAISE EXCEPTION 'Test pool tokens table contract changed';
 END IF;
 FOREACH v_rpc IN ARRAY ARRAY[
  'public.commons_start_test_connect(text,text,text,text[],integer,integer,boolean)'::regprocedure,
  'public.commons_claim_test_pool_connect(text,text,text,integer)'::regprocedure,
  'public.commons_test_pool_readiness()'::regprocedure
 ] LOOP
  IF has_function_privilege('anon', v_rpc, 'EXECUTE')
   OR has_function_privilege('authenticated', v_rpc, 'EXECUTE')
   OR NOT has_function_privilege('service_role', v_rpc, 'EXECUTE')
   OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc WHERE oid = v_rpc AND NOT prosecdef
     AND proconfig @> ARRAY['search_path=""']
   ) THEN
   RAISE EXCEPTION 'Test pool RPC contract changed: %', v_rpc;
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.commons_test_pool_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commons_test_pool_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0126_release_readiness;
CREATE FUNCTION public.dice_release_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0126_release_readiness();
 RETURN public.commons_test_pool_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
