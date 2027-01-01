-- Cozy Chefs: a signed-in cook's logged cooks, so a phone and a laptop tune the same oven.
-- One row per finished cook. Readings stay inside the row: at most one a minute, read and
-- written whole, and never queried one by one. Tunings are not stored; the page refits them
-- from the latest cooks on each piece of equipment.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.chefs_cooks (
 id uuid PRIMARY KEY,                -- made by the browser, so saving or importing a cook twice is harmless
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 technique text NOT NULL CHECK(technique ~ '^[a-z][a-z_]{0,31}$'),           -- roast, later sousvide
 equipment text NOT NULL CHECK(equipment ~ '^[a-z][a-z0-9_:-]{0,63}$'),     -- what the fit belongs to: oven:still, oven:fan
 started_at timestamptz NOT NULL,
 setup jsonb NOT NULL CHECK(jsonb_typeof(setup)='object' AND octet_length(setup::text) <= 4096),
 readings jsonb NOT NULL CHECK(jsonb_typeof(readings)='array' AND jsonb_array_length(readings) <= 1440),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chefs_cooks_latest ON public.chefs_cooks(user_id, equipment, started_at DESC);
ALTER TABLE public.chefs_cooks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.chefs_cooks FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.chefs_cooks TO service_role;

CREATE FUNCTION public.chefs_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=99)
  OR NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='chefs_cooks' AND c.relrowsecurity)
  OR pg_catalog.has_table_privilege('anon','public.chefs_cooks','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_table_privilege('authenticated','public.chefs_cooks','SELECT,INSERT,UPDATE,DELETE')
  OR pg_catalog.has_any_column_privilege('anon','public.chefs_cooks','SELECT,INSERT,UPDATE')
  OR pg_catalog.has_any_column_privilege('authenticated','public.chefs_cooks','SELECT,INSERT,UPDATE')
  -- A privilege list means "any of", so the grants the API needs are checked one at a time.
  OR NOT pg_catalog.has_table_privilege('service_role','public.chefs_cooks','SELECT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.chefs_cooks','INSERT')
  OR NOT pg_catalog.has_table_privilege('service_role','public.chefs_cooks','DELETE') THEN
  RAISE EXCEPTION 'Chefs schema contract changed';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.chefs_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.chefs_readiness() TO service_role;

ALTER FUNCTION public.dice_release_readiness() RENAME TO dice_0095_release_readiness;
CREATE FUNCTION public.dice_release_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.dice_0095_release_readiness();
 RETURN public.chefs_readiness();
END $$;
REVOKE ALL ON FUNCTION public.dice_release_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dice_release_readiness() TO service_role;
