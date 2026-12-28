"""Verify fresh and imported histories converge before removing adoption rules."""
import pytest

from tests.migration_harness import (
    checkout_release, disposable_migration_database, migrated_database, migrated_template,
    migration_database, reconciliation_release,
)


@pytest.fixture(scope="module")
def imported_template(tmp_path_factory):
    previous = checkout_release("fcdeb4f7db94413035c583bc9528b74d884e12ad", tmp_path_factory.mktemp("convergence") / "previous")
    with disposable_migration_database() as database:
        database.release(previous)
        prepare_import(database)
        yield database


@pytest.fixture(scope="module")
def canonical_catalog(migrated_template):
    return migrated_template.catalog()


@pytest.fixture
def imported_database(imported_template):
    with disposable_migration_database(template=imported_template) as database:
        yield database


def prepare_import(database):
    # Model the schema and receipt differences observed in the hosted catalog.
    database.sql("""
        DELETE FROM public.dice_schema_migrations WHERE version<42;
        UPDATE public.dice_schema_migrations SET checksum=NULL WHERE version BETWEEN 42 AND 78;
        ALTER TABLE public.dice_live_command_metrics RENAME CONSTRAINT dice_live_command_metrics_duration_check TO dice_live_command_metrics_duration_ms_check;
        ALTER TABLE public.dice_live_command_metrics RENAME CONSTRAINT dice_live_command_metrics_hedge_delay_check TO dice_live_command_metrics_hedge_delay_ms_check;
        ALTER TABLE public.dice_live_command_metrics DROP CONSTRAINT dice_live_command_metrics_referee_id_fkey;
        ALTER TABLE public.dice_live_command_metrics ADD CONSTRAINT dice_live_command_metrics_referee_id_fkey FOREIGN KEY(referee_id) REFERENCES public.dice_profiles(user_id);
        CREATE INDEX dice_live_command_metrics_match_idx ON public.dice_live_command_metrics(match_id,created_at DESC);
        GRANT ALL ON TABLE public.dice_profiles,public.dice_games,public.dice_game_players,public.dice_game_comments,public.dice_tournaments,public.dice_tournament_enrollments TO anon,authenticated;
        GRANT ALL ON SEQUENCE public.analytics_events_id_seq,public.commons_scene_commands_id_seq,public.dice_live_command_metrics_id_seq,public.dice_virtual_ledger_id_seq,public.dice_virtual_markets_id_seq,public.dice_virtual_picks_id_seq TO anon,authenticated;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon,authenticated;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon,authenticated,service_role;
        INSERT INTO auth.users(id) VALUES('11111111-1111-1111-1111-111111111111');
        INSERT INTO public.dice_profiles(user_id,display_name) VALUES('11111111-1111-1111-1111-111111111111','Preserved profile');
    """)


def catalog_difference(expected, actual):
    left = {(row['kind'], row['key']): row['definition'] for row in expected}
    right = {(row['kind'], row['key']): row['definition'] for row in actual}
    return [key for key in sorted(left.keys() | right.keys()) if left.get(key) != right.get(key)]


def test_fresh_schema_without_legacy_supabase_default_grants(migration_database, canonical_catalog):
    database = migration_database
    database.sql("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT,INSERT,UPDATE,DELETE ON TABLES FROM service_role;")
    database.release()
    assert catalog_difference(canonical_catalog, database.catalog()) == []
    for family in ('dice', 'commons', 'beli', 'trips', 'floor_planner', 'smart_home', 'cc_mcp', 'venmo', 'fridge'):
        denied = database.sql(f"SET ROLE service_role; DELETE FROM public.{family}_schema_migrations;", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr


def test_imported_and_fresh_schemas_are_identical(imported_database, canonical_catalog, reconciliation_release):
    database = imported_database
    receipts_before = database.sql("SELECT version,applied_at,checksum FROM public.dice_schema_migrations ORDER BY version;").stdout
    # Columns added after this fixture's release (0086 is_anonymous) are excluded.
    profile_row = "SELECT to_jsonb(p) - 'is_anonymous' FROM public.dice_profiles p;"
    profile_before = database.sql(profile_row).stdout
    database.release(reconciliation_release)
    database.release()
    assert database.sql("SELECT version,applied_at,checksum FROM public.dice_schema_migrations WHERE version>=42 AND version<84 ORDER BY version;").stdout == receipts_before
    assert database.sql(profile_row).stdout == profile_before
    assert database.sql("SELECT is_anonymous FROM public.dice_profiles;").stdout.strip() == 'f'
    assert catalog_difference(canonical_catalog, database.catalog()) == []
    assert database.sql("SELECT count(*) FROM public.dice_schema_migrations WHERE recorded_via='reconciled' AND reconciled_by=84;").stdout.strip() == '13'
    assert database.sql("SELECT recorded_via FROM public.dice_schema_migrations WHERE version=84;").stdout.strip() == 'executed'
    assert 'Applying ' not in database.release().stdout
    assert database.sql("SET ROLE service_role; SELECT public.dice_release_readiness();").stdout.strip() == 't'
    for role in ('anon', 'authenticated'):
        # 0086: results and profiles are served only through the API's anonymity layer.
        denied = database.sql(f"SET ROLE {role}; SELECT display_name FROM public.dice_profiles;", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr
        denied = database.sql(f"SET ROLE {role}; UPDATE public.dice_profiles SET display_name='forbidden';", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr
        denied = database.sql(f"SET ROLE {role}; SELECT nextval('public.dice_virtual_picks_id_seq');", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr


@pytest.mark.parametrize('drift', [
    "ALTER TABLE public.dice_profiles ADD COLUMN unexpected_column text;",
    "GRANT SELECT(enabled) ON public.dice_feature_access TO anon;",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO anon;",
])
def test_unreviewed_drift_prevents_reconciling_history(imported_database, drift, reconciliation_release):
    database = imported_database
    database.sql(drift)
    result = database.release(reconciliation_release, check=False)
    assert result.returncode != 0 and 'schema convergence mismatch' in result.stderr
    assert database.sql("SELECT count(*) FROM public.dice_schema_migrations WHERE version IN (20,25,35,84);").stdout.strip() == '0'
    assert database.sql("SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='dice_schema_migrations' AND column_name='reconciled_by';").stdout.strip() == '0'


def test_catalog_preserves_function_literals(migrated_database):
    database = migrated_database
    database.sql("CREATE FUNCTION public.catalog_literal_fixture() RETURNS text LANGUAGE sql AS $$SELECT 'two  spaces'::text$$;")
    before = database.catalog()
    database.sql("CREATE OR REPLACE FUNCTION public.catalog_literal_fixture() RETURNS text LANGUAGE sql AS $$SELECT 'two spaces'::text$$;")
    assert catalog_difference(before, database.catalog()) == [('function', 'public.catalog_literal_fixture()')]


def test_reconciliation_provenance_requires_a_source(migrated_database):
    database = migrated_database
    invalid = database.sql("UPDATE public.dice_schema_migrations SET recorded_via='reconciled',reconciliation_reason='fixture',reconciled_by=NULL WHERE version=20;", check=False)
    assert invalid.returncode != 0 and 'reconciliation_provenance' in invalid.stderr


def test_catalog_excludes_physical_runtime_state(migrated_database):
    database = migrated_database
    before = database.catalog()
    database.sql("SELECT setval('public.analytics_events_id_seq',9999);")
    assert catalog_difference(before, database.catalog()) == []


@pytest.mark.parametrize('version', [20, 25, 42])
def test_missing_early_receipt_blocks_every_release(migrated_database, version):
    database = migrated_database
    database.sql(f"DELETE FROM public.dice_schema_migrations WHERE version={version};")
    before = database.catalog()
    result = database.release(check=False)
    assert result.returncode != 0 and 'Migration history gap in dice' in result.stderr
    assert 'Applying ' not in result.stdout
    assert catalog_difference(before, database.catalog()) == []


def test_reconciled_checksum_is_verified(imported_database, reconciliation_release):
    database = imported_database
    database.release(reconciliation_release)
    database.sql("UPDATE public.dice_schema_migrations SET checksum=repeat('0',64) WHERE version=20;")
    result = database.release(check=False)
    assert result.returncode != 0 and 'Migration checksum changed in dice history' in result.stderr
    assert 'Applying ' not in result.stdout


def test_shared_mcp_installs_without_feature_tables_and_attests_grants(migration_database):
    from migration_runner import render

    database = migration_database
    database.sql(render(["cc_mcp"]))
    assert database.sql("SELECT to_regclass('public.floor_plan_documents') IS NULL, public.cc_mcp_release_readiness();").stdout.strip() == 't|t'
    for role in ('anon', 'authenticated'):
        denied = database.sql(f"SET ROLE {role}; SELECT * FROM public.cc_mcp_oauth_state;", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr
    for role in ('anon', 'authenticated'):
        denied = database.sql(f"SET ROLE {role}; SELECT * FROM public.cc_mcp_project_settings;", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr
    database.sql("REVOKE DELETE ON public.cc_mcp_project_settings FROM service_role;")
    failed = database.sql("SELECT public.cc_mcp_release_readiness();", check=False)
    assert failed.returncode != 0 and 'project settings service_role grants changed' in failed.stderr
    database.sql("GRANT DELETE ON public.cc_mcp_project_settings TO service_role;")
    database.sql("GRANT SELECT ON public.cc_mcp_project_settings TO authenticated;")
    failed = database.sql("SELECT public.cc_mcp_release_readiness();", check=False)
    assert failed.returncode != 0 and 'unsafe browser grants on project settings' in failed.stderr
    database.sql("REVOKE SELECT ON public.cc_mcp_project_settings FROM authenticated;")
    database.sql("REVOKE UPDATE ON public.cc_mcp_oauth_state FROM service_role;")
    failed = database.sql("SELECT public.cc_mcp_release_readiness();", check=False)
    assert failed.returncode != 0 and 'service_role grants changed' in failed.stderr


def test_cc_mcp_connection_index_keeps_approval_and_revocation(migration_database):
    from migration_runner import render

    database = migration_database
    database.sql(render(["cc_mcp"]))
    owner, other = "6f1d7a9e-0d3b-4c55-9a51-1b2c3d4e5f60", "6f1d7a9e-0d3b-4c55-9a51-1b2c3d4e5f61"
    database.sql(f"INSERT INTO auth.users(id) VALUES ('{owner}'), ('{other}');")

    def touch(user, name, approved, expires, used):
        def literal(value):
            return 'NULL' if value is None else f"'{value}'"
        database.sql(
            "SET ROLE service_role; SELECT public.cc_mcp_touch_connection("
            f"'family-1', '{user}', 'client-1', {literal(name)}, 'claude.ai', array['commons:read'], "
            f"{literal(approved)}, {literal(expires)}, {literal(used)});")

    def row():
        return database.sql(
            "SELECT user_id, client_name, approved_at, expires_at, last_used_at, revoked_at IS NOT NULL "
            "FROM public.cc_mcp_connections WHERE upstream_token_id = 'family-1';").stdout.strip()

    touch(owner, 'Claude', '2026-11-01 00:00+00', '2026-12-01 00:00+00', None)
    approved = row()
    assert approved.endswith('||f') and '|Claude|2026-11-01 00:00:00+00|2026-12-01 00:00:00+00|' in approved
    # Use and refresh move last_used_at forward and expires_at; nothing else changes.
    touch(owner, 'Renamed', '2026-11-02 00:00+00', None, '2026-11-03 10:00+00')
    touch(owner, 'Renamed', '2026-11-02 00:00+00', '2026-12-02 00:00+00', '2026-11-03 09:00+00')
    assert row() == f'{owner}|Claude|2026-11-01 00:00:00+00|2026-12-02 00:00:00+00|2026-11-03 10:00:00+00|f'
    database.sql("UPDATE public.cc_mcp_connections SET revoked_at = now() WHERE upstream_token_id = 'family-1';")
    touch(owner, 'Claude', '2026-11-01 00:00+00', '2026-12-03 00:00+00', '2026-11-04 00:00+00')
    assert row().endswith('|t')
    # Another user can never take over or touch an existing connection.
    touch(other, 'Claude', '2026-11-01 00:00+00', '2026-12-09 00:00+00', '2026-11-09 00:00+00')
    assert row().startswith(owner) and '2026-12-09' not in row()

    for role in ('anon', 'authenticated'):
        denied = database.sql(f"SET ROLE {role}; SELECT * FROM public.cc_mcp_connections;", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr
        denied = database.sql(
            f"SET ROLE {role}; SELECT public.cc_mcp_touch_connection('x', '{owner}', 'c', NULL, NULL, "
            "array[]::text[], now(), NULL, NULL);", check=False)
        assert denied.returncode != 0 and 'permission denied' in denied.stderr
    signature = "public.cc_mcp_touch_connection(text, uuid, text, text, text, text[], timestamptz, timestamptz, timestamptz)"
    database.sql(f"GRANT EXECUTE ON FUNCTION {signature} TO authenticated;")
    failed = database.sql("SELECT public.cc_mcp_release_readiness();", check=False)
    assert failed.returncode != 0 and 'unsafe browser grants on connections' in failed.stderr
    database.sql(f"REVOKE EXECUTE ON FUNCTION {signature} FROM authenticated;")
    database.sql("REVOKE UPDATE ON public.cc_mcp_connections FROM service_role;")
    failed = database.sql("SELECT public.cc_mcp_release_readiness();", check=False)
    assert failed.returncode != 0 and 'connections service_role grants changed' in failed.stderr
    database.sql("GRANT UPDATE ON public.cc_mcp_connections TO service_role;")
    assert database.sql("SELECT public.cc_mcp_release_readiness();").stdout.strip() == 't'
    database.sql(f"DELETE FROM auth.users WHERE id = '{owner}';")
    assert row() == ''


def test_factory_admin_claim_is_single_use_and_requires_live_connection(migration_database):
    from migration_runner import render

    db = migration_database
    db.sql(render(['cc_mcp']))
    owner = '11111111-1111-1111-1111-111111111111'
    connection = '22222222-2222-2222-2222-222222222222'
    grant = '33333333-3333-3333-3333-333333333333'
    receipt = '44444444-4444-4444-4444-444444444444'
    expired = '55555555-5555-5555-5555-555555555555'
    pending = '66666666-6666-6666-6666-666666666666'
    db.sql(f"""
        INSERT INTO auth.users(id) VALUES ('{owner}');
        SET ROLE service_role;
        INSERT INTO public.cc_mcp_connections (id, upstream_token_id, user_id, client_id, scopes, approved_at)
        VALUES ('{connection}', 'family-test', '{owner}', 'client', ARRAY['commons:read'], now());
        INSERT INTO public.cc_mcp_factory_admin_grants(id, connection_id, granted_by)
        VALUES ('{grant}', '{connection}', '{owner}');
        INSERT INTO public.cc_mcp_factory_admin_requests(id, grant_id, operation, arguments, requested_by, expires_at)
        VALUES ('{receipt}', '{grant}', 'project_remove_member', '{{}}', '{owner}', now() + interval '5 minutes'),
               ('{pending}', '{grant}', 'project_remove_member', '{{}}', '{owner}', now() + interval '5 minutes'),
               ('{expired}', '{grant}', 'project_remove_member', '{{}}', '{owner}', now() - interval '1 second');
    """)

    def claim(request, grant_id=grant, role='service_role', **kwargs):
        return db.sql(f"SET ROLE {role}; SELECT approved_by FROM "
                      f"public.cc_mcp_factory_admin_claim('{request}', '{grant_id}', '{owner}');", **kwargs)

    assert claim(receipt).stdout == ''
    db.sql("INSERT INTO public.cc_mcp_oauth_state(collection, key, value) VALUES ('mcp-upstream-tokens', 'family-test', '{}');")
    assert claim(receipt, connection).stdout == ''
    assert claim(expired).stdout == ''
    assert claim(receipt, role='authenticated', check=False).returncode != 0
    assert claim(receipt).stdout.strip() == owner
    assert claim(receipt).stdout == ''
    changed = db.sql("SET ROLE service_role; UPDATE public.cc_mcp_factory_admin_requests SET arguments='{}';", check=False)
    assert changed.returncode != 0 and 'permission denied' in changed.stderr
    db.sql(f"SET ROLE service_role; UPDATE public.cc_mcp_factory_admin_grants SET revoked_at=now(), revoked_by='{owner}';")
    assert claim(pending).stdout == ''
    db.sql("REVOKE UPDATE (result_enc) ON public.cc_mcp_factory_admin_requests FROM service_role;")
    failed = db.sql("SELECT public.cc_mcp_release_readiness();", check=False)
    assert failed.returncode != 0 and 'factory admin service_role column grants changed' in failed.stderr
