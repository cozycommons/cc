"""One arcade name per player: the 0116 upgrade and the database rules behind the name setting."""
import json

from tests.migration_harness import checkout_release, migration_database  # noqa: F401

BEFORE_NAMES = "5fbc9a67a54c16ccf3e8ca7df1e22b0ea8bea72c"  # main at Dice 0115


def user(number):
    return f"00000000-0000-4000-8000-{number:012d}"


def test_upgrade_makes_names_unique_and_remembers_who_launched_as_what(migration_database, tmp_path):
    database = migration_database
    database.release(checkout_release(BEFORE_NAMES, tmp_path / "before"))
    # (nickname, email), oldest account first
    people = [("Matt", "a@example.test"), (" matt ", "b@example.test"), ("M.A.T.T", "c@example.test"),
              ("", "chef@example.test"), (None, "chef@other.test"), ("Sixteen Letters!", "d@example.test"),
              ("sixteen letters", "e@example.test"), ("!!!", "f@example.test"), (None, None), ("Solo", "g@example.test")]
    for number, (nickname, email) in enumerate(people):
        settings = json.dumps({"das_ms": 133, **({} if nickname is None else {"nickname": nickname})})
        address = f"'{email}'" if email else "NULL"
        database.sql(f"""INSERT INTO auth.users(id, email, created_at)
            VALUES ('{user(number)}', {address}, '2026-01-01'::timestamptz + interval '{number} days');
            INSERT INTO public.arcade_profiles(user_id, settings) VALUES ('{user(number)}', '{settings}');""")
    database.release()
    rows = database.sql("SELECT coalesce(nickname,'-') || '|' || coalesce(legacy_launch_name,'-') FROM public.arcade_profiles ORDER BY user_id;")
    assert rows.stdout.splitlines() == [
        "Matt|-", "matt 2|-", "M.A.T.T 3|M.A.T.T",
        "-|-", "-|-", "Sixteen Letters!|-", "sixteen letter 2|-", "-|!!!", f"-|cozy_{user(8)[:8]}", "Solo|Solo"]
    assert database.sql("SELECT count(*) FROM public.arcade_profiles WHERE settings->>'das_ms' = '133';").stdout.strip() == str(len(people))
    assert database.sql("SELECT public.dice_release_readiness();").stdout.strip() == "t"
    assert "Applying " not in database.release().stdout
