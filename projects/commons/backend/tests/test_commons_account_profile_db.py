"""Real PostgreSQL checks for the Commons profile table, backfill and Dice mirror (0087) and its catch-up (0088).

Synthetic users in disposable databases on the allowlisted test server.
Locally: DICE_TEST_DATABASE=1 DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/dummi_regression_<n>_<n>.
"""
import json
from types import SimpleNamespace
from uuid import uuid4

import pytest

import migration_runner
from commons_account.profile import default_profile
from tests.migration_harness import REPO, checkout_release, disposable_migration_database, migration_database  # noqa: F401

PRE_PROFILE_RELEASE = "97a87f08eb018c54a83ea3d3a4e962ede869faaa"  # main at Dice 0086
PROFILE_RELEASE = "9be51e076ade2c8c75d921a536536df567aaa82f"  # main at Dice 0087 (M4 PR 1)
CONTRACT = (REPO / "projects/commons/backend/migrations/dice_schema_contract.sql").read_text()
LATEST_DICE_VERSION = str(migration_runner.latest_version("dice"))
COLUMNS = "display_name,avatar_url,venmo_username,venmo_owner_confirmed,venmo_confirmed_name"
LONG_AVATAR = "https://example.test/" + "a" * 3000

# (key, email, user metadata, Dice row or None, expected profile)
USERS = [
    ("dice_wins", "dice@example.test",
     {"full_name": "Google Name", "avatar_url": "https://google.example/g.png"},
     {"display_name": "Dice Name", "avatar_url": "https://dice.example/d.png"},
     ("Dice Name", "https://dice.example/d.png", None, False, None)),
    ("blank_dice_name", None, {"full_name": "Fallback Name"}, {"display_name": "   ", "avatar_url": None},
     ("Fallback Name", None, None, False, None)),
    ("long_dice_values", None, {"avatar_url": "https://google.example/l.png"},
     {"display_name": "  " + "x" * 100, "avatar_url": LONG_AVATAR},
     ("x" * 80, "https://google.example/l.png", None, False, None)),
    ("metadata_full_name", "full@example.test",
     {"full_name": "  Google Full  ", "name": "Short", "avatar_url": "https://google.example/f.png"}, None,
     ("Google Full", "https://google.example/f.png", None, False, None)),
    ("metadata_name", "name@example.test", {"name": "Only Name"}, None, ("Only Name", None, None, False, None)),
    ("email_only", "casey.example@example.test", {}, None, ("casey.example", None, None, False, None)),
    ("nothing", None, {}, None, ("Friend", None, None, False, None)),
    ("venmo_confirmed", None,
     {"full_name": "Alex", "venmo_username": "Alex-Smith",
      "venmo_username_provenance": {"owner_confirmed": True, "handle": "alex-smith", "display_name": "Alex Smith"}},
     None, ("Alex", None, "alex-smith", True, "Alex Smith")),
    ("venmo_rewritten_in_browser", None,
     {"full_name": "Blair", "venmo_username": "New-Handle",
      "venmo_username_provenance": {"owner_confirmed": True, "handle": "old-handle", "display_name": "Old Name"}},
     None, ("Blair", None, "new-handle", False, "Old Name")),
    ("venmo_not_confirmed", None,
     {"full_name": "Cam", "venmo_username": "cam_pays", "venmo_username_provenance": {"owner_confirmed": False}},
     None, ("Cam", None, "cam_pays", False, None)),
    ("venmo_confirmed_without_handle", None,
     {"full_name": "Dee", "venmo_username": "dee-venmo", "venmo_username_provenance": {"owner_confirmed": True}},
     None, ("Dee", None, "dee-venmo", True, None)),
    ("venmo_string_true", None,
     {"full_name": "Eli", "venmo_username": "eli-venmo",
      "venmo_username_provenance": {"owner_confirmed": "true", "handle": "eli-venmo"}},
     None, ("Eli", None, "eli-venmo", False, None)),
    ("venmo_url", None, {"full_name": "Fay", "venmo_username": " https://venmo.com/u/@Url_User?txn=1 "}, None,
     ("Fay", None, "url_user", False, None)),
    ("venmo_invalid", None,
     {"full_name": "Gus", "venmo_username": "ab", "venmo_username_provenance": {"owner_confirmed": True}},
     None, ("Gus", None, None, False, None)),
]


def literal(value):
    return "NULL" if value is None else "'" + str(value).replace("'", "''") + "'"


def seed_users(database, *, with_dice):
    ids = {}
    for key, email, metadata, dice, _ in USERS:
        if dice and not with_dice:
            continue
        ids[key] = str(uuid4())
        database.sql(f"""INSERT INTO auth.users(id,email,raw_user_meta_data)
            VALUES ('{ids[key]}',{literal(email)},{literal(json.dumps(metadata))}::jsonb);""")
        if dice:
            database.sql(f"""INSERT INTO public.dice_profiles(user_id,display_name,avatar_url)
                VALUES ('{ids[key]}',{literal(dice['display_name'])},{literal(dice['avatar_url'])});""")
    ids["anonymous"] = str(uuid4())
    database.sql(f"""INSERT INTO auth.users(id,is_anonymous,raw_user_meta_data)
        VALUES ('{ids['anonymous']}',true,'{{"full_name":"Guest"}}');""")
    return ids


def profile(database, user_id):
    row = database.sql(f"SELECT {COLUMNS} FROM public.commons_profiles WHERE user_id='{user_id}';").stdout.strip()
    if not row:
        return None
    name, avatar, venmo, confirmed, confirmed_name = row.split("|")
    return (name, avatar or None, venmo or None, confirmed == "t", confirmed_name or None)


def assert_backfill(database, ids):
    for key, email, metadata, dice, expected in USERS:
        if key not in ids:
            continue
        assert profile(database, ids[key]) == expected, key
        # own_profile creates rows with the same precedence as the backfill.
        user = SimpleNamespace(id=ids[key], email=email, user_metadata=metadata)
        python = default_profile(user, dice)
        assert tuple(python[name] for name in COLUMNS.split(",")) == expected, key
    assert profile(database, ids["anonymous"]) is None


@pytest.fixture(scope="module")
def fresh_database():
    with disposable_migration_database() as database:
        ids = seed_users(database, with_dice=False)
        database.release()
        yield database, ids


@pytest.fixture(scope="module")
def pre_profile_template(tmp_path_factory):
    with disposable_migration_database() as database:
        database.release(checkout_release(PRE_PROFILE_RELEASE, tmp_path_factory.mktemp("pre-profile") / "release"))
        yield database


@pytest.fixture
def pre_profile_database(pre_profile_template):
    with disposable_migration_database(template=pre_profile_template) as database:
        yield database


def service(database, statement, *, check=True):
    return database.sql("SET ROLE service_role; " + statement, check=check)


def test_fresh_install_backfills_from_account_metadata(fresh_database):
    database, ids = fresh_database
    assert database.sql("SELECT max(version) FROM public.dice_schema_migrations;").stdout.strip() == LATEST_DICE_VERSION
    assert_backfill(database, ids)
    assert service(database, "SELECT public.dice_release_readiness();").stdout.strip().endswith("t")
    assert "Applying " not in database.release().stdout
    database.sql(CONTRACT)


def test_upgrade_from_86_backfills_and_leaves_sources_untouched(pre_profile_database):
    database = pre_profile_database
    assert database.sql("SELECT max(version) FROM public.dice_schema_migrations;").stdout.strip() == "86"
    ids = seed_users(database, with_dice=True)
    sources = ("SELECT id,email,raw_user_meta_data::text,raw_app_meta_data::text FROM auth.users ORDER BY id;"
               "SELECT to_jsonb(d)::text FROM public.dice_profiles d ORDER BY user_id;")
    before = database.sql(sources).stdout
    result = database.release()
    assert "Applying 0087_dice_commons_profiles.sql" in result.stdout
    assert database.sql(sources).stdout == before
    assert_backfill(database, ids)
    assert service(database, "SELECT public.dice_release_readiness();").stdout.strip().endswith("t")


def test_upgrade_from_87_keeps_edits_the_old_writers_made(pre_profile_database, tmp_path):
    """0087 shipped before the API wrote commons_profiles: Dice names and Venmo kept going to the old stores."""
    database = pre_profile_database
    player = str(uuid4())
    database.sql(f"""INSERT INTO auth.users(id,raw_user_meta_data) VALUES ('{player}','{{"full_name":"Google Pat"}}');
        INSERT INTO public.dice_profiles(user_id,display_name,avatar_url) VALUES ('{player}','Dice Pat',NULL);""")
    database.release(checkout_release(PROFILE_RELEASE, tmp_path / "profile"))
    assert profile(database, player) == ("Dice Pat", None, None, False, None)
    ids = seed_users(database, with_dice=False)  # Accounts made after the 0087 backfill: no rows yet.
    assert all(profile(database, user_id) is None for user_id in ids.values())
    # Since then the 0087-era code renamed Pat in Dice and saved a Venmo handle in Auth metadata.
    database.sql(f"""UPDATE public.dice_profiles SET display_name='Pat Renamed In Dice' WHERE user_id='{player}';
        UPDATE auth.users SET raw_user_meta_data = raw_user_meta_data || '{{"venmo_username":"Pat-Pays",
         "venmo_username_provenance":{{"owner_confirmed":true,"handle":"pat-pays"}}}}' WHERE id='{player}';""")
    sources = ("SELECT id,email,raw_user_meta_data::text,raw_app_meta_data::text FROM auth.users ORDER BY id;"
               "SELECT to_jsonb(d)::text FROM public.dice_profiles d ORDER BY user_id;")
    before = database.sql(sources).stdout
    result = database.release()
    assert "Applying 0088_dice_commons_profiles_catch_up.sql" in result.stdout
    assert database.sql(sources).stdout == before  # The mirror stayed paused: Dice rows are untouched.
    assert profile(database, player) == ("Pat Renamed In Dice", None, "pat-pays", True, None)
    assert_backfill(database, ids)
    assert service(database, "SELECT public.dice_release_readiness();").stdout.strip().endswith("t")
    # Re-running is a no-op and the mirror is live again for API writes.
    assert "Applying " not in database.release().stdout
    # Old workers keep serving until the new API starts; their edits still reach Commons.
    service(database, f"UPDATE public.dice_profiles SET display_name='Pat After 0088' WHERE user_id='{player}';")
    assert profile(database, player)[0] == "Pat After 0088"
    service(database, f"UPDATE public.commons_profiles SET display_name='Pat Via API' WHERE user_id='{player}';")
    assert dice_profile(database, player).startswith("Pat Via API|")


def dice_profile(database, user_id):
    return database.sql(f"""SELECT display_name,coalesce(avatar_url,''),updated_at
        FROM public.dice_profiles WHERE user_id='{user_id}';""").stdout.strip()


def test_mirror_copies_only_changed_name_or_avatar_into_dice(fresh_database):
    database, _ = fresh_database
    player = str(uuid4())
    database.sql(f"""INSERT INTO auth.users(id) VALUES ('{player}');
        INSERT INTO public.dice_profiles(user_id,display_name,avatar_url,updated_at)
        VALUES ('{player}','Old Dice','https://dice.example/old.png','2026-01-01Z');""")
    service(database, f"""INSERT INTO public.commons_profiles(user_id,display_name,avatar_url)
        VALUES ('{player}','Old Dice','https://commons.example/differs.png');""")
    service(database, f"UPDATE public.commons_profiles SET venmo_username='new-venmo' WHERE user_id='{player}';")
    assert dice_profile(database, player).startswith("Old Dice|https://dice.example/old.png|2026-01-01")
    # Runs as service_role, which cannot execute the trigger function directly.
    service(database, f"UPDATE public.commons_profiles SET display_name='New Name' WHERE user_id='{player}';")
    name, avatar, updated = dice_profile(database, player).split("|")
    assert (name, avatar) == ("New Name", "https://dice.example/old.png") and not updated.startswith("2026-01-01")
    service(database, f"UPDATE public.commons_profiles SET avatar_url=NULL WHERE user_id='{player}';")
    assert dice_profile(database, player).startswith("New Name||")


def test_mirror_is_a_no_op_without_a_dice_row(fresh_database):
    database, ids = fresh_database
    user = ids["metadata_name"]
    service(database, f"UPDATE public.commons_profiles SET display_name='Trips Only' WHERE user_id='{user}';")
    assert profile(database, user)[0] == "Trips Only"
    assert database.sql(f"SELECT count(*) FROM public.dice_profiles WHERE user_id='{user}';").stdout.strip() == "0"


def commons_updated_at(database, user_id):
    return database.sql(f"SELECT updated_at FROM public.commons_profiles WHERE user_id='{user_id}';").stdout.strip()


def test_old_store_edits_after_the_catch_up_reach_commons(fresh_database):
    """The deploy window: 0088 has run but old workers still write dice_profiles and Auth metadata."""
    database, _ = fresh_database
    player = str(uuid4())
    database.sql(f"""INSERT INTO auth.users(id,raw_user_meta_data) VALUES ('{player}','{{"full_name":"Pat"}}');
        INSERT INTO public.dice_profiles(user_id,display_name,avatar_url,updated_at)
        VALUES ('{player}','Pat',NULL,'2026-01-01Z');""")
    service(database, f"""INSERT INTO public.commons_profiles(user_id,display_name,updated_at)
        VALUES ('{player}','Pat','2026-01-01Z');""")
    # 0087-era PUT /dice/me, as service_role.
    service(database, f"""UPDATE public.dice_profiles SET display_name='  Pat In Dice ',
        avatar_url='https://dice.example/pat.png' WHERE user_id='{player}';""")
    assert profile(database, player) == ("Pat In Dice", "https://dice.example/pat.png", None, False, None)
    # No echo: the mirror saw the guard and left the Dice row alone.
    assert dice_profile(database, player).startswith("Pat In Dice |https://dice.example/pat.png|2026-01-01")
    # 0087-era PUT /trips/me goes through the Auth admin API, whose role has no Commons grants.
    database.sql(f"""BEGIN; GRANT SELECT, UPDATE ON auth.users TO authenticated; SET LOCAL ROLE authenticated;
        UPDATE auth.users SET raw_user_meta_data = raw_user_meta_data || '{{"venmo_username":"@Pat-Pays",
         "venmo_username_provenance":{{"owner_confirmed":true,"handle":"pat-pays","display_name":"Pat P"}}}}'
        WHERE id='{player}'; RESET ROLE; REVOKE SELECT, UPDATE ON auth.users FROM authenticated; COMMIT;""")
    assert profile(database, player) == ("Pat In Dice", "https://dice.example/pat.png", "pat-pays", True, "Pat P")
    # Values the Commons checks reject are skipped without failing the old worker's write.
    service(database, f"UPDATE public.dice_profiles SET display_name='   ', avatar_url={literal(LONG_AVATAR)} "
                      f"WHERE user_id='{player}';")
    assert profile(database, player)[:2] == ("Pat In Dice", "https://dice.example/pat.png")
    # A sign-in rewrites metadata without touching Venmo: no sync.
    database.sql(f"UPDATE public.commons_profiles SET updated_at='2026-01-01Z' WHERE user_id='{player}';")
    database.sql(f"""UPDATE auth.users SET raw_user_meta_data = raw_user_meta_data || '{{"full_name":"Pat Google"}}'
        WHERE id='{player}';""")
    assert commons_updated_at(database, player).startswith("2026-01-01")


def test_api_writes_do_not_loop_through_the_reverse_sync(fresh_database):
    database, _ = fresh_database
    player = str(uuid4())
    database.sql(f"""INSERT INTO auth.users(id) VALUES ('{player}');
        INSERT INTO public.dice_profiles(user_id,display_name) VALUES ('{player}','Lee');""")
    service(database, f"""INSERT INTO public.commons_profiles(user_id,display_name,updated_at)
        VALUES ('{player}','Lee','2026-01-01Z');""")
    service(database, f"UPDATE public.commons_profiles SET display_name='Lee Via API' WHERE user_id='{player}';")
    assert dice_profile(database, player).startswith("Lee Via API|")
    # The reverse sync saw the guard: it would have set updated_at on the Commons row.
    assert commons_updated_at(database, player).startswith("2026-01-01")
    # The guard is cleared after each write, so a later old-store edit in the same transaction still syncs.
    service(database, f"""BEGIN; UPDATE public.commons_profiles SET display_name='Lee Again' WHERE user_id='{player}';
        UPDATE public.dice_profiles SET avatar_url='https://dice.example/lee.png' WHERE user_id='{player}'; COMMIT;""")
    assert profile(database, player)[:2] == ("Lee Again", "https://dice.example/lee.png")


def test_account_deletion_removes_the_profile(fresh_database):
    database, _ = fresh_database
    user = str(uuid4())
    database.sql(f"INSERT INTO auth.users(id) VALUES ('{user}');")
    service(database, f"INSERT INTO public.commons_profiles(user_id,display_name) VALUES ('{user}','Gone');")
    database.sql(f"DELETE FROM auth.users WHERE id='{user}';")
    assert profile(database, user) is None


@pytest.mark.parametrize("value", ["'Has-Caps'", "'abc'", "'@handle'"])
def test_venmo_column_holds_only_canonical_handles(fresh_database, value):
    database, ids = fresh_database
    rejected = service(database, f"UPDATE public.commons_profiles SET venmo_username={value} "
                                 f"WHERE user_id='{ids['nothing']}';", check=False)
    assert rejected.returncode != 0 and "check constraint" in rejected.stderr


@pytest.mark.parametrize("name", ["''", "'   '", "repeat('x', 81)"])
def test_display_name_must_be_present_and_short(fresh_database, name):
    database, ids = fresh_database
    rejected = service(database, f"UPDATE public.commons_profiles SET display_name={name} "
                                 f"WHERE user_id='{ids['nothing']}';", check=False)
    assert rejected.returncode != 0 and "check constraint" in rejected.stderr


@pytest.mark.parametrize("role", ["anon", "authenticated"])
@pytest.mark.parametrize("statement", [
    "SELECT display_name FROM public.commons_profiles",
    "INSERT INTO public.commons_profiles(user_id,display_name) VALUES (gen_random_uuid(),'x')",
    "UPDATE public.commons_profiles SET display_name='x'",
    "DELETE FROM public.commons_profiles",
    "SELECT public.commons_profiles_readiness()",
    "SELECT public.dice_release_readiness()",
    "SELECT public.commons_profiles_auth_venmo('{}')",
])
def test_browser_roles_are_denied(fresh_database, role, statement):
    database, ids = fresh_database
    # Even a signed-in user asking for their own row.
    denied = database.sql(f"SET ROLE {role}; SELECT set_config('request.jwt.claim.sub','{ids['email_only']}',false); "
                          f"{statement};", check=False)
    assert denied.returncode != 0 and "permission denied" in denied.stderr


@pytest.mark.parametrize("tamper", [
    "GRANT SELECT ON public.commons_profiles TO authenticated;",
    "GRANT SELECT (display_name) ON public.commons_profiles TO anon;",
    "GRANT UPDATE (venmo_username) ON public.commons_profiles TO authenticated;",
    "ALTER TABLE public.commons_profiles DISABLE ROW LEVEL SECURITY;",
    "REVOKE UPDATE ON public.commons_profiles FROM service_role;",
    "ALTER TABLE public.commons_profiles DISABLE TRIGGER commons_profiles_mirror_dice;",
    "DROP TRIGGER commons_profiles_mirror_dice ON public.commons_profiles;",
    "GRANT EXECUTE ON FUNCTION public.commons_profiles_mirror_dice() TO PUBLIC;",
    "DELETE FROM public.dice_schema_migrations WHERE version=87;",
    "DELETE FROM public.dice_schema_migrations WHERE version=88;",
    "ALTER TABLE public.dice_profiles DISABLE TRIGGER commons_profiles_sync_from_dice;",
    "DROP TRIGGER commons_profiles_sync_from_auth ON auth.users;",
    "GRANT EXECUTE ON FUNCTION public.commons_profiles_sync_from_auth() TO service_role;",
    "CREATE OR REPLACE FUNCTION public.commons_profiles_sync_from_dice() RETURNS trigger "
    "LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;",
])
def test_readiness_and_contract_reject_tampering(fresh_database, tamper):
    database, _ = fresh_database
    readiness = database.sql("BEGIN; " + tamper + " SET LOCAL ROLE service_role; SELECT public.dice_release_readiness();",
                             check=False)
    assert readiness.returncode != 0 and "Commons profiles:" in readiness.stderr
    contract = database.sql("BEGIN; " + tamper + "\n" + CONTRACT, check=False)
    assert contract.returncode != 0 and "Commons profiles:" in contract.stderr
    database.sql(CONTRACT)  # The failed sessions rolled the tampering back.
