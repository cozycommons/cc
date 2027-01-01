-- Isolated test accounts owned by verified Commons admins (0124).
-- Each test account has its own auth.users identity, can never become a Commons
-- admin or appear in commons_accounts, and authenticates only via revocable
-- hashed agent tokens or short-lived single-use sign-in codes.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.commons_test_accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 test_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
 label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz,
 revoked_at timestamptz,
 CHECK (owner_user_id <> test_user_id)
);
CREATE INDEX commons_test_accounts_owner_active_idx
 ON public.commons_test_accounts (owner_user_id, created_at DESC)
 WHERE revoked_at IS NULL;

CREATE TABLE public.commons_test_account_tokens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 test_account_id uuid NOT NULL REFERENCES public.commons_test_accounts(id) ON DELETE CASCADE,
 owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
 token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 4 AND 16),
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz,
 revoked_at timestamptz
);
CREATE INDEX commons_test_account_tokens_active_idx
 ON public.commons_test_account_tokens (test_account_id)
 WHERE revoked_at IS NULL;

CREATE TABLE public.commons_test_signin_tokens (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 test_account_id uuid NOT NULL REFERENCES public.commons_test_accounts(id) ON DELETE CASCADE,
 code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
 target_host text NOT NULL CHECK (
  char_length(target_host) BETWEEN 1 AND 253
  AND target_host = lower(btrim(target_host))
 ),
 issued_by_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz,
 CHECK (expires_at > created_at)
);
CREATE INDEX commons_test_signin_tokens_active_idx
 ON public.commons_test_signin_tokens (expires_at)
 WHERE consumed_at IS NULL;

ALTER TABLE public.commons_test_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commons_test_account_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commons_test_signin_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.commons_test_accounts, public.commons_test_account_tokens, public.commons_test_signin_tokens
 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE
 ON public.commons_test_accounts, public.commons_test_account_tokens, public.commons_test_signin_tokens
 TO service_role;

-- Exclude synthetic test accounts from commons_accounts so they can never
-- become Commons admins, claim email project invites, or show up as real people.
CREATE OR REPLACE VIEW public.commons_accounts WITH (security_barrier=true) AS
 SELECT u.id AS user_id, u.email,
        coalesce(nullif(btrim(p.display_name), ''), u.raw_user_meta_data->>'full_name',
                 u.raw_user_meta_data->>'name', u.email) AS display_name,
        u.email_confirmed_at IS NOT NULL AS verified
 FROM auth.users u LEFT JOIN public.commons_profiles p ON p.user_id = u.id
 WHERE u.is_anonymous IS NOT TRUE
   AND coalesce(u.raw_app_meta_data->>'commons_test_account', '') <> 'true'
   AND lower(coalesce(u.email, '')) NOT LIKE '%@testers.cozycommons.invalid'
   AND NOT EXISTS (SELECT 1 FROM public.commons_test_accounts t WHERE t.test_user_id = u.id);
REVOKE ALL ON public.commons_accounts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.commons_accounts TO service_role;

CREATE FUNCTION public.commons_consume_test_signin_token(p_code_hash text, p_target_host text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_host text := lower(btrim(coalesce(p_target_host, '')));
 v_token public.commons_test_signin_tokens%ROWTYPE;
 v_account public.commons_test_accounts%ROWTYPE;
BEGIN
 IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' OR v_host = '' THEN
  RETURN NULL;
 END IF;

 SELECT * INTO v_token
 FROM public.commons_test_signin_tokens
 WHERE code_hash = p_code_hash
 FOR UPDATE;
 IF NOT FOUND OR v_token.consumed_at IS NOT NULL OR v_token.expires_at <= now() OR v_token.target_host <> v_host THEN
  RETURN NULL;
 END IF;

 SELECT * INTO v_account
 FROM public.commons_test_accounts
 WHERE id = v_token.test_account_id
 FOR UPDATE;
 IF NOT FOUND OR v_account.revoked_at IS NOT NULL THEN
  RETURN NULL;
 END IF;

 IF public.commons_get_role(v_account.owner_user_id) <> 'admin' THEN
  RETURN NULL;
 END IF;

 UPDATE public.commons_test_signin_tokens
 SET consumed_at = now()
 WHERE id = v_token.id AND consumed_at IS NULL;
 IF NOT FOUND THEN
  RETURN NULL;
 END IF;

 UPDATE public.commons_test_accounts
 SET last_used_at = now()
 WHERE id = v_account.id;

 DELETE FROM public.commons_test_signin_tokens
 WHERE id IN (
  SELECT id FROM public.commons_test_signin_tokens
  WHERE (consumed_at IS NOT NULL AND consumed_at < now() - interval '1 day')
     OR expires_at < now() - interval '1 day'
  LIMIT 100
  FOR UPDATE SKIP LOCKED
 );

 RETURN jsonb_build_object(
  'test_account_id', v_account.id::text,
  'owner_user_id', v_account.owner_user_id::text,
  'test_user_id', v_account.test_user_id::text,
  'label', v_account.label
 );
END $$;

CREATE FUNCTION public.commons_exchange_test_account_token(p_token_hash text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_token public.commons_test_account_tokens%ROWTYPE;
 v_account public.commons_test_accounts%ROWTYPE;
BEGIN
 IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
  RETURN NULL;
 END IF;

 SELECT * INTO v_token
 FROM public.commons_test_account_tokens
 WHERE token_hash = p_token_hash
 FOR UPDATE;
 IF NOT FOUND OR v_token.revoked_at IS NOT NULL THEN
  RETURN NULL;
 END IF;

 SELECT * INTO v_account
 FROM public.commons_test_accounts
 WHERE id = v_token.test_account_id
 FOR UPDATE;
 IF NOT FOUND OR v_account.revoked_at IS NOT NULL THEN
  RETURN NULL;
 END IF;

 IF public.commons_get_role(v_account.owner_user_id) <> 'admin' THEN
  RETURN NULL;
 END IF;

 UPDATE public.commons_test_account_tokens
 SET last_used_at = now()
 WHERE id = v_token.id;

 UPDATE public.commons_test_accounts
 SET last_used_at = now()
 WHERE id = v_account.id;

 RETURN jsonb_build_object(
  'test_account_id', v_account.id::text,
  'owner_user_id', v_account.owner_user_id::text,
  'test_user_id', v_account.test_user_id::text,
  'label', v_account.label
 );
END $$;

REVOKE ALL ON FUNCTION
 public.commons_consume_test_signin_token(text,text),
 public.commons_exchange_test_account_token(text)
 FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
 public.commons_consume_test_signin_token(text,text),
 public.commons_exchange_test_account_token(text)
 TO service_role;

CREATE FUNCTION public.commons_test_accounts_readiness()
 RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_table regclass;
 v_rpc regprocedure;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 124) THEN
  RAISE EXCEPTION 'Test accounts migration receipt missing';
 END IF;
 FOREACH v_table IN ARRAY ARRAY[
  'public.commons_test_accounts'::regclass,
  'public.commons_test_account_tokens'::regclass,
  'public.commons_test_signin_tokens'::regclass
 ] LOOP
  IF EXISTS (
   SELECT FROM pg_catalog.pg_roles
   WHERE rolname = 'commons_analytics_reader' AND has_any_column_privilege(oid, v_table, 'SELECT')
  ) THEN
   RAISE EXCEPTION 'Analytics reader has access to test account table: %', v_table;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid = v_table AND relrowsecurity)
   OR has_any_column_privilege('anon', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
   OR has_any_column_privilege('authenticated', v_table, 'SELECT,INSERT,UPDATE,REFERENCES')
   OR has_table_privilege('anon', v_table, 'DELETE,TRUNCATE,TRIGGER')
   OR has_table_privilege('authenticated', v_table, 'DELETE,TRUNCATE,TRIGGER')
   OR NOT has_table_privilege('service_role', v_table, 'SELECT')
   OR NOT has_table_privilege('service_role', v_table, 'INSERT')
   OR NOT has_table_privilege('service_role', v_table, 'UPDATE')
   OR NOT has_table_privilege('service_role', v_table, 'DELETE') THEN
   RAISE EXCEPTION 'Test accounts table contract changed: %', v_table;
  END IF;
 END LOOP;
 IF NOT has_table_privilege('service_role', 'public.commons_accounts', 'SELECT')
  OR has_any_column_privilege('anon', 'public.commons_accounts', 'SELECT')
  OR has_any_column_privilege('authenticated', 'public.commons_accounts', 'SELECT') THEN
  RAISE EXCEPTION 'Commons accounts view privileges changed';
 END IF;
 FOREACH v_rpc IN ARRAY ARRAY[
  'public.commons_consume_test_signin_token(text,text)'::regprocedure,
  'public.commons_exchange_test_account_token(text)'::regprocedure,
  'public.commons_test_accounts_readiness()'::regprocedure
 ] LOOP
  IF has_function_privilege('anon', v_rpc, 'EXECUTE')
   OR has_function_privilege('authenticated', v_rpc, 'EXECUTE')
   OR NOT has_function_privilege('service_role', v_rpc, 'EXECUTE')
   OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc WHERE oid = v_rpc AND NOT prosecdef
     AND proconfig @> ARRAY['search_path=""']
   ) THEN
   RAISE EXCEPTION 'Test accounts RPC contract changed: %', v_rpc;
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.commons_test_accounts_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commons_test_accounts_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0118_release_readiness;
CREATE FUNCTION public.dice_release_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0118_release_readiness();
 RETURN public.commons_test_accounts_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
