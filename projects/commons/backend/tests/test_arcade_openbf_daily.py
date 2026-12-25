"""Battlefront's battle of the day."""
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade.matches import match_store
from arcade.openbf_daily import WEEK, XL, battle_of, day_of, router
from arcade.openbf_rooms import MAPS
from arcade.routes import current_user


def test_every_day_has_a_battle_the_game_can_play_and_the_week_keeps_its_order():
    first = date(2026, 12, 21)
    seen = set()
    for n in range(7 * 60):
        battle = battle_of(first + timedelta(days=n))
        play = battle["play"]
        assert battle["title"] == WEEK[n % 7][0]
        eras = (XL[play["map"]],) if play["mode"] == "xl" else MAPS[play["map"]].mode_eras[play["mode"]]
        assert play["era"] in eras
        assert (play["time_limit"], play["team_size"], play["reinforcements"]) == (10, 100, 100)
        seen.add(play["map"])
    assert seen == set(MAPS)
    assert battle_of(date(2026, 12, 22))["play"]["daily"] == 20261222


def test_a_day_ends_at_night_in_america():
    assert day_of(datetime(2026, 12, 25, 9, 59, tzinfo=timezone.utc)) == date(2026, 12, 24)
    assert day_of(datetime(2026, 12, 25, 10, 0, tzinfo=timezone.utc)) == date(2026, 12, 25)


def test_the_board_has_each_players_best_battle_and_always_the_viewers():
    asked = []

    class Scores:
        def daily_scores(self, game, day, since):
            asked.append((game, day, since))
            points = [("a", 90), ("b", 80), ("a", 70), ("c", 60), ("d", 50), ("e", 40), ("f", 30), ("me", 20), ("me", 10)]
            return [{"user_id": user, "score": score, "kills": score // 10, "result": "won"} for user, score in points]

        def player_name(self, user_id):
            return user_id.upper()

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="me")
    app.dependency_overrides[match_store] = Scores
    body = TestClient(app).get("/openbf/daily").json()
    assert [(row["place"], row["name"], row["score"], row["me"]) for row in body["scores"]] == [
        (1, "A", 90, False), (2, "B", 80, False), (3, "C", 60, False), (4, "D", 50, False), (5, "E", 40, False), (7, "ME", 20, True),
    ]
    assert body["players"] == 7
    [(game, day, since)] = asked
    assert (game, day) == ("openbf", body["play"]["daily"])
    assert datetime.fromisoformat(body["ends_at"]) - datetime.fromisoformat(since) == timedelta(days=1)
    assert "user_id" not in body["scores"][0]
