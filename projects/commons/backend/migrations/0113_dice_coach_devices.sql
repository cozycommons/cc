SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.coach_devices (
 id uuid PRIMARY KEY,
 name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
 platform text NOT NULL CHECK (platform IN ('windows', 'darwin', 'linux')),
 user_code text NOT NULL,
 poll_hash text UNIQUE,
 expires_at timestamptz NOT NULL,
 state text NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'active', 'revoked')),
 user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
 token_hash text UNIQUE,
 last_seen_at timestamptz,
 CHECK ((state = 'pending') = (user_id IS NULL)),
 CHECK ((state = 'active') = (token_hash IS NOT NULL)),
 CHECK ((state IN ('pending', 'approved', 'denied')) = (poll_hash IS NOT NULL))
);
CREATE INDEX coach_devices_user ON public.coach_devices (user_id);
CREATE INDEX coach_devices_expiry ON public.coach_devices (expires_at) WHERE state IN ('pending', 'approved', 'denied');
ALTER TABLE public.coach_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.coach_devices FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.coach_devices TO service_role;

ALTER FUNCTION public.coach_readiness() RENAME TO coach_0108_readiness;
CREATE FUNCTION public.coach_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.coach_0108_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=113)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class WHERE oid='public.coach_devices'::regclass AND relrowsecurity)
  OR pg_catalog.has_table_privilege('anon','public.coach_devices','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.coach_devices','SELECT,INSERT,UPDATE,DELETE')
  OR NOT pg_catalog.has_table_privilege('service_role','public.coach_devices','SELECT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.coach_devices','INSERT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.coach_devices','UPDATE')
  OR NOT pg_catalog.has_table_privilege('service_role','public.coach_devices','DELETE') THEN
  RAISE EXCEPTION 'Coach device boundary missing';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.coach_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coach_readiness() TO service_role;
