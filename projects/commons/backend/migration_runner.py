"""Generate and run one serialized PostgreSQL migration session.

Every migration requires an individual receipt; missing history is never
inferred from a version checkpoint. Old receipts retain unknown checksums. Newly
applied files record hashes and reject later content changes.
"""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent

def normalize_url(url, pooler=""):
    match = re.match(r"^(postgres(?:ql)?://)postgres:([^@]+)@db\.([a-z0-9]+)\.supabase\.co:5432(/.*)$", url)
    if match:
        if not re.fullmatch(r"[a-z0-9.-]+\.pooler\.supabase\.com", pooler):
            raise ValueError("SUPABASE_DB_POOLER_HOST is required for a direct Supabase URL")
        return f"{match[1]}postgres.{match[3]}:{match[2]}@{pooler}:5432{match[4]}"
    return url

def sql_literal(value):
    return "'" + str(value).replace("'", "''") + "'"

def render(families):
    chunks = ["SET lock_timeout = '60s';", "SELECT pg_advisory_lock(hashtextextended('cozycommons:migrations', 0));"]
    chunks += [(ROOT / "schema_catalog_v1.sql").read_text()]
    application_chunks = []
    for family in families:
        directory = ROOT / ("commons/migrations" if family == "commons" else "trips/migrations" if family == "trips" else "floor_planner/migrations" if family == "floor_planner" else "smart_home/migrations" if family == "smart_home" else "cc_mcp/migrations" if family == "cc_mcp" else "fridge/migrations" if family == "fridge" else "migrations")
        patterns = (
            ["[0-9][0-9][0-9][0-9]_commons_*.sql"]
            if family == "commons"
            else ["[0-9][0-9][0-9][0-9]_venmo_*.sql"]
            if family == "venmo"
            else ["[0-9][0-9][0-9][0-9]_beli_*.sql"]
            if family == "beli"
            else ["[0-9][0-9][0-9][0-9]_trips_*.sql"]
            if family == "trips"
            else ["[0-9][0-9][0-9][0-9]_cc_mcp_*.sql"]
            if family == "cc_mcp"
            else ["[0-9][0-9][0-9][0-9]_floor_planner_*.sql"]
            if family == "floor_planner"
            else ["[0-9][0-9][0-9][0-9]_smart_home_*.sql"]
            if family == "smart_home"
            else ["[0-9][0-9][0-9][0-9]_fridge_*.sql"]
            if family == "fridge"
            else ["[0-9][0-9][0-9][0-9]_dice_*.sql", "[0-9][0-9][0-9][0-9]_analytics_*.sql"]
        )
        files = sorted(p for pattern in patterns for p in directory.glob(pattern))
        for prerequisite in (directory / "prerequisites").glob("*.sql"):
            if not (directory / prerequisite.name).is_file():
                raise ValueError("Prerequisite has no matching migration: " + prerequisite.name)
        prerequisites = {p: directory / "prerequisites" / p.name for p in files}
        prerequisite_hashes = {
            p: hashlib.sha256(prerequisites[p].read_bytes()).hexdigest() if prerequisites[p].is_file() else None
            for p in files
        }
        versions = [int(p.name[:4]) for p in files]
        if len(versions) != len(set(versions)):
            raise ValueError("Duplicate migration version in " + family)
        ledger = family + "_schema_migrations"
        marker = directory / (
            {
                "commons": "COMMONS_SCHEMA_CONTRACT_VERSION",
                "beli": "BELI_SCHEMA_CONTRACT_VERSION",
                "trips": "TRIPS_SCHEMA_CONTRACT_VERSION",
                "floor_planner": "FLOOR_PLANNER_SCHEMA_CONTRACT_VERSION",
                "smart_home": "SMART_HOME_SCHEMA_CONTRACT_VERSION",
                "cc_mcp": "CC_MCP_SCHEMA_CONTRACT_VERSION",
                "venmo": "VENMO_SCHEMA_CONTRACT_VERSION",
                "fridge": "FRIDGE_SCHEMA_CONTRACT_VERSION",
            }.get(family, "DICE_SCHEMA_CONTRACT_VERSION")
        )
        contract = int(marker.read_text().strip())
        if contract != max(versions):
            raise ValueError("Schema contract must equal latest migration")
        anchor = {"commons": "commons_scenes", "beli": "beli_accounts", "trips": "trips_groups",
                  "floor_planner": "floor_plan_documents", "smart_home": "smart_home_profiles", "cc_mcp": "cc_mcp_oauth_state", "venmo": "venmo_profiles",
                  "fridge": "fridge_nodes"}.get(
            family, "dice_profiles"
        )
        contract_file = directory / f"{family}_schema_contract.sql"
        chunks += [f"""DO $$ BEGIN
IF to_regclass('public.{ledger}') IS NULL AND to_regclass('public.{anchor}') IS NOT NULL THEN
 RAISE EXCEPTION 'Existing {family} schema has no migration history; explicit schema reconciliation is required';
END IF; END $$;""",
            f"CREATE TABLE IF NOT EXISTS public.{ledger} (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());",
            f"ALTER TABLE public.{ledger} ADD COLUMN IF NOT EXISTS checksum text;",
            f"ALTER TABLE public.{ledger} ADD COLUMN IF NOT EXISTS prerequisite_checksum text;",
            f"ALTER TABLE public.{ledger} ADD COLUMN IF NOT EXISTS recorded_via text NOT NULL DEFAULT 'legacy' CHECK (recorded_via IN ('legacy','executed','reconciled'));",
            f"ALTER TABLE public.{ledger} ENABLE ROW LEVEL SECURITY;",
            f"REVOKE ALL ON public.{ledger} FROM PUBLIC, anon, authenticated, service_role;",
            f"GRANT SELECT ON public.{ledger} TO service_role;"]
        expected_values = ",".join(
            f"({version},'{hashlib.sha256(path.read_bytes()).hexdigest()}',"
            f"{sql_literal(prerequisite_hashes[path]) if prerequisite_hashes[path] else 'NULL::text'})"
            for path, version in zip(files, versions)
        )
        chunks += [f"""DO $$ BEGIN
IF EXISTS (SELECT 1 FROM public.{ledger} WHERE version NOT IN ({','.join(map(str, versions))})) THEN
 RAISE EXCEPTION 'Unknown migration version in {family} history';
END IF;
IF EXISTS (SELECT 1 FROM (VALUES {expected_values}) expected(version,checksum,prerequisite_checksum)
 JOIN public.{ledger} applied USING(version)
 WHERE applied.checksum IS NOT NULL AND applied.checksum <> expected.checksum) THEN
 RAISE EXCEPTION 'Migration checksum changed in {family} history';
END IF;
IF EXISTS (SELECT 1 FROM (VALUES {expected_values}) expected(version,checksum,prerequisite_checksum)
 JOIN public.{ledger} applied USING(version)
 WHERE applied.prerequisite_checksum IS NOT NULL
 AND applied.prerequisite_checksum IS DISTINCT FROM expected.prerequisite_checksum) THEN
 RAISE EXCEPTION 'Migration prerequisite checksum changed in {family} history';
END IF;
IF EXISTS (SELECT 1 FROM (VALUES {expected_values}) expected(version,checksum,prerequisite_checksum)
 WHERE expected.version < (SELECT max(version) FROM public.{ledger})
 AND NOT EXISTS (SELECT 1 FROM public.{ledger} applied WHERE applied.version=expected.version)) THEN
 RAISE EXCEPTION 'Migration history gap in {family}; reconcile before deploying';
END IF;
END $$;"""]
        # Validate every selected family's history before applying any SQL.
        application_start = len(chunks)
        for path, version in zip(files, versions):
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            chunks += [f"""DO $$ BEGIN
IF EXISTS (SELECT 1 FROM public.{ledger} WHERE version={version} AND checksum IS NOT NULL AND checksum <> '{digest}') THEN
 RAISE EXCEPTION 'Migration checksum changed: {path.name}';
END IF; END $$;"""]
            chunks += [f"SELECT NOT EXISTS(SELECT 1 FROM public.{ledger} WHERE version={version}) AS pending \\gset",
                       "\\if :pending", f"\\echo Applying {path.name}", "BEGIN;"]
            prerequisite_hash = prerequisite_hashes[path]
            if prerequisite_hash:
                chunks += [f"\\echo Preparing prerequisite for {path.name}", prerequisites[path].read_text()]
            chunks += [path.read_text(),
                       f"INSERT INTO public.{ledger}(version,checksum,prerequisite_checksum,recorded_via) VALUES "
                       f"({version},'{digest}',{sql_literal(prerequisite_hash) if prerequisite_hash else 'NULL'},'executed');",
                       "COMMIT;", "\\endif"]
        chunks += [f"""DO $$ BEGIN
IF NOT EXISTS (SELECT 1 FROM public.{ledger} WHERE version={contract}) THEN
 RAISE EXCEPTION '{family} schema contract receipt missing';
END IF; END $$;""", contract_file.read_text()]
        application_chunks.extend(chunks[application_start:])
        del chunks[application_start:]
    chunks += application_chunks
    chunks += ["NOTIFY pgrst, 'reload schema';",
               "SELECT pg_advisory_unlock(hashtextextended('cozycommons:migrations', 0));"]
    return "\n".join(chunks) + "\n"

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--family", choices=["dice", "commons", "beli", "trips", "floor_planner", "smart_home", "cc_mcp", "venmo", "fridge", "all"], default="all")
    args = parser.parse_args()
    try:
        url = normalize_url(os.environ.get("SUPABASE_DB_URL", ""), os.environ.get("SUPABASE_DB_POOLER_HOST", ""))
        parsed = urlparse(url)
        if parsed.scheme not in {"postgres", "postgresql"} or not parsed.hostname:
            raise ValueError("SUPABASE_DB_URL must be a PostgreSQL connection URL")
        if parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            expected = os.environ.get("EXPECTED_SUPABASE_PROJECT", "")
            actual = (parsed.username or "").removeprefix("postgres.") if ".pooler.supabase.com" in parsed.hostname else parsed.hostname.removeprefix("db.").removesuffix(".supabase.co")
            if not expected or expected != actual:
                raise ValueError("EXPECTED_SUPABASE_PROJECT must match the hosted database")
        script = render(["dice", "commons", "beli", "trips", "floor_planner", "smart_home", "cc_mcp", "venmo", "fridge"] if args.family == "all" else [args.family])
    except ValueError as error:
        parser.error(str(error))
    # Keep passwords out of process arguments. psql inherits only the connection env.
    env = dict(os.environ, PGHOST=parsed.hostname, PGPORT=str(parsed.port or 5432),
               PGDATABASE=parsed.path.lstrip("/"), PGUSER=parsed.username or "postgres")
    from urllib.parse import unquote, parse_qs
    env["PGUSER"] = unquote(env["PGUSER"])
    if parsed.password is not None:
        env["PGPASSWORD"] = unquote(parsed.password)
    options = parse_qs(parsed.query)
    if parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
        env["PGSSLMODE"] = options.get("sslmode", ["require"])[0]
    result = subprocess.run(["psql", "-X", "-v", "ON_ERROR_STOP=1"], input=script, text=True, env=env)
    raise SystemExit(result.returncode)

if __name__ == "__main__":
    main()
