-- Counts each live-room match once. The rooms Worker sends a result again until the API answers, so the same match can
-- arrive after a restart of the API, or after a timeout that hid a match that was already saved.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.arcade_room_match_receipts (
 match_id text PRIMARY KEY,
 recorded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.arcade_room_match_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arcade_room_match_receipts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.arcade_room_match_receipts TO service_role;

-- True when this call counted the match, false when an earlier one did. A second call at the same time waits for the
-- first. A match that is refused leaves no receipt, because both writes are one transaction.
CREATE FUNCTION public.arcade_record_room_match(p_match_id text, p_first_user uuid, p_second_user uuid, p_outcome text)
 RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF p_match_id IS NULL OR p_match_id = '' THEN
  RAISE EXCEPTION 'Arcade match unavailable';
 END IF;
 INSERT INTO public.arcade_room_match_receipts(match_id) VALUES (p_match_id) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM public.arcade_record_match(p_first_user, p_second_user, p_outcome);
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_record_room_match(text, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_record_room_match(text, uuid, uuid, text) TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0123_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0123_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=127)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='arcade_room_match_receipts' AND c.relrowsecurity)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_constraint WHERE conrelid='public.arcade_room_match_receipts'::regclass
      AND contype='p' AND pg_catalog.pg_get_constraintdef(oid)='PRIMARY KEY (match_id)')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_room_match_receipts','SELECT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.arcade_room_match_receipts','INSERT')
  OR pg_catalog.has_table_privilege('anon','public.arcade_room_match_receipts','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.arcade_room_match_receipts','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_function_privilege('service_role','public.arcade_record_room_match(text,uuid,uuid,text)','EXECUTE')
  OR pg_catalog.has_function_privilege('anon','public.arcade_record_room_match(text,uuid,uuid,text)','EXECUTE')
  OR pg_catalog.has_function_privilege('authenticated','public.arcade_record_room_match(text,uuid,uuid,text)','EXECUTE') THEN
  RAISE EXCEPTION 'Arcade room match schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
