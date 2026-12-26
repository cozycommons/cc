-- A test account reads every library its owner has published, unless the owner chooses them one by one (0125).
-- Accounts created before this keep exactly the libraries their owner picked.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

ALTER TABLE public.commons_test_accounts
 ADD COLUMN fridge_access text NOT NULL DEFAULT 'chosen' CHECK (fridge_access IN ('all', 'chosen'));
ALTER TABLE public.commons_test_accounts ALTER COLUMN fridge_access SET DEFAULT 'all';

-- The row lock orders this against an owner taking access away: that sets 'chosen' first, then revokes,
-- so a sync either commits before the revoke or sees 'chosen' and adds nothing.
CREATE FUNCTION public.commons_share_fridge_with_test_account(p_test_account_id uuid)
 RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_account public.commons_test_accounts%ROWTYPE;
 v_added integer;
BEGIN
 SELECT * INTO v_account FROM public.commons_test_accounts WHERE id = p_test_account_id FOR UPDATE;
 IF NOT FOUND OR v_account.revoked_at IS NOT NULL OR v_account.fridge_access <> 'all'
  OR public.commons_get_role(v_account.owner_user_id) <> 'admin' THEN
  RETURN 0;
 END IF;
 UPDATE public.fridge_library_grants SET expires_at = NULL
  WHERE owner_user_id = v_account.owner_user_id AND grantee_user_id = v_account.test_user_id
   AND revoked_at IS NULL AND expires_at IS NOT NULL;
 INSERT INTO public.fridge_library_grants (library_id, owner_user_id, grantee_user_id)
  SELECT l.id, l.owner_user_id, v_account.test_user_id FROM public.fridge_library l
  WHERE l.owner_user_id = v_account.owner_user_id
  ON CONFLICT DO NOTHING;
 GET DIAGNOSTICS v_added = ROW_COUNT;
 RETURN v_added;
END $$;
REVOKE ALL ON FUNCTION public.commons_share_fridge_with_test_account(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commons_share_fridge_with_test_account(uuid) TO service_role;

CREATE FUNCTION public.commons_test_fridge_access_readiness()
 RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
 v_rpc regprocedure;
BEGIN
 IF NOT EXISTS (SELECT FROM public.dice_schema_migrations WHERE version = 125) THEN
  RAISE EXCEPTION 'Test account Fridge access migration receipt missing';
 END IF;
 IF NOT EXISTS (
  SELECT FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'commons_test_accounts' AND column_name = 'fridge_access' AND is_nullable = 'NO'
 ) THEN
  RAISE EXCEPTION 'Test account Fridge access column missing';
 END IF;
 FOREACH v_rpc IN ARRAY ARRAY[
  'public.commons_share_fridge_with_test_account(uuid)'::regprocedure,
  'public.commons_test_fridge_access_readiness()'::regprocedure
 ] LOOP
  IF has_function_privilege('anon', v_rpc, 'EXECUTE')
   OR has_function_privilege('authenticated', v_rpc, 'EXECUTE')
   OR NOT has_function_privilege('service_role', v_rpc, 'EXECUTE')
   OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc WHERE oid = v_rpc AND NOT prosecdef AND proconfig @> ARRAY['search_path=""']
   ) THEN
   RAISE EXCEPTION 'Test account Fridge access RPC contract changed: %', v_rpc;
  END IF;
 END LOOP;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.commons_test_fridge_access_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commons_test_fridge_access_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0124_release_readiness;
CREATE FUNCTION public.dice_release_readiness()
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 PERFORM public.dice_0124_release_readiness();
 RETURN public.commons_test_fridge_access_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
