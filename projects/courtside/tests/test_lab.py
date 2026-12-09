from datetime import date, datetime, timedelta, timezone

import pytest

from courtside.lab import VERSION, collect, estimate, freeze, init_lab, matchup_teams, report, settle
from courtside.outcomes import parse_outcomes
from courtside.storage import SQLiteStore

ACCOUNT = {"id": "private-account", "season": 2027, "swid": "private-owner"}
DAY = date(2026, 10, 21)
START = datetime(2026, 10, 21, 23, tzinfo=timezone.utc)
WEIGHTS = [{"stat_id": 0, "points": 1}, {"stat_id": 11, "points": -2}]


def player():
    return {"id": 1, "fullName": "Player", "proTeamId": 5, "injuryStatus": "ACTIVE", "stats": [
        {"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": 20,
         "averageStats": {"28": 20}},
        {"seasonId": 2027, "statSourceId": 0, "statSplitTypeId": 2, "stats": {"42": 1},
         "averageStats": {"28": 40}}]}


def save(store, p=None, now=None, state="pre"):
    return freeze(store, ACCOUNT, 2, DAY, p or player(), {"start": START.isoformat(), "state": state},
                  "Us", True, 0, now or START-timedelta(hours=2), WEIGHTS)


def test_minutes_model_uses_shrunk_workload_not_the_hot_game_points():
    p = player()
    result = estimate(p, 2027)
    assert result["baseline"] == 20
    assert result["adjusted_minutes"] == 25
    assert result["opportunity"] == 25
    p["stats"][1]["appliedAverage"] = 1000
    assert estimate(p, 2027) == result
    p["stats"][1]["seasonId"] = 2026
    assert estimate(p, 2027)["opportunity"] == 20
    assert estimate(p, 2027)["signal"] is False
    assert estimate({}, 2027) is None


@pytest.mark.parametrize("offset,state", [(0,"pre"), (-1,"pre"), (60,"in"), (60,"post"), (90000,"pre")])
def test_late_started_and_too_early_forecasts_are_rejected(offset, state):
    store = SQLiteStore(":memory:"); init_lab(store)
    assert save(store, now=START-timedelta(seconds=offset), state=state) is False
    assert report(store, ACCOUNT)["rows"] == []
    store.close()


def test_frozen_predictions_survive_restart_and_cannot_be_overwritten(tmp_path):
    path = tmp_path / "experiment.db"
    store = SQLiteStore(path); init_lab(store)
    assert save(store) is True
    original = report(store, ACCOUNT)["rows"][0]
    store.close()
    store = SQLiteStore(path)
    changed = player(); changed["stats"][0]["appliedAverage"] = 99
    assert save(store, changed) is False
    assert report(store, ACCOUNT)["rows"] == [original]
    assert "private-owner" not in str(report(store, ACCOUNT))
    assert "private-account" not in str(report(store, ACCOUNT))
    store.close()


def test_only_final_confirmed_daily_results_are_scored_and_paired():
    store = SQLiteStore(":memory:"); init_lab(store); save(store)
    p = player()
    payload = {"teams": [{"roster": {"entries": [{"playerId": 1, "playerPoolEntry": {"player": p}}]}}]}
    finished = {5: {"state": "post"}}
    settle(store, ACCOUNT, 2, payload, finished, START+timedelta(hours=3))
    assert report(store, ACCOUNT)["metrics"]["paired"] == 0
    p["stats"].append({"seasonId": 2027, "statSourceId": 0, "statSplitTypeId": 5,
                       "scoringPeriodId": 2, "stats": {"0": 34, "11": 2}})
    settle(store, ACCOUNT, 2, payload, {5: {"state": "in"}}, START+timedelta(hours=1))
    assert report(store, ACCOUNT)["metrics"]["paired"] == 0
    settle(store, ACCOUNT, 2, payload, finished, START+timedelta(hours=3))
    result = report(store, ACCOUNT)
    assert result["rows"][0]["actual"] == 30
    assert result["metrics"] == {"paired": 1, "signal_games": 1, "baseline_mae": 10,
                                  "opportunity_mae": 5, "signal_baseline_mae": 10, "signal_opportunity_mae": 5}
    assert result["rows"][0]["version"] == VERSION
    store.close()


@pytest.mark.parametrize("result,actual,source", [
    ({"dnp": True, "stats": {}}, 0, "confirmed_dnp"),
    ({"dnp": False, "stats": {0: 34, 11: 2}}, 30, "public_boxscore"),
])
def test_dropped_players_and_confirmed_dnps_are_not_excluded(result, actual, source):
    store = SQLiteStore(":memory:"); init_lab(store); save(store)
    settle(store, ACCOUNT, 2, {"teams": []}, {5: {"state": "post", "event_id": "123"}},
           START+timedelta(hours=3), outcomes_for_game=lambda event: {1: result})
    row = report(store, ACCOUNT)["rows"][0]
    assert row["actual"] == actual and row["outcome_source"] == source
    assert report(store, ACCOUNT)["metrics"]["paired"] == 1
    store.close()


def test_public_boxscore_distinguishes_dnp_from_missing_and_waits_for_final():
    payload = {"header": {"competitions": [{"status": {"type": {"completed": True}}}]},
               "boxscore": {"players": [{"statistics": [{"labels": ["PTS","FG","3PT","FT","REB","AST","TO","STL","BLK","MIN"],
                   "athletes": [{"athlete": {"id": "1"}, "didNotPlay": True},
                                {"athlete": {"id": "2"}, "stats": ["20","7-9","6-8","0-0","2","2","2","1","0","22:10"]},
                                {"athlete": {"id": "4"}, "stats": ["20","7-9","6","0-0","2","2","2","1","0","22"]}]}]}]}}
    result = parse_outcomes(payload)
    assert result[1]["dnp"] is True
    assert result[2]["stats"][17] == 6 and result[2]["stats"][0] == 20
    assert result[2]["minutes"] == 22+10/60
    assert result[2]["fga"] == 9 and result[2]["three_pa"] == 8 and result[2]["fta"] == 0
    assert result[1]["minutes"] == result[1]["fga"] == 0
    assert 18 not in result[2]["stats"]  # ESPN stat 18 is not three-point attempts.
    assert 3 not in result  # absent is unknown, not zero
    assert result[4]["unreadable"] is True  # identity survives malformed shooting data
    group = payload["boxscore"]["players"][0]["statistics"][0]
    group["labels"].pop()
    for row in group["athletes"][1:]:
        row["stats"].pop()
    assert parse_outcomes(payload)[2]["minutes"] is None
    payload["header"]["competitions"][0]["status"]["type"]["completed"] = False
    assert parse_outcomes(payload) == {}


def test_official_scored_total_is_preferred_over_reconstructed_points():
    store = SQLiteStore(":memory:"); init_lab(store); save(store)
    p = player(); p["stats"].append({"seasonId": 2027, "statSourceId": 0, "statSplitTypeId": 5,
                                   "scoringPeriodId": 2, "appliedTotal": 33, "stats": {"0": 30}})
    settle(store, ACCOUNT, 2, {"teams": [{"roster": {"entries": [{"playerId": 1, "playerPoolEntry": {"player": p}}]}}]},
           {5: {"state": "post"}}, START+timedelta(hours=3))
    assert report(store, ACCOUNT)["rows"][0]["actual"] == 33
    store.close()


def test_reports_do_not_mix_accounts_or_seasons():
    store = SQLiteStore(":memory:"); init_lab(store); save(store)
    store.db.execute("INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload) SELECT 'another',season,period,player_id,version,day,tipoff,payload FROM lab_forecasts")
    store.db.execute("INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload) SELECT account_id,2026,period,player_id,version,day,tipoff,payload FROM lab_forecasts WHERE account_id=?", (ACCOUNT["id"],))
    store.db.commit()
    assert len(report(store, ACCOUNT)["rows"]) == 1
    assert report(store)["rows"] == []  # no unambiguous connected account
    store.close()


def test_next_day_uses_next_opponent_and_refuses_inconsistent_calendars():
    payload = {"status": {"currentMatchupPeriod": 1}, "settings": {"scheduleSettings": {"matchupPeriods": {"1": [2], "2": [3]}}},
               "schedule": [{"matchupPeriodId": 1, "home": {"teamId": 3}, "away": {"teamId": 7}},
                            {"matchupPeriodId": 2, "home": {"teamId": 3}, "away": {"teamId": 8}}]}
    assert matchup_teams(payload, 3, 2, 2) == {3,7}
    assert matchup_teams(payload, 3, 3, 2) == {3,8}
    payload["settings"]["scheduleSettings"]["matchupPeriods"] = {"1": [1], "2": [2]}
    assert matchup_teams(payload, 3, 3, 2) == {3}


def test_collector_scopes_both_teams_and_records_only_future_games():
    def team(tid, pid, owner):
        p = {**player(), "id": pid}
        return {"id": tid, "name": "Team", "owners": [owner], "roster": {"entries": [
            {"playerId": pid, "lineupSlotId": 0, "playerPoolEntry": {"player": p}}]}}
    base = {"scoringPeriodId": 2, "status": {"currentMatchupPeriod": 1},
            "proGamesByScoringPeriod": {"2": [{"date": int(START.timestamp()*1000)}]},
            "settings": {"scoringSettings": {"scoringItems": [{"statId": 0, "points": 1}]}},
            "teams": [team(3,1,"private-owner"),team(7,2,"other"),team(8,3,"unrelated")],
            "schedule": [{"matchupPeriodId": 1, "home": {"teamId": 3}, "away": {"teamId": 7}}]}
    class Client:
        def get_league(self, views, scoring_period_id=None):
            return {**base, "scoringPeriodId": scoring_period_id or 2}
    store = SQLiteStore(":memory:")
    collect(store, ACCOUNT, Client(), now=START-timedelta(hours=2),
            games_for_day=lambda day: {5: {"start": START.isoformat(), "state": "pre"}} if day == DAY else {})
    result = report(store, ACCOUNT)
    assert {r["player_id"] for r in result["rows"]} == {1,2}
    assert sum(r["ours"] for r in result["rows"]) == 1
    assert all(r["day"] == DAY.isoformat() for r in result["rows"])
    store.close()


def test_lab_http_is_read_only_and_does_not_start_collection(tmp_path, monkeypatch):
    import json
    import threading
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer
    from courtside.server import Handler
    monkeypatch.setenv("COURTSIDE_DATA_DIR", str(tmp_path))
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    url = f"http://127.0.0.1:{server.server_port}"
    try:
        with urllib.request.urlopen(url+"/api/lab") as response:
            data = json.load(response)
        assert data["rows"] == [] and data["metrics"]["paired"] == 0
        assert not (tmp_path / "credentials.key").exists()
        for path, method, code in [("/api/lab", "POST", 501), ("/../credentials.key", "GET", 404)]:
            with pytest.raises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(urllib.request.Request(url+path, method=method))
            assert error.value.code == code
    finally:
        server.shutdown(); server.server_close(); thread.join()
