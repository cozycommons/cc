import pytest

import personal_flashes as book
import server


@pytest.fixture
def replay(monkeypatch):
    monkeypatch.setattr(
        book, "attackers_by_round", lambda match: {0: "red", 1: "red", 2: "blue"}
    )
    return dict(
        players={
            "me": dict(team="red", agent="KAY/O"),
            "ally": dict(team="red", agent="Cypher"),
            "e": dict(team="blue", agent="Raze"),
            "f": dict(team="blue", agent="Skye"),
        },
        rounds=[dict(start=i, buy_end=i) for i in (0, 10000, 20000)],
        tracks={
            p: [[t, 0, 0, 0, 0, 0, 510] for t in (1000, 2000, 12000, 22000)]
            for p in ("me", "e", "f")
        },
        flashes=[
            dict(
                round=n,
                t=t,
                puuid="me",
                hits=[],
                kind="kayo_flash_drive_underhand",
                pop=[t + 1000, 500, 0, 76],
            )
            for n, t in [(0, 1000), (0, 2000), (1, 12000), (2, 22000)]
        ],
    )


def test_same_side_and_living_opponents_count_each_round_once(replay):
    replay["flashes"].append(dict(replay["flashes"][0], puuid="e"))
    items = book.releases(replay, {}, "me", lambda pos: "B")
    assert [a["visits"] for a in items] == [2, 2, 2, 1]
    assert items[0]["speed"] == 5.1
    match = {"kills": []}

    def poses():
        return book.other_positions(replay, match, "me", 0, 2, [500, 0, 76])

    assert [n for n, _ in poses()] == [1, 1]
    match["kills"].append(
        dict(round=1, time_in_round_in_ms=1900, victim=dict(puuid="e"))
    )
    assert len(poses()) == 1
    replay["tracks"]["f"][2][0] += 200
    assert not poses()


def test_empty_current_angle_and_friendly_risk(replay):
    class Mesh:
        def has_los(self, a, b):
            return True

    world = dict(
        players=replay["players"],
        round=0,
        tracks={"me": [[1, 0, 0, 0, 0, 0]]},
        flashes=[dict(t=1, kind="kayo_flash_drive_underhand", pop=[2, 500, 0, 76])],
    )

    def simulate(world, trial):
        unsafe = trial["kind"] == "overhand"
        return dict(
            pop=[2, 500, 0, 76], exposed=["ally"] if unsafe else [], missing=[], path=[]
        )

    data = book.compare(
        replay,
        {"kills": []},
        world,
        "me",
        0,
        "overhand",
        Mesh(),
        simulate,
        lambda xyz: "B",
    )
    assert data["samples"] == data["baseline"] == 1
    (only,) = data["choices"]
    assert only["rounds"] == [2] and only["stable"] == 4 and only["kind"] == "underhand"


def test_follow_up_distinguishes_shot_from_damage(replay):
    flash = dict(pop=[2, 0, 0, 0], hits=[dict(puuid="e", seconds=1, t=2)])
    shot = [2.4, "me", 0, 0, 0] + [None] * 7
    replay["shots"] = [shot, [3, "ally", *shot[2:], [dict(victim="e")]]]
    assert book.follow_up(replay, flash, "me") == dict(
        who="You", delay=0.4, target=None
    )
    replay["shots"][1][0] = 2.9
    assert book.follow_up(replay, flash, "me") == dict(
        who="Cypher", delay=0.9, target="Raze"
    )


def test_match_and_throw_query_use_full_values(tmp_path, monkeypatch, replay):
    mid = "a" * 36
    (tmp_path / "replays").mkdir()
    (tmp_path / "replays" / (mid + ".json.gz")).touch()
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "load_accounts", lambda: [dict(puuid="me")])
    monkeypatch.setattr(
        server,
        "load_matches",
        lambda: [
            dict(
                metadata=dict(match_id=mid, map=dict(name="Bind")),
                players=[dict(puuid="me", agent=dict(name="KAY/O"))],
            )
        ],
    )
    monkeypatch.setattr(
        server,
        "load_maps",
        lambda: {
            "Bind": dict(xa=0, ya=0, xm=1, ym=1, callouts=[dict(u=0, v=0, name="A")])
        },
    )
    monkeypatch.setattr(server, "_load_replay_doc", lambda path: replay)
    monkeypatch.setattr(server.meta, "lobby_rank", lambda m: None)
    with pytest.raises(server.ApiError, match="Choose a throw"):
        server.personal_book(dict(match=mid, throw="13"))


class OpenMap:
    def has_los(self, a, b):
        return True


def test_warning_uses_moving_view_and_rejects_missing_evidence():
    path = [[t, 500, 0, 76] for t in (0, 0.1, 0.2, 0.3)]
    flight = dict(path=path, pop=path[-1])
    rows = [[i / 100, 0, 0, 0, 180 if i < 20 else 0, 0] for i in range(31)]
    assert book.warning_ms(OpenMap(), rows, flight, {}) == 100
    assert book.warning_ms(OpenMap(), rows[:3], flight, {}) is None
    assert book.warning_ms(OpenMap(), rows, dict(path=[], pop=path[-1]), {}) is None
    smoke = dict(kind="smoke", t=0.1, end=0.21, x=250, y=0, radius=50)
    assert book.warning_ms(OpenMap(), rows, flight, dict(utility=[smoke])) == 80


def test_blind_windows_separate_peek_shot_and_teammate(replay):
    def poses(x):
        return [[t, x, 0, 0, 0, 0] for t in (2, 2.2, 2.4, 2.6, 2.8, 3)]

    flash = dict(
        pop=[2, 500, 0, 76],
        path=[],
        hits=[dict(puuid="e", t=2, seconds=1), dict(puuid="me", t=2, seconds=0.3)],
    )
    replay.update(
        tracks={"me": poses(0), "e": poses(1000), "ally": poses(100)},
        utility=[],
        flashes=[flash],
        shots=[[2.6, "me"]],
        kills=[],
    )

    def target():
        return book.coaching(replay, flash, "me", OpenMap(), [])["targets"][0]

    info = target()
    assert info["view"] == dict(at=2.4, remaining=0.6, error=0)
    assert info["span"] == 0
    assert info["shot"]["remaining"] == 0.4
    assert info["ally"]["remaining"] == 1
    replay["kills"] = [dict(victim="e", t=2.5)]
    assert target()["shot"] is None
    replay["utility"] = [dict(kind="smoke", at=[500, 0], radius=50, t=2, end=3)]
    assert target()["view"] is None and target()["ally"] is None


def test_warning_search_checks_all_throws_before_shortlisting(replay):
    # Only the far edge of the search hides the projectile until the last 300 ms.
    def flight(hidden):
        path = [[1 + i / 10, -450 if i < hidden else 500, 0, 76] for i in range(11)]
        return dict(t=1, path=path, pop=path[-1], exposed=["e", "f"], missing=[])

    recorded = dict(
        flight(4),
        kind="kayo_flash_drive_underhand",
        hits=[dict(puuid=p, seconds=1) for p in ("e", "f")],
    )
    world = dict(
        players=replay["players"],
        round=0,
        flashes=[recorded],
        tracks={
            p: [[1 + i / 10, 0, 0, 0, 0, 0] for i in range(11)]
            for p in ("me", "e", "f")
        },
    )

    def search(**changes):
        def simulate(world, trial):
            if trial["kind"] == "overhand":
                return dict(flight(9), bounces=[[1.2, 0, 0, 0]])
            if trial["yaw"] >= 34 and trial["pitch"] >= 18:
                return dict(flight(8), **changes)
            return flight(1)

        return book.compare(
            replay,
            {"kills": []},
            world,
            "me",
            0,
            "overhand",
            OpenMap(),
            simulate,
            lambda xyz: "B",
        )["choices"]

    best, bounce = search()
    assert best["better"] and best["stable"] == 4
    assert (best["yaw"], best["pitch"], best["gain"]) == (36, 20, 400)
    assert bounce["soundRisk"] and not bounce["better"]
    assert not any(c["better"] for c in search(exposed=["e"]))
    assert not any(c["better"] for c in search(missing=["ally"]))
    assert not any(c["better"] for c in search(path=[]))
    world["shots"] = [[2.6, "me"]]
    replay["flashes"][2]["hits"] = [dict(puuid="e", seconds=0.5)]
    assert not any(c["better"] for c in search())
    replay["flashes"][2]["hits"][0]["seconds"] = 0.9
    assert search()[0]["better"]
