from datetime import date

from courtside.today import TodayFeed, summarize
from espn.espn_client import EspnAuthError


def payload(locked=False):
    return {"scoringPeriodId": 1, "status": {"currentMatchupPeriod": 1},
            "teams": [{"id": 3, "name": "Us", "owners": ["ours"], "roster": {"entries": [
                {"playerId": 1, "lineupSlotId": 12, "playerPoolEntry": {
                    "lineupLocked": locked, "player": {"id": 1, "fullName": "McCain",
                    "proTeamId": 5, "eligibleSlots": [0, 5, 11, 12], "injuryStatus": "ACTIVE",
                    "stats": [{"scoringPeriodId": 0, "appliedTotal": 900, "statSourceId": 0}]}}}]}},
                      {"id": 7, "name": "Them"}],
            "schedule": [{"matchupPeriodId": 1, "away": {"teamId": 3, "totalPoints": 0,
                "totalPointsLive": 51, "rosterForCurrentScoringPeriod": {"entries": [
                    {"playerId": 1, "playerPoolEntry": {"appliedStatTotal": 37}}]}},
                "home": {"teamId": 7, "totalPointsLive": 82}}]}


def test_daily_points_matchup_and_allowlisted_response():
    result = summarize(payload(), {"swid": "ours"}, date(2026, 10, 20),
                       {5: {"state": "pre", "start": "2026-10-21T01:30:00Z"}})
    assert result["matchup"] == {"ours": 51, "theirs": 82, "opponent": "Them"}
    assert result["players"][0]["points"] == 37  # not the season's 900
    assert result["players"][0]["projection"] is None
    assert result["recommendations"][0]["actionable"] is True
    assert "ours" not in str(result["players"])
    assert result["read_only"] is True


def test_any_locked_change_blocks_entire_suggestion_bundle():
    result = summarize(payload(True), {"swid": "ours"}, date(2026, 10, 20), {5: {"state": "pre"}})
    assert result["recommendations"]
    assert all(not r["actionable"] for r in result["recommendations"])


def test_missing_daily_points_are_unknown_not_season_total():
    data = payload()
    data["schedule"] = []
    result = summarize(data, {"swid": "ours"}, date(2026, 10, 20), {})
    assert result["players"][0]["points"] is None
    assert result["matchup"]["ours"] is None


def test_finished_slate_has_no_pointless_slot_recommendations():
    result = summarize(payload(), {"swid": "ours"}, date(2026, 10, 20), {5: {"state": "post"}})
    assert result["complete"] is True
    assert result["recommendations"] == []
    assert result["conflicts"] == []


def test_feed_caches_and_labels_retained_data_stale_without_error_details():
    calls = []
    def load():
        calls.append(1)
        if len(calls) > 1:
            raise EspnAuthError("secret upstream detail")
        return {"players": [], "date": "2026-10-20"}
    feed = TodayFeed(load)
    first = feed.get()
    assert feed.get() is first and len(calls) == 1
    feed.next_refresh = 0
    failed = feed.get()
    assert failed["stale"] is True and failed["fetched_at"] == first["fetched_at"]
    assert "secret" not in str(failed)


def test_card_plans_on_the_lineup_jobs_values_and_keeps_espn_beside_them():
    # Owner 2026-11-18: the card showed ESPN's season average, not the start values the lineup job ranks by.
    seen = []
    def values(team, payload_, period, playing):
        seen.append((team["id"], period, playing))
        return {1: (31.4, "matchup-v2.2", {"mean": 33.0, "p_play": 0.95})}
    result = summarize(payload(), {"swid": "ours"}, date(2026, 10, 20),
                       {5: {"state": "pre", "start": "2026-10-21T01:30:00Z"}}, values=values)
    row = result["players"][0]
    assert seen == [(3, 1, {5})]
    assert (row["projection"], row["projection_source"]) == (31.4, "matchup-v2.2")
    assert row["espn_projection"] is not None and row["espn_projection"] != 31.4
    assert row["projection_detail"] == {"mean": 33.0, "p_play": 0.95}
