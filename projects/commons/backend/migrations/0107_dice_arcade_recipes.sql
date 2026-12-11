-- Permanent deterministic game/mod recipes with optional TTL-expiring build artifacts.
-- Recipes outlive their compiled binary TTL so anyone can share a recipe_id long-term
-- and re-compile or re-warm that exact version on demand.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE public.arcade_recipes (
 recipe_id text PRIMARY KEY
  CONSTRAINT arcade_recipes_id_hex CHECK (recipe_id ~ '^[0-9a-f]{16}$'),
 game_id text NOT NULL
  CONSTRAINT arcade_recipes_game_id_format CHECK (game_id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
 title text NOT NULL
  CONSTRAINT arcade_recipes_title_len CHECK (char_length(title) BETWEEN 1 AND 120),
 channel text NOT NULL
  CONSTRAINT arcade_recipes_channel_valid CHECK (channel IN ('stable', 'preview', 'mod')),
 ttl_days integer
  CONSTRAINT arcade_recipes_ttl_rules CHECK (
   (channel = 'stable' AND ttl_days IS NULL)
   OR (channel IN ('preview', 'mod') AND ttl_days IS NOT NULL AND ttl_days > 0)
  ),
 expires_at bigint
  CONSTRAINT arcade_recipes_expires_nonneg CHECK (expires_at IS NULL OR expires_at >= 0),
 core jsonb NOT NULL
  CONSTRAINT arcade_recipes_core_object CHECK (jsonb_typeof(core) = 'object'),
 package_digest text
  CONSTRAINT arcade_recipes_digest_hex CHECK (package_digest IS NULL OR package_digest ~ '^[0-9a-f]{64}$'),
 created_by uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX arcade_recipes_game_updated_idx
 ON public.arcade_recipes (game_id, updated_at DESC);

ALTER TABLE public.arcade_recipes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.arcade_recipes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.arcade_recipes TO service_role;

ALTER FUNCTION public.arcade_readiness() RENAME TO arcade_0106_readiness;
CREATE FUNCTION public.arcade_readiness() RETURNS boolean
 LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 PERFORM public.arcade_0106_readiness();
 IF NOT EXISTS(SELECT FROM public.dice_schema_migrations WHERE version=107) THEN
  RAISE EXCEPTION 'Arcade recipes migration missing';
 END IF;
 IF to_regclass('public.arcade_recipes') IS NULL THEN
  RAISE EXCEPTION 'Arcade recipes table missing';
 END IF;
 IF has_table_privilege('anon', 'public.arcade_recipes', 'SELECT,INSERT,UPDATE,DELETE')
 OR has_table_privilege('authenticated', 'public.arcade_recipes', 'SELECT,INSERT,UPDATE,DELETE') THEN
  RAISE EXCEPTION 'Arcade recipes boundary missing';
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.arcade_readiness() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.arcade_readiness() TO service_role;
