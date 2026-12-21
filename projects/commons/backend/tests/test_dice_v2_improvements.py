from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

import pytest

from dice import notifications, repository, routes
from dice.live_service import create_live_match
from dice.live_turns import read_turn
from dice.schemas import DiceGame, GamePlayerOut
from dice.stats_summary import compute_live_ui_hints, compute_stats_summary
from dice.virtual_currency import reconcile_match_winner_markets
from runtime_policy import initialize_runtime_policy


def _make_game(game_id: str, winner_team: int, played_at: datetime, *, ranked: bool = True, recorded_stats: dict | None = None) -> DiceGame:
    return DiceGame(
        id=game_id,
        created_by="u1",
        created_at=played_at,
        played_at=played_at,
        ranked=ranked,
        team1_score=5 if winner_team == 1 else 2,
        team2_score=2 if winner_team == 1 else 5,
        winner_team=winner_team,
        players=[
            GamePlayerOut(user_id="u1", display_name="Alice", team=1, sinks=0, self_sinks=0),
            GamePlayerOut(user_id="u2", display_name="Bob", team=1, sinks=0, self_sinks=0),
            GamePlayerOut(user_id="u3", display_name="Cara", team=2, sinks=0, self_sinks=0),
            GamePlayerOut(user_id="u4", display_name="Dan", team=2, sinks=0, self_sinks=0),
        ],
        recorded_stats=recorded_stats,
    )


def test_update_profile_clears_phone_number_and_disables_sms():
    captured_updates = []

    class Query:
        def update(self, payload):
            captured_updates.append(payload)
            return self

        def eq(self, *_args):
            return self

        def execute(self):
            return SimpleNamespace(
                data=[
                    {
                        "user_id": "u1",
                        "display_name": "Alice",
                        "avatar_url": None,
                        "elo_rating": 1500,
                        "rating_deviation": 350.0,
                        "elo_model_version": "1.1.0",
                        "games_played": 0,
                        "ranked_games_played": 0,
                        "wins": 0,
                        "losses": 0,
                        "ranked_wins": 0,
                        "ranked_losses": 0,
                        "normal_wins": 0,
                        "normal_losses": 0,
                        "self_sinks": 0,
                        "sinks": 0,
                        "is_anonymous": False,
                        "phone_number": None,
                        "sms_notifications_enabled": False,
                    }
                ]
            )

    class Client:
        def table(self, _name):
            return Query()

    updated = repository.update_profile(
        Client(),
        "u1",
        None,
        None,
        clear_phone_number=True,
    )

    assert captured_updates[0]["phone_number"] is None
    assert captured_updates[0]["sms_notifications_enabled"] is False
    assert updated.phone_number is None
    assert updated.sms_notifications_enabled is False


def test_sms_message_redacts_anonymous_players():
    game = _make_game("g-1", 1, datetime(2026, 9, 1, tzinfo=timezone.utc))
    msg = notifications._build_message(game, anonymous_user_ids={"u1", "u4"})
    assert "Anonymous & Bob beat Cara & Anonymous 5-2." in msg
    assert "Alice" not in msg
    assert "Dan" not in msg


def test_create_live_match_clears_cache_on_success(monkeypatch):
    class Client:
        def __init__(self):
            self.cleared = 0

        def rpc(self, name, payload):
            assert name == "dice_live_create_match"
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"id": payload["p_match_id"]}))

        def clear_cache(self):
            self.cleared += 1

    client = Client()
    monkeypatch.setattr(
        "dice.live_service._validated_prediction_profiles",
        lambda _client: [
            {"user_id": "p1", "elo_rating": 1500, "ranked_wins": 0, "ranked_games_played": 0},
            {"user_id": "p2", "elo_rating": 1500, "ranked_wins": 0, "ranked_games_played": 0},
        ],
    )
    rules = {
        "contract_version": 1,
        "ruleset_version": 1,
        "scoring_version": 1,
        "target_score": 5,
        "win_by": 1,
        "call_policy": {
            "low_call_deadline": "before_surface_contact",
            "low_call_exceptions": [],
            "short_boundary": "center_line_is_short",
            "midline_remedy": "consume_attempt",
            "dispute_authority": "teams_or_designated_referee",
            "uncertain_call_remedy": "retoss",
        },
    }
    create_live_match(client, "p1", ["t1", "t2"], {"t1": ["p1"], "t2": ["p2"]}, rules)
    assert client.cleared == 1


def test_reconcile_markets_clears_cache_after_settlement_rpc():
    class Query:
        def __init__(self, rows):
            self._rows = rows

        def select(self, *_args):
            return self

        def eq(self, *_args):
            return self

        def update(self, *_args):
            return self

        def execute(self):
            return SimpleNamespace(data=self._rows)

    class Client:
        def __init__(self):
            self.cleared = 0
            self.rpcs = []

        def table(self, name):
            assert name == "dice_virtual_markets"
            return Query([{"id": 7, "status": "closed", "match_version": 0}])

        def rpc(self, name, params):
            self.rpcs.append((name, params))
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=None))

        def clear_cache(self):
            self.cleared += 1

    client = Client()
    reconcile_match_winner_markets(
        client,
        "match-1",
        ["blue", "clay"],
        5,
        {"state": "official", "winner_team": 1},
    )
    assert client.rpcs == [("dice_virtual_settle_market", {"p_market_id": 7, "p_winner_selection": "blue"})]
    assert client.cleared == 1


def test_compute_stats_summary_streaks_and_recorded_leaders():
    g1 = _make_game(
        "g1",
        1,
        datetime(2026, 9, 1, 12, 0, tzinfo=timezone.utc),
        recorded_stats={
            "players": {
                "u1": {"table_catches": 2, "fifa_goals": 1, "fifa_saves": 0, "outcomes": {"point": 3, "sink": 1, "caught": 2, "miss": 4}},
            }
        },
    )
    g2 = _make_game(
        "g2",
        1,
        datetime(2026, 9, 2, 12, 0, tzinfo=timezone.utc),
        recorded_stats={
            "players": {
                "u1": {"table_catches": 1, "fifa_goals": 0, "fifa_saves": 1, "outcomes": {"point": 2, "caught": 2, "miss": 6}},
            }
        },
    )
    g3 = _make_game("g3", 2, datetime(2026, 9, 3, 12, 0, tzinfo=timezone.utc), ranked=False)

    summary = compute_stats_summary([g2, g1, g3])

    assert summary["total_games"] == 3
    active_by_user = {row["user_id"]: row for row in summary["active_streaks"]}
    assert active_by_user["u1"]["current_streak"] == 2
    assert active_by_user["u1"]["game_ids"] == ["g1", "g2"]
    assert len(summary["recorded_leaders"]) == 1
    leader = summary["recorded_leaders"][0]
    assert leader["user_id"] == "u1"
    assert leader["throws"] == 20
    assert leader["points"] == 5
    assert leader["sinks"] == 1
    assert leader["table_hits"] == 10
    assert leader["table_hit_rate"] == 50.0


def test_compute_live_ui_hints_suggests_turn_and_tracks_pending_retoss():
    row = {
        "team_order": ["blue", "clay"],
        "teams": {"blue": ["p1", "p2"], "clay": ["p3", "p4"]},
    }
    events = [
        {"id": "e1", "sequence": 1, "kind": "observation", "thrower_id": "p1", "outcome": "point", "score_delta": [1, 0]},
    ]
    hints = compute_live_ui_hints(row, events)
    assert hints["suggested_thrower_id"] == "p2"
    assert hints["pending_retoss"] is None
    assert hints["latest_active_event_id"] == "e1"

    events_with_retoss = events + [
        {"id": "e2", "sequence": 2, "kind": "retoss_decision", "target_event_id": "e1"},
    ]
    hints_retoss = compute_live_ui_hints(row, events_with_retoss)
    assert hints_retoss["pending_retoss"]["event_id"] == "e2"
    assert hints_retoss["suggested_thrower_id"] == "p1"
    assert hints_retoss["retossed_event_ids"] == ["e1"]


@pytest.mark.parametrize(
    ("throws", "thrower_id", "dice_back"),
    [
        ([], "p1", False),
        ([("p1", "miss"), ("p2", "point")], "p3", False),
        ([("p1", "point"), ("p2", "sink")], "p1", True),
        ([("p1", "point"), ("p2", "sink"), ("p1", "miss")], "p2", False),
        ([("p1", "point"), ("p2", "sink"), ("p1", "miss"), ("p2", "point")], "p3", False),
        ([("p1", "point"), ("p2", "self_sink")], "p3", False),
        ([("p1", "point"), ("p2", "caught")], "p3", False),
    ],
)
def test_turn_passes_after_both_teammates_unless_both_score(throws, thrower_id, dice_back):
    row = {"team_order": ["blue", "clay"], "teams": {"blue": ["p1", "p2"], "clay": ["p3", "p4"]}}
    events = [
        {"id": f"e{sequence}", "sequence": sequence, "kind": "observation", "thrower_id": thrower,
         "outcome": outcome, "score_delta": [0, 0]}
        for sequence, (thrower, outcome) in enumerate(throws, start=1)
    ]
    hints = compute_live_ui_hints(row, events)
    assert (hints["suggested_thrower_id"], hints["dice_back"]) == (thrower_id, dice_back)


def test_score_after_each_play_restarts_from_a_fixed_score_and_skips_retossed_throws():
    row = {"team_order": ["blue", "clay"], "teams": {"blue": ["p1", "p2"], "clay": ["p3", "p4"]}}
    events = [
        {"id": "e1", "sequence": 1, "kind": "observation", "thrower_id": "p1", "outcome": "sink", "score_delta": [1, 0]},
        {"id": "e2", "sequence": 2, "kind": "score_checkpoint", "score": [2, 3]},
        {"id": "e3", "sequence": 3, "kind": "observation", "thrower_id": "p3", "outcome": "point", "score_delta": [0, 1]},
        {"id": "e4", "sequence": 4, "kind": "retoss_decision", "target_event_id": "e3"},
        {"id": "e5", "sequence": 5, "kind": "observation", "thrower_id": "p3", "outcome": "point",
         "score_delta": [0, 1], "replay_of": "e4"},
    ]
    assert compute_live_ui_hints(row, events)["score_by_event_id"] == {"e1": [1, 0], "e2": [2, 3], "e5": [2, 4]}


def test_stats_summary_route_scrubs_anonymous_players(monkeypatch):
    game = _make_game("g1", 1, datetime(2026, 9, 1, tzinfo=timezone.utc))
    game2 = _make_game("g2", 1, datetime(2026, 9, 2, tzinfo=timezone.utc))
    monkeypatch.setattr(routes, "list_games", lambda _sb, _limit, offset: [game, game2] if offset == 0 else [])

    class FakeSupabase:
        def table(self, _name):
            return self

        def select(self, *_args):
            return self

        def eq(self, *_args):
            return self

        def order(self, *_args):
            return self

        def range(self, *_args):
            return self

        def execute(self):
            return SimpleNamespace(data=[{"user_id": "u1"}])

    app = FastAPI()
    app.include_router(routes.router, prefix="/dice")
    app.state.supabase = FakeSupabase()
    app.state.supabase_admin = FakeSupabase()
    app.state.runtime_policy = initialize_runtime_policy({}, lambda: None)

    client = TestClient(app)
    resp = client.get("/dice/stats/summary")
    assert resp.status_code == 200
    body = resp.json()
    names = {row["display_name"] for row in body["active_streaks"]}
    assert "Alice" not in names
    assert any(name.startswith("Anonymous ") for name in names)

def test_extra_throw_scores_without_spending_the_next_slot():
    teams = {"blue": ["a", "b"], "clay": ["c", "d"]}
    plays = [
        {"kind": "observation", "thrower_id": player, "outcome": result}
        for player, result in [("a", "miss"), ("a", "point"), ("b", "point"), ("b", "sink")]
    ]
    assert read_turn(list(teams), teams, plays[:2], scoring_version=2).thrower_id == "b"
    assert read_turn(list(teams), teams, plays, scoring_version=2).thrower_id == "c"
    assert read_turn(list(teams), teams, plays[:2], scoring_version=1).thrower_id == "c"
