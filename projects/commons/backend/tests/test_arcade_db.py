"""Arcade state through real PostgREST, with migration-created tables and functions."""
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from supabase import create_client

from arcade.store import NameTaken, Store
from tests.dice_test_database import is_isolated_dice_test_database

pytestmark = pytest.mark.skipif(
    not is_isolated_dice_test_database(os.environ) or not os.getenv("DICE_TEST_REST_URL"),
    reason="isolated database and PostgREST required",
)


@pytest.fixture
def players():
    # Same isolated stack and service-role JWT as the repository's API integration tests.
    client = create_client(os.environ["DICE_TEST_REST_URL"], os.environ["SECRET_KEY"])
    users = [str(uuid4()), str(uuid4())]
    sql = "INSERT INTO auth.users(id) VALUES " + ",".join(f"('{user}')" for user in users) + ";"
    def execute(statement):
        return subprocess.run(["psql", os.environ["DB_URL"], "-X", "-v", "ON_ERROR_STOP=1", "-Atq"],
                              input=statement, text=True, capture_output=True, check=True, timeout=30).stdout.strip()
    execute(sql)
    try:
        yield client, users, execute
    finally:
        execute("DELETE FROM auth.users WHERE id IN (" + ",".join(f"'{user}'" for user in users) + ");")


def test_profiles_persist_without_local_paths_and_remain_private(players, monkeypatch):
    client, (alice, bob), sql = players
    monkeypatch.delenv("ARCADE_STATE_PATH", raising=False)
    state = Store(client)
    settings = state.profile(alice)["settings"]
    assert settings["frame_rate"] == 60
    settings["das_ms"] = 150
    state.save_profile(alice, settings)
    assert Store(client).profile(alice)["settings"]["das_ms"] == 150
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from arcade.routes import router, current_user
    app = FastAPI()
    app.state.mcp_supabase = client
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=alice)
    response = TestClient(app).get("/arcade/profile")
    assert response.status_code == 200
    assert response.json()["das_ms"] == 150
    assert state.profile(bob)["settings"]["das_ms"] == 200
    # Unknown older fields get defaults without discarding saved handling.
    client.table("arcade_profiles").update({"settings":{"das_ms":133}}).eq("user_id",alice).execute()
    assert state.profile(alice)["settings"]["frame_rate"] == 60
    assert state.profile(alice)["settings"]["das_ms"] == 133
    assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"


def test_login_identity_comes_from_the_commons_profile_and_a_stored_tile(players):
    client, (alice, bob), sql = players
    state = Store(client)
    assert state.profile(alice)["avatar"] is None
    assert state.display_name(alice) is None
    sql(f"INSERT INTO public.commons_profiles(user_id, display_name) VALUES ('{alice}', 'Soggy Noodle');")
    assert state.display_name(alice) == "Soggy Noodle"
    client.table("arcade_profiles").update({"avatar": "42.gif"}).eq("user_id", alice).execute()
    assert state.profile(alice)["avatar"] == "42.gif"
    # The guest tile and anything that is not a tile file name are refused.
    for bad in ("0.gif", "../1.gif", "1.png"):
        with pytest.raises(Exception, match="arcade_profiles_avatar_tile"):
            client.table("arcade_profiles").update({"avatar": bad}).eq("user_id", alice).execute()
    assert state.profile(bob)["avatar"] is None
    for role in ("anon", "authenticated"):
        assert sql(f"SELECT has_table_privilege('{role}','public.arcade_profiles','SELECT');") == "f"
        assert sql(f"SELECT has_function_privilege('{role}','public.arcade_start_run(uuid,uuid)','EXECUTE');") == "f"


def test_tabs_and_owners_keep_independent_runs(players):
    client, (alice,bob), sql = players
    state = Store(client)
    tabs = [state.session(state.launch(owner)["token"]) for owner in (alice,alice,bob)]
    ids = [state.start_run(session) for session in tabs]
    for session, score in zip(tabs,(5,9,13)):
        state.save_run(session,{"score":score}, "<record/>")
    assert {row["id"]:row["metrics"]["score"] for row in state.runs(alice)} == {ids[0]:5,ids[1]:9}
    assert {row["id"]:row["metrics"]["score"] for row in state.runs(bob)} == {ids[2]:13}
    assert all(row["complete"] for row in state.runs(alice))
    assert all("record" not in row for row in state.runs(alice))
    with pytest.raises(ValueError):
        state.save_run({**tabs[0],"user_id":bob},{"score":999})
    assert state.runs(alice)[0]["metrics"]["score"] in (5,9)


def test_overlapping_callbacks_merge_metrics_and_expired_sessions_cannot_write(players):
    client, (alice,_), sql = players
    state = Store(client)
    issued = state.launch(alice)
    session = state.session(issued["token"])
    state.start_run(session)
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda values: state.save_run(session,values), [{"lines":4},{"score":100}]))
    assert state.runs(alice)[0]["metrics"] == {"lines":4,"score":100}
    client.table("arcade_sessions").update({"expires_at":0}).eq("id",session["id"]).execute()
    assert state.session(issued["token"]) is None
    with pytest.raises(ValueError):
        state.start_run(session)
    with pytest.raises(ValueError):
        state.save_run(session,{"score":999})

def test_managed_package_uses_existing_storage_and_survives_fresh_cache(players):
    from types import SimpleNamespace
    from arcade.package_store import PackageStore, BUCKET
    from tests.test_arcade_package import package_bytes
    client, (alice,_), sql = players
    objects = {}
    class Bucket:
        def upload(self, key, content, file_options):
            objects[key] = content
        def download(self, key):
            return objects[key]
    class Storage:
        def from_(self, name):
            assert name == BUCKET
            return Bucket()
    class WithStorage:
        storage = Storage()
        def table(self, name):
            return client.table(name)
    repository = PackageStore(WithStorage())
    content = package_bytes()
    import hashlib
    digest = hashlib.sha256(content).hexdigest()
    try:
        repository.publish(content, alice)
        assert repository.installed()
        fresh = PackageStore(WithStorage())
        assert fresh.current().file("main/movie.swf")[0].read_bytes() == b"game"
        assert sql("SELECT public.arcade_readiness();") == "t"
        assert sql("SELECT public FROM storage.buckets WHERE id='arcade-packages';") == "f"
        assert sql("SELECT has_table_privilege('authenticated','public.arcade_package','SELECT');") == "f"
    finally:
        sql("DELETE FROM public.arcade_package WHERE digest='" + digest + "';")
        sql("DELETE FROM public.arcade_package_versions WHERE digest='" + digest + "';")


def test_package_import_requires_commons_admin_before_reading_body(players):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from arcade.routes import router, current_user_live
    from arcade.package_store import PackageStore
    client, (alice,_), sql = players
    app = FastAPI()
    app.state.mcp_supabase = client
    app.state.analytics_supabase = SimpleNamespace(
        auth=SimpleNamespace(get_user=lambda token: SimpleNamespace(
            user=SimpleNamespace(id=alice,email_confirmed_at="2026-01-01",is_anonymous=False))))
    app.state.arcade_packages = PackageStore(client)
    app.include_router(router,prefix="/arcade")
    browser = TestClient(app)
    assert browser.post("/arcade/package",content=b"not a package").status_code == 401
    app.dependency_overrides[current_user_live] = lambda: SimpleNamespace(id=alice,email_confirmed_at="2026-01-01")
    assert browser.post("/arcade/package",content=b"not a package",
                        headers={"Authorization":"Bearer ordinary-user"}).status_code == 403


def test_publishing_is_idempotent_failure_safe_and_versions_stay_playable(players):
    import hashlib
    from arcade.package_store import PackageStore, BUCKET
    from tests.test_arcade_package import package_bytes
    client, (alice, _), sql = players
    objects = {}
    class Bucket:
        def upload(self, key, content, file_options):
            objects[key] = content
        def download(self, key):
            return objects[key]
    class WithStorage:
        storage = type("Storage", (), {"from_": lambda self, name: Bucket()})()
        def table(self, name):
            return client.table(name)
    a = package_bytes(movie=b"version a", games=["sprint", "marathon", "battle"])
    b = package_bytes(movie=b"version b", games=["sprint", "marathon"])
    digests = [hashlib.sha256(content).hexdigest() for content in (a, b)]
    before = sql("SELECT digest FROM public.arcade_package;")
    repository = PackageStore(WithStorage())
    try:
        first = repository.publish(a, alice)
        again = repository.publish(a, alice)
        assert (first["created"], again["created"]) == (True, False)
        assert [game["id"] for game in first["games"]] == ["sprint", "marathon", "battle"]
        assert sql(f"SELECT count(*) FROM public.arcade_package_versions WHERE digest='{digests[0]}';") == "1"
        import tarfile
        with pytest.raises((ValueError, tarfile.TarError)):
            repository.publish(b"not a package", alice)
        assert repository.current().digest == digests[0]
        repository.publish(b, alice)
        fresh = PackageStore(WithStorage())
        assert fresh.current().digest == digests[1]
        # The superseded version is still served by digest to sessions pinned to it.
        assert fresh.version(digests[0]).file("main/movie.swf")[0].read_bytes() == b"version a"
        assert fresh.version("c" * 64) is None
        assert sql(f"SELECT games->0->>'id' FROM public.arcade_package_versions WHERE digest='{digests[1]}';") == "sprint"
        assert sql("SELECT has_table_privilege('service_role','public.arcade_package_versions','UPDATE');") == "f"
        assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
    finally:
        sql("DELETE FROM public.arcade_package WHERE digest IN ('" + "','".join(digests) + "');")
        if before:
            sql(f"INSERT INTO public.arcade_package(singleton,digest) VALUES(true,'{before}') ON CONFLICT DO NOTHING;")
        sql("DELETE FROM public.arcade_package_versions WHERE digest IN ('" + "','".join(digests) + "');")


def test_runs_carry_their_game_and_standing_reads_only_that_game(players):
    client, (alice, _), sql = players
    state = Store(client)
    battle = state.session(state.launch(alice, "battle", "a" * 64)["token"])
    sprint = state.session(state.launch(alice)["token"])
    assert (battle["game"], battle["package_digest"], sprint["game"]) == ("battle", "a" * 64, "sprint")
    state.start_run(battle)
    state.save_run(battle, {"rank": 3, "half_stars": 2}, "<record/>")
    state.start_run(sprint)
    state.save_run(sprint, {"lines": 40, "elapsed_ms": 70000})
    assert [run["game"] for run in state.runs(alice, "battle")] == ["battle"]
    assert {run["game"] for run in state.runs(alice)} == {"battle", "sprint"}
    assert state.standing(alice, "battle")["rank"] == 3
    # A run without a record does not count towards a standing.
    assert state.standing(alice, "sprint") is None
    assert [run["complete"] for run in state.runs(alice, "sprint")] == [False]
    # Recent runs lists only finished runs.
    assert state.runs(alice, "sprint", finished_only=True) == []
    assert [run["game"] for run in state.runs(alice, finished_only=True)] == ["battle"]


def test_standings_keep_bests_and_latest_battle_and_count_each_run_once(players):
    client, (alice, bob), sql = players
    state = Store(client)
    def play(owner, game, metrics, repeat_record=False):
        session = state.session(state.launch(owner, game)["token"])
        state.start_run(session)
        state.save_run(session, metrics, "<record/>")
        if repeat_record:
            state.save_run(session, {}, "<record again/>")
    play(alice, "sprint", {"lines": 40, "elapsed_ms": 70000})
    play(alice, "sprint", {"lines": 40, "elapsed_ms": 65000}, repeat_record=True)
    play(alice, "sprint", {"lines": 12, "elapsed_ms": 9000})   # did not finish: never a best time
    play(alice, "sprint", {"lines": 40, "elapsed_ms": 80000})
    play(alice, "marathon", {"score": 4000, "level": 7})
    play(alice, "marathon", {"score": 900, "level": 9})
    play(alice, "battle", {"rank": 3, "half_stars": 6, "won": True})
    play(alice, "battle", {"rank": 2, "half_stars": 1, "won": False})
    play(bob, "sprint", {"lines": 40, "elapsed_ms": 50000})
    sprint = state.standing(alice, "sprint")
    assert (sprint["best_time_ms"], sprint["runs_recorded"]) == (65000, 4)
    marathon = state.standing(alice, "marathon")
    assert (marathon["best_score"], marathon["best_level"]) == (4000, 7)
    battle = state.standing(alice, "battle")
    assert (battle["rank"], battle["half_stars"]) == (2, 1)
    assert state.standing(bob, "sprint")["best_time_ms"] == 50000
    # Deleting a session keeps its run history.
    session_id = sql(f"SELECT session_id FROM public.arcade_runs WHERE user_id='{alice}' AND game='battle' LIMIT 1;")
    sql(f"DELETE FROM public.arcade_sessions WHERE id='{session_id}';")
    assert len(state.runs(alice, "battle")) == 2
    for role in ("anon", "authenticated"):
        assert sql(f"SELECT has_table_privilege('{role}','public.arcade_standings','SELECT');") == "f"
    assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"


def test_shell_results_follow_the_run_across_retries_and_modes(players):
    from types import SimpleNamespace
    from xml.etree import ElementTree as ET

    from fastapi import HTTPException
    from arcade import guest, wire
    from arcade.routes import game_reply

    client, (alice, bob), sql = players
    state = Store(client)
    digest = "a" * 64
    bundle = SimpleNamespace(digest=digest, manifest={"wire_key": "synthetic-key"},
                             shell=SimpleNamespace(products={"1": "sprint", "2": "marathon", "3": "battle"}))
    signed = state.launch(alice, wire.SHELL, digest)
    other = state.launch(bob, wire.SHELL, digest)
    same_owner_other_tab = state.launch(alice, wire.SHELL, digest)

    def send(command, token=signed["token"], **fields):
        request = ET.Element(command)
        ET.SubElement(request, "SessionId").text = token
        for name, value in fields.items():
            ET.SubElement(request, name).text = str(value)
        payload = "xml=" + ET.tostring(request, encoding="unicode")
        reply = game_reply(payload.encode(), state, bundle)
        return ET.fromstring(reply.body), reply.headers

    def start(product, token=signed["token"]):
        reply, _ = send("GameStartRQ", token, ProductId=product)
        return reply.findtext("GameToken")

    def record(game, run_id, token=signed["token"], **fields):
        reply, headers = send(wire.RECORDS[game], token, GameToken=run_id, **fields)
        assert reply.findtext("Success") == "true"
        assert headers["X-Arcade-Run"] == "finished"
        assert headers["X-Arcade-Run-Id"] == run_id

    # Six Sprint rounds in the same launch, including five retries.
    first = start(1)
    second = start(1)
    record("sprint", second, LinesCleared=40, TimeInMS=12000)
    record("sprint", first, LinesCleared=40, TimeInMS=11000)  # a late record after Retry
    record("sprint", first, LinesCleared=40, TimeInMS=1)  # duplicate does not overwrite the first
    concurrent = start(1)
    with ThreadPoolExecutor(max_workers=2) as pool:
        writes = [pool.submit(record, "sprint", concurrent, LinesCleared=20) for _ in range(2)]
        for write in writes:
            write.result()
    for _ in range(3):
        record("sprint", start(1), LinesCleared=20)
    abandoned = start(2)
    battle = start(3)
    send("GameCompletedRQ", ProductId=2, GameLength=999)
    record("battle", battle, CurrentRank=2, CurrentHalfStar=3)
    marathon = start(2)
    record("marathon", marathon, Score=1500, Level=4)
    assert state.standing(alice, "sprint")["runs_recorded"] == 6
    assert state.standing(alice, "sprint")["best_time_ms"] == 11000
    assert state.standing(alice, "battle")["rank"] == 2
    assert state.standing(alice, "marathon")["best_score"] == 1500
    runs = {run["id"]: run for run in state.runs(alice)}
    assert len(runs) == 9
    assert runs[first]["metrics"]["elapsed_ms"] == 11000
    assert all(runs[run]["complete"] for run in (first, second, battle, marathon))
    assert not runs[abandoned]["complete"] and runs[abandoned]["metrics"] == {}
    assert runs[battle]["game"] == "battle" and runs[marathon]["game"] == "marathon"

    for token, game in ((other["token"], "sprint"), (same_owner_other_tab["token"], "sprint"),
                        (signed["token"], "battle")):
        with pytest.raises(HTTPException, match="Invalid game request"):
            record(game, first, token)
    with pytest.raises(HTTPException, match="Invalid game request"):
        start(99)
    guest_launch = guest.launch(wire.SHELL, digest)
    record("sprint", start(1, guest_launch["token"]), guest_launch["token"], LinesCleared=40, TimeInMS=1)
    assert state.standing(alice, "sprint")["best_time_ms"] == 11000
    assert state.runs(bob) == []

    send("UpdateUserOpenWebSettingsRQ", Settings=(
        "<UserSettings><CurDas>9002</CurDas><CurArr>9009</CurArr><DasMs>160</DasMs><FrameRate>144</FrameRate>"
        "</UserSettings>"))
    relaunch = Store(client).launch(alice, wire.SHELL, digest)
    settings, _ = send("LoginOpenWebRQ", relaunch["token"])
    assert settings.findtext("Settings/UserSettings/DasMs") == "160"
    assert settings.findtext("Settings/UserSettings/FrameRate") == "144"

    for fn in ("arcade_start_shell_run(uuid,uuid,text)", "arcade_save_shell_record(uuid,uuid,uuid,text,jsonb,text)"):
        for role in ("anon", "authenticated"):
            assert sql(f"SELECT has_function_privilege('{role}','public.{fn}','EXECUTE');") == "f"


@pytest.fixture
def ladder(players):
    client, pair, execute = players
    extra = [str(uuid4()) for _ in range(3)]
    execute("INSERT INTO auth.users(id) VALUES " + ",".join(f"('{user}')" for user in extra) + ";")
    try:
        yield client, [*pair, *extra], execute
    finally:
        execute("DELETE FROM auth.users WHERE id IN (" + ",".join(f"'{user}'" for user in extra) + ");")


def test_head_to_head_keeps_both_sides_of_every_match_and_refuses_a_self_match(ladder):
    client, (ada, grace, linus, *_), sql = ladder
    state = Store(client)
    sql(f"INSERT INTO public.commons_profiles(user_id, display_name) VALUES ('{ada}', 'Ada'), ('{grace}', 'Grace'), ('{linus}', 'Linus');")
    state.profile(grace)
    client.table("arcade_profiles").update({"avatar": "12.gif"}).eq("user_id", grace).execute()
    for outcome in ("win", "win", "lose", "draw"):
        state.record_match(ada, grace, outcome)
    state.record_match(linus, ada, "win")
    rivals = state.rivals(ada, 20)
    assert [(row["name"], row["wins"], row["losses"], row["draws"]) for row in rivals] == [
        ("Linus", 0, 1, 0), ("Grace", 2, 1, 1)]
    assert rivals[1]["avatar"] == "12.gif" and rivals[0]["avatar"] is None
    assert [(row["name"], row["wins"], row["losses"]) for row in state.rivals(grace, 20)] == [("Ada", 1, 2)]
    assert len(state.rivals(ada, 1)) == 1
    for bad in ((ada, ada, "win"), (ada, grace, "forfeit")):
        with pytest.raises(Exception, match="Arcade match unavailable"):
            state.record_match(*bad)
    assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
    for role in ("anon", "authenticated"):
        assert sql(f"SELECT has_table_privilege('{role}','public.arcade_head_to_head','SELECT');") == "f"
        for function in ("arcade_record_match(uuid,uuid,text)", "arcade_leaderboard(text,uuid,boolean,integer)",
                         "arcade_rivals(uuid,integer)"):
            assert sql(f"SELECT has_function_privilege('{role}','public.{function}','EXECUTE');") == "f"


def test_a_live_room_match_counts_once_however_often_it_is_sent(ladder):
    client, (ada, grace, *_), sql = ladder
    state = Store(client)
    match, other, refused = (str(uuid4()) for _ in range(3))
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            counted = list(pool.map(lambda _: state.record_room_match(match, ada, grace, "win"), range(4)))
        assert sorted(counted) == [False, False, False, True]
        assert Store(client).record_room_match(match, ada, grace, "lose") is False
        assert state.record_room_match(other, ada, grace, "draw") is True
        # A match that is refused leaves no receipt.
        for bad in ((refused, ada, ada, "win"), (refused, ada, grace, "forfeit"), ("", ada, grace, "win")):
            with pytest.raises(Exception, match="Arcade match unavailable"):
                state.record_room_match(*bad)
        with pytest.raises(Exception, match="foreign key"):
            state.record_room_match(refused, ada, str(uuid4()), "win")
        assert sql(f"SELECT count(*) FROM public.arcade_room_match_receipts WHERE match_id = '{refused}';") == "0"
        assert [(row["wins"], row["losses"], row["draws"]) for row in state.rivals(ada, 20)] == [(1, 0, 1)]
        assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
        for role in ("anon", "authenticated"):
            assert sql(f"SELECT has_table_privilege('{role}','public.arcade_room_match_receipts','SELECT');") == "f"
            assert sql(f"SELECT has_function_privilege('{role}','public.arcade_record_room_match(text,uuid,uuid,text)','EXECUTE');") == "f"
    finally:
        sql(f"DELETE FROM public.arcade_room_match_receipts WHERE match_id IN ('{match}', '{other}', '{refused}');")


def test_leaderboards_rank_each_players_best_and_always_include_the_viewer(ladder):
    client, users, sql = ladder
    ada, grace, linus, kat, alan = sorted(users)
    state = Store(client)
    names = {ada: "Ada", grace: "Grace", linus: "Linus", kat: "Katherine", alan: "Alan"}
    sql("INSERT INTO public.commons_profiles(user_id, display_name) VALUES "
        + ",".join(f"('{user}', '{name}')" for user, name in names.items()) + ";")
    state.profile(kat)
    state.set_nickname(kat, " kat the great ")
    sprint = {ada: 61230, grace: 49870, linus: 114010, kat: 49870}
    marathon = {grace: 15366, linus: 14140, alan: 900}
    battle = {ada: (3, 4), grace: (2, 9), linus: (3, 6)}
    rows = ([f"('{u}','sprint',1,{t},NULL,NULL,NULL,NULL)" for u, t in sprint.items()]
            + [f"('{u}','marathon',1,NULL,{s},4,NULL,NULL)" for u, s in marathon.items()]
            + [f"('{u}','battle',1,NULL,NULL,NULL,{r},{h})" for u, (r, h) in battle.items()]
            + [f"('{alan}','sprint',1,NULL,NULL,NULL,NULL,NULL)"])
    sql("INSERT INTO public.arcade_standings(user_id,game,runs_recorded,best_time_ms,best_score,best_level,rank,half_stars) VALUES "
        + ",".join(rows) + ";")

    def board(game, viewer, friends=False, limit=10):
        return [(row["place"], row["name"], row["me"]) for row in state.leaderboard(game, viewer, friends, limit)]

    assert board("sprint", ada) == [(1, "Grace", False), (1, "kat the great", False), (3, "Ada", True), (4, "Linus", False)]
    assert board("sprint", linus, limit=2) == [(1, "Grace", False), (1, "kat the great", False), (4, "Linus", True)]
    assert board("sprint", alan, limit=1) == [(1, "Grace", False)]
    assert [row["best_time_ms"] for row in state.leaderboard("sprint", linus, False, 1)] == [49870, 114010]
    assert board("marathon", ada) == [(1, "Grace", False), (2, "Linus", False), (3, "Alan", False)]
    assert [(row["user_id"], row["real_name"]) for row in state.leaderboard("sprint", ada, False, 2)][1] == (kat, "Katherine")
    top = state.leaderboard("marathon", ada, False, 1)[0]
    assert (top["best_score"], top["best_level"]) == (15366, 4)
    assert board("battle", grace) == [(1, "Linus", False), (2, "Ada", False), (3, "Grace", True)]

    state.record_match(ada, grace, "win")
    state.record_match(linus, alan, "lose")
    assert board("sprint", ada, friends=True) == [(1, "Grace", False), (2, "Ada", True)]
    assert board("battle", alan, friends=True) == [(1, "Linus", False)]
    assert board("marathon", kat, friends=True) == []


def test_arcade_names_belong_to_one_player_and_real_names_may_repeat(ladder):
    client, users, sql = ladder
    ada, other_ada, linus, kat, newcomer = users
    state = Store(client)
    sql("INSERT INTO public.commons_profiles(user_id, display_name, username) VALUES "
        f"('{ada}','Ada Example','ada-example'),('{other_ada}','ada example','ada-example-2'),"
        f"('{linus}','Linus Example','linus-example'),('{kat}','Kat Example','kat-example');")
    # Two people with one real name are told apart by username until they pick an arcade name.
    assert [state.display_name(user) for user in (ada, other_ada, linus, newcomer)] == [
        "ada-example", "ada-example-2", "Linus Example", None]
    assert state.set_nickname(ada, "Soggy Noodle") == "Soggy Noodle"
    assert state.display_name(ada) == "Soggy Noodle" and state.display_name(other_ada) == "ada-example-2"
    for taken in ("soggy noodle", "SoggyNoodle", "Soggy_Noodle!", "Linus Example", "linus-example", "Ada Example 2"):
        with pytest.raises(NameTaken):
            state.set_nickname(kat, taken)
    assert state.set_nickname(ada, "SOGGY noodle") == "SOGGY noodle"
    assert state.set_nickname(kat, "Kat Example") == "Kat Example"
    # Saving other settings does not change the name. The copy in settings lets the release before 0116 read it.
    state.save_profile(ada, {**state.profile(ada)["settings"], "das_ms": 133, "nickname": "Linus Example"})
    assert state.profile(ada)["settings"]["nickname"] == "SOGGY noodle"
    assert sql(f"SELECT settings->>'nickname' FROM public.arcade_profiles WHERE user_id = '{ada}';") == "SOGGY noodle"
    # A newcomer whose real name and username are both someone's nickname still shows a different name.
    sql(f"INSERT INTO public.commons_profiles(user_id, display_name, username) VALUES ('{newcomer}', 'Soggy Noodle', 'soggy-noodle');")
    assert state.display_name(newcomer) == f"soggy-noodle-{newcomer[:4]}"
    assert state.members(newcomer)[0]["handle"] == f"soggy-noodle-{newcomer[:4]}"

    sql(f"UPDATE public.arcade_profiles SET legacy_launch_name = 'ada' WHERE user_id = '{ada}';")
    listed = {row["sub"]: row for row in state.members()}
    assert set(users) <= set(listed)
    assert listed[ada] == {"sub": ada, "handle": "SOGGY noodle", "displayName": "Ada Example", "legacyUsername": "ada"}
    assert state.members(linus) == [{"sub": linus, "handle": "linus-example", "displayName": "Linus Example", "legacyUsername": f"cozy_{linus[:8]}"}]
    sql(f"UPDATE public.arcade_profiles SET legacy_launch_shared = true WHERE user_id = '{ada}';")
    assert state.members(ada)[0]["legacyUsername"] == ""
    assert state.set_nickname(ada, "") == "" and state.profile(ada)["settings"]["nickname"] == ""
    with pytest.raises(Exception, match="arcade_profiles_nickname_check"):
        state.set_nickname(ada, "!!!")
    for function in ("arcade_set_nickname(uuid,text)", "arcade_handle(uuid)", "arcade_own_name(uuid)", "arcade_members(uuid)", "arcade_name_key(text)"):
        for role in ("anon", "authenticated"):
            assert sql(f"SELECT has_function_privilege('{role}','public.{function}','EXECUTE');") == "f"


def test_two_players_racing_for_a_name_leave_one_winner(ladder):
    client, users, _ = ladder

    def claim(user):
        try:
            return Store(client).set_nickname(user, "Same Name")
        except NameTaken:
            return None

    with ThreadPoolExecutor(5) as pool:
        assert sorted(pool.map(claim, users), key=str) == [None] * 4 + ["Same Name"]


def match_facts(**changes):
    return {"game": "bo1", "mode": "zclassic", "map": "zombie_theater", "started_at": "2026-12-23T18:00:00+00:00",
            "ended_at": "2026-12-23T18:30:00+00:00", "kills": 100, "extras": {"round": 10}, "reported_by": "player", **changes}


def test_match_results_replace_by_id_and_stay_with_their_player(players):
    client, (alice, bob), sql = players
    state = Store(client)
    match_id = str(uuid4())
    first = state.save_match(alice, match_id, match_facts(room="zm-abc123", room_players=3), 10)
    assert "user_id" not in first and first["room_players"] == 3
    # The final save arrives after the room closed. The room server's count stays.
    last = state.save_match(alice, match_id, match_facts(room="zm-abc123", kills=140, extras={"round": 14}), 10)
    assert (last["kills"], last["extras"], last["room_players"]) == (140, {"round": 14}, 3)
    assert state.save_match(alice, match_id, match_facts(room="zm-abc123", room_players=1), 10)["room_players"] == 3
    # The count was checked against that map and mode, so it does not move to another one.
    assert state.save_match(alice, match_id, match_facts(room="zm-abc123", map="zombie_moon"), 10)["room_players"] is None
    assert state.save_match(alice, match_id, match_facts(room=None), 10)["room_players"] is None
    # The same id from another account is another match, not a way to change this one.
    state.save_match(bob, match_id, match_facts(kills=1), 10)
    assert [row["kills"] for row in state.matches(alice, "bo1", 20)] == [100]
    assert [row["kills"] for row in state.matches(bob, None, 20)] == [1]
    with pytest.raises(ValueError):
        state.save_match(alice, match_id, match_facts(game="mw2", mode="war"), 10)


def test_a_player_cannot_overwrite_a_result_the_server_reported(players):
    client, (alice, _), sql = players
    state = Store(client)
    match_id = str(uuid4())
    state.save_match(alice, match_id, match_facts(kills=5), 10)
    state.save_match(alice, match_id, match_facts(kills=7, reported_by="server"), 10)
    assert state.save_match(alice, match_id, match_facts(kills=999), 10)["kills"] == 7


def test_new_matches_have_a_daily_limit_but_repeats_do_not(players):
    from arcade.store import MatchLimit
    client, (alice, bob), sql = players
    state = Store(client)
    ids = [str(uuid4()), str(uuid4())]
    for match_id in ids + ids:
        state.save_match(alice, match_id, match_facts(), 2)
    with pytest.raises(MatchLimit):
        state.save_match(alice, str(uuid4()), match_facts(), 2)
    state.save_match(bob, str(uuid4()), match_facts(), 2)
    sql(f"UPDATE public.arcade_match_results SET created_at = now() - interval '2 days' WHERE user_id = '{alice}';")
    state.save_match(alice, str(uuid4()), match_facts(), 2)


def test_match_totals_and_bests_per_map(players):
    client, (alice, bob), sql = players
    state = Store(client)
    for facts in (
        match_facts(kills=300, extras={"round": 9, "note": "text", "solo": True}),
        match_facts(kills=120, extras={"round": 21, "points": 8000}, ended_at="2026-12-23T19:00:00+00:00"),
        match_facts(map="zombie_moon", kills=5, extras={}),
        match_facts(mode="tdm", map="mp_nuked", score=900, kills=9, deaths=4, result="won", extras={}),
        match_facts(mode="tdm", map="mp_nuked", score=1500, kills=7, deaths=6, result="lost", extras={}),
    ):
        state.save_match(alice, str(uuid4()), facts, 10)
    state.save_match(bob, str(uuid4()), match_facts(kills=9999, extras={"round": 99}), 10)
    totals = {row["mode"]: row for row in state.match_totals(alice, ("round", "points", "note", "solo"))}
    zombies, tdm = totals["zclassic"], totals["tdm"]
    assert (zombies["matches"], zombies["kills"], zombies["deaths"], zombies["bests"]) == (3, 425, None, {"round": 21, "points": 8000})
    assert zombies["seconds"] == 2 * 1800 + 3600
    assert (tdm["won"], tdm["lost"], tdm["drawn"], tdm["best_score"], tdm["best_kills"], tdm["deaths"]) == (1, 1, 0, 1500, 9, 10)
    bests = {row["map"]: row for row in state.match_bests(alice, "bo1")}
    assert (bests["zombie_theater"]["extras"]["round"], bests["zombie_theater"]["kills"]) == (21, 120)
    assert bests["mp_nuked"]["score"] == 1500 and set(bests) == {"zombie_theater", "zombie_moon", "mp_nuked"}
    assert "user_id" not in bests["mp_nuked"]
    assert [row["bests"] for row in state.match_totals(alice)] == [{}, {}]
    assert state.match_totals(str(uuid4())) == []


def test_browsers_cannot_reach_match_results(players):
    from arcade.store import MatchRefused
    client, (alice, _), sql = players
    state = Store(client)
    for bad in ({"kills": -1}, {"result": "victory"}, {"extras": {"note": "x" * 5000}}, {"ended_at": "2026-12-25T18:30:00+00:00"}):
        with pytest.raises(MatchRefused):
            state.save_match(alice, str(uuid4()), match_facts(**bad), 10)
    for role in ("anon", "authenticated"):
        assert sql(f"SELECT has_table_privilege('{role}','public.arcade_match_results','SELECT,INSERT,UPDATE,DELETE');") == "f"
        for function in ("arcade_save_match(uuid,uuid,jsonb,integer)", "arcade_match_totals(uuid,text[])", "arcade_match_bests(uuid,text)"):
            assert sql(f"SELECT has_function_privilege('{role}','public.{function}','EXECUTE');") == "f"
    assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
    sql(f"DELETE FROM auth.users WHERE id = '{alice}';")
    assert state.matches(alice, None, 20) == []


def test_player_passport_directory_and_privacy_against_real_postgres(ladder):
    """Real Postgres + PostgREST check for every new profile read, RPC, and peer privacy rule."""
    from arcade import player_profiles
    from arcade.save_vault import SaveVault

    client, users, sql = ladder
    alice, bob, carol = users[:3]
    state = Store(client)
    vault = SaveVault(client)

    sql(
        "INSERT INTO public.commons_profiles(user_id, display_name, username) VALUES "
        f"('{alice}', 'Alice Dev', 'alice_db'), "
        f"('{bob}', 'Bob Builder', 'bob_db'), "
        f"('{carol}', 'Carol Quiet', 'carol_db');"
    )

    # 1. profile_readonly does NOT create a row for carol; commons_profile returns only safe columns.
    ro_carol = state.profile_readonly(carol)
    assert ro_carol["nickname"] == "" and ro_carol["avatar"] is None
    assert sql(f"SELECT count(*) FROM public.arcade_profiles WHERE user_id = '{carol}';") == "0"
    assert state.commons_profile(carol) == {"user_id": carol, "display_name": "Carol Quiet", "username": "carol_db"}

    # 2. Seed Alice's profile card, Minecraft link, matches (Zombies + Battlefront campaign), Tetris run + H2H, and handheld vault save.
    state.set_nickname(alice, "AliceAce")
    player_profiles.update_profile_card(
        state,
        alice,
        player_profiles.ProfileCardUpdate(bio="Real DB test", banner="crimson-ops", showcase="bo1-zm", avatar="19.gif"),
    )
    sql(
        "UPDATE public.arcade_profiles "
        "SET settings = settings || jsonb_build_object('minecraft_username', 'AliceMC', 'minecraft_verified', true, 'minecraft_linked_at', 1734000000) "
        f"WHERE user_id = '{alice}';"
    )
    state.save_match(alice, str(uuid4()), match_facts(kills=220, score=32000, extras={"round": 18}, room="zm-secret1"), 20)
    state.save_match(
        alice,
        str(uuid4()),
        match_facts(game="openbf", mode="campaign", map="bf2_geo1", result="won", kills=25, deaths=2, score=120, extras={}),
        20,
    )
    # Bob has a finished Tetris run (active via Tetris only) and an H2H record against Alice.
    bob_sess = state.session(state.launch(bob, "sprint")["token"])
    state.start_run(bob_sess)
    state.save_run(bob_sess, {"lines": 40, "elapsed_ms": 58000}, "<record/>")
    sql(
        "INSERT INTO public.arcade_head_to_head(user_id, opponent_id, wins, losses, draws, last_played_at) VALUES "
        f"('{bob}', '{alice}', 3, 1, 0, now());"
    )
    # Alice has a handheld game + save in arcade_vault_games / arcade_vault_saves.
    game_id = int(
        sql(
            "INSERT INTO public.arcade_vault_games(user_id, rom_sha256, file_name, platform, play_ms, last_played_at) "
            f"VALUES ('{alice}', '{'a' * 64}', 'Emerald Secret.gba', 'gba', 3600000, now()) RETURNING id;"
        )
    )
    save_id = int(
        sql(
            "INSERT INTO public.arcade_vault_saves(game_id, user_id, kind, file_name, blob, content_sha256, bytes, save_count, trainer_id, info, source) "
            f"VALUES ({game_id}, '{alice}', 'save', 'em.sav', '{uuid4()}', '{'b' * 64}', 131072, 12, 4242, "
            "'{\"trainer\":\"MAY\",\"play_seconds\":7200}'::jsonb, 'device') RETURNING id;"
        )
    )
    sql(f"UPDATE public.arcade_vault_games SET head_save_id = {save_id}, head_at = now() WHERE id = {game_id};")

    # 3. Direct Store reads against real tables & RPCs.
    assert state.head_to_head_between(bob, alice)["wins"] == 3
    assert state.head_to_head_between(alice, bob) is None

    # 4. arcade_player_directory() SQL RPC counts in Postgres and excludes inactive Carol.
    player_profiles.invalidate_players_cache(state)
    directory = player_profiles.list_arcade_players(state, bob)
    by_user = {p["username"]: p for p in directory}
    assert set(by_user) >= {"alice_db", "bob_db"}
    assert "carol_db" not in by_user
    assert by_user["alice_db"]["total_matches"] == 2
    assert by_user["alice_db"]["total_kills"] == 245
    assert by_user["alice_db"]["games_played"] == 2
    assert by_user["alice_db"]["games_total"] == 5
    assert by_user["alice_db"]["card"] == {"bio": "Real DB test", "banner": "crimson-ops", "showcase": "bo1-zm"}
    assert by_user["bob_db"]["sprint_best_ms"] == 58000
    assert by_user["bob_db"]["is_me"] is True

    # 5. resolve_player_handle against real tables (username & exact/case-insensitive nickname; no loose match).
    assert player_profiles.resolve_player_handle(state, "@ALICE_DB") == alice
    assert player_profiles.resolve_player_handle(state, "aliceace") == alice
    assert player_profiles.resolve_player_handle(state, "alice ace") is None
    assert player_profiles.resolve_player_handle(state, "bob_db") == bob

    # 6. Own passport includes handhelds, 30-day activity, linked_at, and room; unavailable is empty.
    own = player_profiles.build_player_passport(state, None, vault, alice, viewer_user_id=alice)
    assert own["unavailable"] == []
    assert own["handhelds"]["games"][0]["name"] == "Emerald Secret"
    assert own["handhelds"]["games"][0]["trainer"] == "MAY"
    assert own["activity"]["window_days"] == 30
    assert own["worlds"]["minecraft"]["linked_at"] == 1734000000
    assert own["career"]["games_total"] == 5
    assert any(r.get("room") == "zm-secret1" for r in own["recent"])

    # 7. Peer passport (Bob viewing Alice) omits handhelds, activity, tetris.rivals, linked_at, room, handheld-trainer medal, and keeps vs_me.
    peer = player_profiles.build_player_passport(state, None, vault, alice, viewer_user_id=bob)
    assert peer["unavailable"] == []
    assert "handhelds" not in peer
    assert "activity" not in peer
    assert "rivals" not in peer["tetris"]
    assert "linked_at" not in peer["worlds"]["minecraft"]
    assert peer["worlds"]["minecraft"] == {"linked": True, "username": "AliceMC", "verified": True}
    assert all("room" not in r for r in peer["recent"])
    assert all(m["id"] != "handheld-trainer" for m in peer["medals"])
    assert all(m["id"] != "handheld-trainer" for m in peer["medal_progress"])
    assert peer["vs_me"]["tetris_h2h"]["wins"] == 3

    # 8. Peer viewing inactive Carol raises PlayerInactive (404), while Carol viewing herself succeeds.
    with pytest.raises(player_profiles.PlayerInactive):
        player_profiles.build_player_passport(state, None, vault, carol, viewer_user_id=bob)
    carol_own = player_profiles.build_player_passport(state, None, vault, carol, viewer_user_id=carol)
    assert carol_own["is_me"] is True and carol_own["unavailable"] == []

    # 9. Real Postgres arcade_tetris_totals() aggregates all-time runs and rival wins.
    bob_totals = state.tetris_totals(bob)
    assert bob_totals == {"recorded_runs": 1, "lines": 40, "four_line_clears": 0, "max_combo": 0, "rival_wins": 3}

    # 10. arcade_player_directory() ignores non-canonical unknown game IDs in match_agg.
    sql(
        "INSERT INTO public.arcade_match_results(id, user_id, game, mode, map, started_at, ended_at, result, kills, reported_by) "
        f"VALUES ('{uuid4()}', '{carol}', 'unknown-game', 'dm', 'm1', now() - interval '5 min', now(), 'won', 99, 'player');"
    )
    player_profiles.invalidate_players_cache(state)
    dir_after = {p["username"]: p for p in player_profiles.list_arcade_players(state, bob)}
    assert "carol_db" not in dir_after

    # 11. Schema readiness & execute privileges for migration 0121.
    assert sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
    for fn in ("arcade_player_directory()", "arcade_tetris_totals(uuid)"):
        assert sql(f"SELECT has_function_privilege('service_role','public.{fn}','EXECUTE');") == "t"
        for role in ("anon", "authenticated"):
            assert sql(f"SELECT has_function_privilege('{role}','public.{fn}','EXECUTE');") == "f"
