-- One-tap approval for an agent's computer, and test accounts that open all of
-- their owner's Fridge libraries, including ones published later (0125).
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.commons_test_accounts
 ADD COLUMN opens_everything boolean NOT NULL DEFAULT false;
ALTER TABLE public.commons_test_account_tokens
 ADD COLUMN name text NOT NULL DEFAULT 'Computer' CHECK (char_length(btrim(name)) BETWEEN 1 AND 40);

CREATE TABLE public.commons_test_connects (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 code text NOT NULL UNIQUE CHECK (code ~ '^[2-9A-HJ-NP-Z]{8}$'),
 secret_hash text NOT NULL UNIQUE CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
 name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 40),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 accounts text[] NOT NULL DEFAULT '{}' CHECK (cardinality(accounts) <= 4 AND array_position(accounts, NULL) IS NULL),
 allowed_ids uuid[] CHECK (cardinality(allowed_ids) BETWEEN 1 AND 4 AND array_position(allowed_ids, NULL) IS NULL),
 answered_at timestamptz,
 claimed_at timestamptz,
 CHECK (expires_at > created_at),
 CHECK (claimed_at IS NULL OR allowed_ids IS NOT NULL),
 CHECK (allowed_ids IS NULL OR answered_at IS NOT NULL)
);
CREATE INDEX commons_test_connects_expiry_idx ON public.commons_test_connects (expires_at);

ALTER TABLE public.commons_test_connects ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.commons_test_connects FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.commons_test_connects TO service_role;

CREATE FUNCTION public.commons_start_test_connect(p_code text, p_secret_hash text, p_name text, p_accounts text[], p_seconds integer, p_cap integer)
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('commons_test_connects'));
 DELETE FROM public.commons_test_connects WHERE expires_at < now() - interval '1 hour';
 IF (SELECT count(*) FROM public.commons_test_connects WHERE answered_at IS NULL AND expires_at > now()) >= p_cap THEN
  RETURN false;
 END IF;
 INSERT INTO public.commons_test_connects (code, secret_hash, name, accounts, expires_at)
  VALUES (p_code, p_secret_hash, p_name, p_accounts, now() + make_interval(secs => p_seconds));
 RETURN true;
END $$;

CREATE FUNCTION public.commons_claim_test_connect(p_secret_hash text, p_token_hashes text[], p_token_prefixes text[], p_cap integer)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_ask public.commons_test_connects%ROWTYPE;
 v_account public.commons_test_accounts%ROWTYPE;
 v_id uuid;
 v_labels text[] := '{}';
BEGIN
 SELECT * INTO v_ask FROM public.commons_test_connects WHERE secret_hash = p_secret_hash FOR UPDATE;
 IF NOT FOUND OR v_ask.claimed_at IS NOT NULL OR v_ask.expires_at <= now() THEN
  RETURN jsonb_build_object('status', 'expired');
 END IF;
 IF v_ask.answered_at IS NULL THEN
  RETURN jsonb_build_object('status', 'waiting');
 END IF;
 IF v_ask.allowed_ids IS NULL THEN
  RETURN jsonb_build_object('status', 'denied');
 END IF;

 PERFORM FROM public.commons_test_accounts WHERE id = ANY(v_ask.allowed_ids) ORDER BY id FOR UPDATE;
 FOREACH v_id IN ARRAY v_ask.allowed_ids LOOP
  SELECT * INTO v_account FROM public.commons_test_accounts WHERE id = v_id;
  IF NOT FOUND OR v_account.revoked_at IS NOT NULL
   OR public.commons_get_role(v_account.owner_user_id) IS DISTINCT FROM 'admin' THEN
   RETURN jsonb_build_object('status', 'denied');
  END IF;
  IF (SELECT count(*) FROM public.commons_test_account_tokens
   WHERE test_account_id = v_id AND revoked_at IS NULL) >= p_cap THEN
   RETURN jsonb_build_object('status', 'full', 'label', v_account.label);
  END IF;
  v_labels := v_labels || v_account.label;
 END LOOP;

 INSERT INTO public.commons_test_account_tokens (test_account_id, owner_user_id, token_hash, token_prefix, name)
  SELECT a.id, a.owner_user_id, p_token_hashes[w.n], p_token_prefixes[w.n], v_ask.name
  FROM unnest(v_ask.allowed_ids) WITH ORDINALITY AS w(id, n) JOIN public.commons_test_accounts a ON a.id = w.id;
 UPDATE public.commons_test_connects SET claimed_at = now() WHERE id = v_ask.id;
 RETURN jsonb_build_object('status', 'connected', 'labels', to_jsonb(v_labels));
END $$;

REVOKE ALL ON FUNCTION
 public.commons_start_test_connect(text,text,text,text[],integer,integer),
 public.commons_claim_test_connect(text,text[],text[],integer)
 FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
 public.commons_start_test_connect(text,text,text,text[],integer,integer),
 public.commons_claim_test_connect(text,text[],text[],integer)
 TO service_role;

CREATE FUNCTION public.commons_test_connect_readiness()
 RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_table constant regclass := 'public.commons_test_connects'::regclass;
 v_rpc regprocedure;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 125) THEN
  RAISE EXCEPTION 'Test connect migration receipt missing';
 END IF;
 IF (SELECT count(*) FROM pg_catalog.pg_attribute WHERE NOT attisdropped AND attnotnull AND (
   (attrelid = 'public.commons_test_accounts'::regclass AND attname = 'opens_everything')
   OR (attrelid = 'public.commons_test_account_tokens'::regclass AND attname = 'name'))) <> 2 THEN
  RAISE EXCEPTION 'Test connect columns missing';
 END IF;
 IF EXISTS (
  SELECT FROM pg_catalog.pg_roles
  WHERE rolname = 'commons_analytics_reader' AND has_any_column_privilege(oid, v_table, 'SELECT')
 ) THEN
  RAISE EXCEPTION 'Analytics reader has access to test connects';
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
  RAISE EXCEPTION 'Test connect table contract changed';
 END IF;
 FOREACH v_rpc IN ARRAY ARRAY[
  'public.commons_start_test_connect(text,text,text,text[],integer,integer)'::regprocedure,
  'public.commons_claim_test_connect(text,text[],text[],integer)'::regprocedure,
  'public.commons_test_connect_readiness()'::regprocedure
 ] LOOP
  IF has_function_privilege('anon', v_rpc, 'EXECUTE')
   OR has_function_privilege('authenticated', v_rpc, 'EXECUTE')
   OR NOT has_function_privilege('service_role', v_rpc, 'EXECUTE')
   OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc WHERE oid = v_rpc AND NOT prosecdef
     AND proconfig @> ARRAY['search_path=""']
   ) THEN
   RAISE EXCEPTION 'Test connect RPC contract changed: %', v_rpc;
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.commons_test_connect_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commons_test_connect_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0124_release_readiness;
CREATE FUNCTION public.dice_release_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0124_release_readiness();
 RETURN public.commons_test_connect_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
