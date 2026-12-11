"""The migration runner picks up the Spotify tracker tables in the
app ("beli") family, and the schema contract attests them."""

import migration_runner


def test_spotify_migration_renders_in_beli_family():
    script = migration_runner.render(["beli"])
    assert "Applying 0100_beli_spotify_tracker.sql" in script
    assert "spotify_accounts" in script
    assert "spotify_plays" in script
    assert "spotify_top_snapshots" in script


def test_spotify_migration_schema_privileges_and_contract():
    directory = migration_runner.ROOT / "migrations"
    migration = (directory / "0100_beli_spotify_tracker.sql").read_text()
    for definition in (
        "create table if not exists public.spotify_accounts",
        "refresh_token_enc text not null",
        "token_hash text not null unique",
        "create table if not exists public.spotify_plays",
        "user_id uuid not null references public.spotify_accounts(id) on delete cascade",
        "unique (user_id, played_at, item_id)",
        "create table if not exists public.spotify_top_snapshots",
        "unique (user_id, kind, time_range, captured_on)",
        "alter table public.spotify_accounts enable row level security",
        "alter table public.spotify_plays enable row level security",
        "alter table public.spotify_top_snapshots enable row level security",
        "revoke all on public.spotify_accounts from public, anon, authenticated",
        "revoke all on public.spotify_plays from public, anon, authenticated",
        "revoke all on public.spotify_top_snapshots from public, anon, authenticated",
        "grant select, insert, update, delete on public.spotify_accounts to service_role",
        "grant select, insert, update, delete on public.spotify_plays to service_role",
        "grant select, insert, update, delete on public.spotify_top_snapshots to service_role",
    ):
        assert definition in migration
    assert int((directory / "BELI_SCHEMA_CONTRACT_VERSION").read_text().strip()) >= 105
    contract = (directory / "beli_schema_contract.sql").read_text()
    for table in ("spotify_accounts", "spotify_plays", "spotify_top_snapshots"):
        assert f"'{table}'" in contract
    for column in (
        "id", "label", "spotify_user_id", "refresh_token_enc", "access_token_enc",
        "access_expires_at", "scopes", "token_hash", "token_prefix",
        "owner_user_id", "last_polled_at", "created_at",
    ):
        assert f"spotify_accounts.{column}" in contract
    for column in (
        "id", "user_id", "played_at", "item_type", "item_id", "item_name",
        "duration_ms", "artist_id", "artist_name", "album_id", "album_name",
        "show_id", "show_name", "context_uri", "received_at",
    ):
        assert f"spotify_plays.{column}" in contract
    for column in ("id", "user_id", "kind", "time_range", "captured_on", "items", "created_at"):
        assert f"spotify_top_snapshots.{column}" in contract


def test_spotify_owner_is_unique():
    directory = migration_runner.ROOT / "migrations"
    migration = (directory / "0105_beli_spotify_account_owner.sql").read_text()
    assert "create unique index if not exists spotify_accounts_owner_user_id_key" in migration
    assert "where owner_user_id is not null" in migration
    assert "Applying 0105_beli_spotify_account_owner.sql" in migration_runner.render(["beli"])
    contract = (directory / "beli_schema_contract.sql").read_text()
    assert "missing unique owner index on spotify_accounts" in contract
