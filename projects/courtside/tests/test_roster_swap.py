import json
from datetime import datetime, timezone

import pytest

from espn.espn_client import EspnClient
from courtside.storage import SQLiteStore
from espn.roster_swap import SwapRefused, run_swap

SWID = "{ABC}"
ACCOUNT = {"swid": SWID}
POLICY = {"protected_players": [{"id": 9, "name": "Jared McCain"}]}
OPEN = {"state": "open"}


class FakeClient:
    def __init__(self, status="FREEAGENT", injury="ACTIVE", name="Free Agent", apply_write=True):
        self.roster = {1: "Mikel Brown Jr.", 9: "Jared McCain"}
        self.pool = {"id": 5, "status": status, "onTeamId": 0, "player": {"fullName": name, "injuryStatus": injury}}
        self.apply_write = apply_write
        self.posts = []

    def get_league(self, views):
        entries = [{"playerId": pid, "playerPoolEntry": {"player": {"fullName": name}}}
                   for pid, name in self.roster.items()]
        return {"scoringPeriodId": 12, "status": {"currentMatchupPeriod": 1},
                "settings": {"acquisitionSettings": {"matchupAcquisitionLimit": 7},
                             "rosterSettings": {"lineupSlotCounts": {"0": 3}}},
                "teams": [{"id": 3, "transactionCounter": {"matchupAcquisitionTotals": {"1": 0}}, "owners": [SWID], "roster": {"entries": entries}}]}

    def get_available_players(self, limit, ids=None, offset=0):
        return [self.pool] if offset == 0 else []

    def post_free_agent_swap(self, *args):
        self.posts.append(args)
        if self.apply_write:
            if args[-1] is not None:
                self.roster.pop(args[-1])
            if args[-2] is not None:
                self.roster[args[-2]] = "Free Agent"
        return {"status": "EXECUTED"}


from contextlib import contextmanager


@contextmanager
def SQLiteStoreForTest():
    store = SQLiteStore(":memory:")
    try:
        yield store
    finally:
        store.close()


def swap(client, **overrides):
    values = {"add_id": 5, "add_name": "Free Agent", "drop_id": 1, "drop_name": "Mikel Brown Jr.", "lock": OPEN}
    with SQLiteStoreForTest() as store:
        return run_swap(client, ACCOUNT, POLICY, store=store, **{**values, **overrides})


def test_preview_never_posts():
    client = FakeClient()
    assert swap(client)["status"] == "preview"
    assert client.posts == []


def test_apply_posts_once_and_rereads_roster():
    client = FakeClient()
    result = swap(client, apply=True)
    assert client.posts == [(SWID, 3, 12, 5, 1)]
    assert result["status"] == "ok" and result["roster_confirmed"] is True


def test_apply_reports_a_roster_that_did_not_change():
    result = swap(FakeClient(apply_write=False), apply=True)
    assert result["status"] == "verify_mismatch" and result["roster_confirmed"] is False


@pytest.mark.parametrize("client, overrides, message", [
    (FakeClient(), {"drop_id": 9, "drop_name": "Jared McCain"}, "protected"),
    (FakeClient(), {"drop_id": 77}, "not on the roster"),
    (FakeClient(), {"drop_name": "Someone Else"}, "drop id belongs"),
    (FakeClient(), {"add_name": "Someone Else"}, "add id belongs"),
    (FakeClient(status="WAIVERS"), {}, "not a free agent"),
    (FakeClient(injury="OUT"), {}, "listed OUT"),
    (FakeClient(injury="DAY_TO_DAY"), {}, "listed DAY_TO_DAY"),
])
def test_refused_swaps_never_post(client, overrides, message):
    with pytest.raises(SwapRefused, match=message):
        swap(client, apply=True, **overrides)
    assert client.posts == []


def test_injured_flag_without_a_status_is_refused():
    client = FakeClient(injury=None)
    client.pool["player"]["injured"] = True
    with pytest.raises(SwapRefused, match="INJURED"):
        swap(client, apply=True)
    assert client.posts == []


@pytest.mark.parametrize("state", ["locked", "unverified"])
def test_apply_needs_an_open_roster_lock(state):
    client = FakeClient()
    with pytest.raises(SwapRefused, match="roster lock"):
        swap(client, apply=True, lock={"state": state})
    assert client.posts == []
    assert swap(client, lock={"state": state})["status"] == "preview"


def test_apply_proceeds_on_a_verified_empty_slate():
    client = FakeClient()
    assert swap(client, apply=True, lock={"state": "no_games"})["status"] != "preview"
    assert client.posts

def test_wire_payload_is_one_add_and_one_drop(monkeypatch):
    client = EspnClient("s2", SWID, 1, 2027)
    sent = {}
    monkeypatch.setattr(client, "_post", lambda url, body, what: sent.update(url=url, body=body) or {"status": "EXECUTED"})
    client.post_free_agent_swap(SWID, 3, 12, 5, 1)
    assert sent["url"].endswith("/leagues/1/transactions/")
    assert sent["body"]["type"] == "FREEAGENT" and sent["body"]["executionType"] == "EXECUTE"
    assert sent["body"]["items"] == [{"playerId": 5, "type": "ADD", "fromTeamId": 0, "toTeamId": 3},
                                     {"playerId": 1, "type": "DROP", "fromTeamId": 3, "toTeamId": 0}]


def test_name_lookup_and_single_sided_moves():
    client = FakeClient()
    assert swap(client, add_id=None, add_name=None, add=' free agent ',
                drop_id=None, drop_name=None, drop='mikel brown jr.')["add"]["id"] == 5
    assert swap(client, drop_id=None, drop_name=None, apply=True)["roster_confirmed"]
    client = FakeClient()
    assert swap(client, add_id=None, add_name=None, apply=True)["roster_confirmed"]


@pytest.mark.parametrize('name', ['Unknown', ''])
def test_unmatched_name_refused(name):
    with pytest.raises(SwapRefused, match='exactly one'):
        swap(FakeClient(), add_id=None, add_name=None, add=name)


def test_ambiguous_name_refused():
    client = FakeClient()
    client.get_available_players = lambda **kwargs: [] if kwargs.get('offset', 0) else [client.pool, {**client.pool, 'id': 6}]
    with pytest.raises(SwapRefused, match='found 2'):
        swap(client, add_id=None, add_name=None, add='Free Agent')


@pytest.mark.parametrize('settings,used,message', [
    ({'matchupAcquisitionLimit': 7}, 7, 'used up'),
    ({'matchupAcquisitionLimit': 7}, None, 'unavailable'),
    ({}, 0, 'unavailable'),
    ({'matchupAcquisitionLimit': 1, 'matchupLimitPerScoringPeriod': True}, 0, 'unavailable'),
])
def test_acquisition_guard(settings, used, message):
    client = FakeClient()
    original = client.get_league
    def league(views):
        data = original(views)
        data['settings']['acquisitionSettings'] = settings
        data['teams'][0]['transactionCounter']['matchupAcquisitionTotals']['1'] = used
        return data
    client.get_league = league
    with pytest.raises(SwapRefused, match=message):
        swap(client, apply=True)
    assert not client.posts


def test_add_only_needs_open_non_ir_spot():
    client = FakeClient()
    original = client.get_league
    def league(views):
        data = original(views)
        data['settings']['rosterSettings']['lineupSlotCounts'] = {'0': 2, '13': 1}
        return data
    client.get_league = league
    with pytest.raises(SwapRefused, match='open roster spot'):
        swap(client, drop_id=None, drop_name=None, apply=True)
    assert not client.posts


def test_append_only_audit_and_uncertain_verification():
    import sqlite3
    client = FakeClient()
    with SQLiteStoreForTest() as store:
        run_swap(client, ACCOUNT, POLICY, add_id=5, add_name='Free Agent',
                 drop_id=1, drop_name='Mikel Brown Jr.', lock=OPEN, apply=True, store=store)
        events = store.list_swaps(None)
        assert [e['status'] for e in events] == ['submitting', 'ok']
        assert events[-1]['espn_status'] == 'EXECUTED'
        assert SWID not in json.dumps(events)
        with pytest.raises(sqlite3.IntegrityError):
            store.db.execute('DELETE FROM swap_events')


@pytest.mark.parametrize('add,drop,transaction_type,item', [
    (5, None, 'FREEAGENT', {'playerId': 5, 'type': 'ADD', 'fromTeamId': 0, 'toTeamId': 3}),
    (None, 1, 'ROSTER', {'playerId': 1, 'type': 'DROP', 'fromTeamId': 3}),
])
def test_one_sided_wire_payload(monkeypatch, add, drop, transaction_type, item):
    client = EspnClient('s2', SWID, 1, 2027)
    sent = {}
    monkeypatch.setattr(client, '_post', lambda url, body, what: sent.update(body=body) or {})
    client.post_free_agent_swap(SWID, 3, 12, add, drop)
    assert sent['body'] == {
        'isLeagueManager': False, 'memberId': SWID, 'scoringPeriodId': 12,
        'teamId': 3, 'type': transaction_type, 'executionType': 'EXECUTE', 'items': [item],
    }


def test_failed_submission_is_audited_without_exception_text():
    client = FakeClient()
    def fail(*args):
        raise RuntimeError('secret-cookie')
    client.post_free_agent_swap = fail
    with SQLiteStoreForTest() as store:
        with pytest.raises(RuntimeError):
            run_swap(client, ACCOUNT, POLICY, add='Free Agent', drop='Mikel Brown Jr.',
                     lock=OPEN, apply=True, store=store)
        events = store.list_swaps(None)
        assert [e['status'] for e in events] == ['submitting', 'unknown']
        assert 'secret-cookie' not in json.dumps(events)


def test_scaled_limit_uses_verified_scoring_day_calendar():
    from espn.roster_swap import _allowance
    league = {'scoringPeriodId': 12, 'status': {'currentMatchupPeriod': 2}, 'settings': {
        'acquisitionSettings': {'matchupAcquisitionLimit': 1, 'matchupLimitPerScoringPeriod': True},
        'scheduleSettings': {'matchupPeriods': {'2': [8, 9, 10, 11, 12, 13, 14]}}},
        'proGamesByScoringPeriod': {str(p): [] if p == 10 else [{'id': p}] for p in range(8, 15)}}
    team = {'transactionCounter': {'matchupAcquisitionTotals': {'2': 5}}}
    # ESPN counts only scoring periods with games: one empty period leaves six adds.
    assert _allowance(league, team) == {
        'cap': 6, 'used': 5, 'verified': True, 'counter_basis': 'ESPN current matchup key'}
    del league['proGamesByScoringPeriod']['10']
    assert _allowance(league, team)['verified'] is False


def test_name_lookup_checks_later_pages():
    client = FakeClient()
    def pool(limit, ids=None, offset=0):
        if ids:
            return [client.pool]
        if offset == 0:
            return [{'id': i+100, 'player': {'fullName': f'Other {i}'}} for i in range(100)]
        return [client.pool] if offset == 100 else []
    client.get_available_players = pool
    assert swap(client, add_id=None, add_name=None, add='Free Agent')['add']['id'] == 5


def test_dropping_ir_does_not_free_a_healthy_spot():
    client = FakeClient()
    original = client.get_league
    def league(views):
        data = original(views)
        data['settings']['rosterSettings']['lineupSlotCounts'] = {'0': 1, '13': 1}
        entries = data['teams'][0]['roster']['entries']
        entries[0]['lineupSlotId'] = 13
        entries[1]['lineupSlotId'] = 0
        return data
    client.get_league = league
    with pytest.raises(SwapRefused, match='open roster spot'):
        swap(client, apply=True)
    assert not client.posts


def test_python_entry_point_defaults_to_preview():
    from espn.roster_swap import swap as python_swap
    client = FakeClient()
    assert python_swap(client, ACCOUNT, POLICY, add='Free Agent', lock=OPEN)['status'] == 'preview'
    assert not client.posts


def test_short_pages_are_not_end_of_lookup():
    client = FakeClient()
    def pool(limit, ids=None, offset=0):
        if ids or offset == 0:
            return [client.pool]
        if offset == 1:
            return [{**client.pool, 'id': 6}]
        return []
    client.get_available_players = pool
    with pytest.raises(SwapRefused, match='found 2'):
        swap(client, add="Free Agent", add_id=None, add_name=None)


@pytest.mark.parametrize('flags', [
    ['--add-id', '5', '--add-name', 'Free Agent', '--drop-id', '1', '--drop-name', 'Mikel Brown Jr.'],
    ['--add', 'Free Agent', '--drop', 'Mikel Brown Jr.'],
    ['--drop', 'Mikel Brown Jr.'],
])
def test_cli_preview_supports_old_and_new_flags(monkeypatch, capsys, flags):
    from courtside import cli
    client = FakeClient()
    store = SQLiteStore(':memory:')
    monkeypatch.setattr(store, 'get_account', lambda account=None: {
        **ACCOUNT, 'id': 'test', 'espn_s2': 'test', 'league_id': 1, 'season': 2027})
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    monkeypatch.setattr(cli, 'EspnClient', lambda *args: client)
    monkeypatch.setattr(cli, 'roster_lock', lambda client: OPEN)
    monkeypatch.setattr('sys.argv', ['courtside', 'swap', *flags])
    cli.main()
    assert json.loads(capsys.readouterr().out)['status'] == 'preview'
    assert not client.posts


@pytest.mark.parametrize('status,code', [('ok', None), ('unknown', 1), ('verify_mismatch', 1)])
def test_cli_applied_swap_exits_nonzero_unless_verified(monkeypatch, capsys, status, code):
    from courtside import cli
    store = SQLiteStore(':memory:')
    monkeypatch.setattr(store, 'get_account', lambda account=None: {
        **ACCOUNT, 'id': 'test', 'espn_s2': 'test', 'league_id': 1, 'season': 2027})
    monkeypatch.setattr(cli, 'SQLiteStore', lambda: store)
    monkeypatch.setattr(cli, 'EspnClient', lambda *args: FakeClient())
    monkeypatch.setattr(cli, 'roster_lock', lambda client: OPEN)
    monkeypatch.setattr('espn.roster_swap.run_swap', lambda *a, **k: {'status': status})
    asked = []
    monkeypatch.setattr('courtside.roster_watch.request_check', lambda store, account, now: asked.append(account['id']))
    monkeypatch.setattr('sys.argv', ['courtside', 'swap', '--add', 'Free Agent', '--drop', 'Mikel Brown Jr.', '--apply'])
    assert cli.main() == code
    assert json.loads(capsys.readouterr().out)['status'] == status
    # Only a verified swap asks the server's roster watcher to recapture Radar (test_roster_watch).
    assert asked == (['test'] if status == 'ok' else [])


def test_half_applied_swap_with_drop_still_rostered_is_not_ok():
    client = FakeClient()
    post = client.post_free_agent_swap
    def submit(*args):
        result = post(*args)
        client.roster[1] = "Mikel Brown Jr."  # The add landed; the drop is still rostered.
        return result
    client.post_free_agent_swap = submit
    result = swap(client, apply=True)
    assert result['status'] != 'ok' and not result['roster_confirmed']
    assert len(client.posts) == 1


LIVE_CALENDAR = {"season": 2027, "matchup_id": 2, "matchup_start": "2026-10-26",
                 "through": "2026-11-01", "matchup_start_revision": 2,
                 "matchup_start_source": "own_matchup_scores",
                 "calendar_source": "saved_matchup_boundary",
                 "game_days": {f"2026-{d}": True for d in ("10-26", "10-27", "10-28", "10-29", "10-30", "10-31", "11-01")}}


def live_shaped_client(used=5):
    client = FakeClient()
    original = client.get_league
    def league(views):
        data = original(views)
        data["seasonId"] = 2027
        data["status"]["currentMatchupPeriod"] = 2
        data["settings"]["acquisitionSettings"] = {
            "matchupAcquisitionLimit": 1.0, "matchupLimitPerScoringPeriod": True}
        data["settings"]["scheduleSettings"] = {"matchupPeriods": {"1": [1], "2": [2]}}
        data["teams"][0]["transactionCounter"]["matchupAcquisitionTotals"] = {"1": 2, "2": used}
        return data
    client.get_league = league
    return client


def live_shaped_swap(client, calendar, apply=False):
    with SQLiteStoreForTest() as store:
        store.set_preference("simulation:test", calendar)
        return run_swap(client, {**ACCOUNT, "id": "test"}, POLICY, store=store,
                        add_id=5, add_name="Free Agent", drop_id=1,
                        drop_name="Mikel Brown Jr.", lock=OPEN, apply=apply)


def test_live_scaled_five_of_seven_allowed():
    client = live_shaped_client()
    assert live_shaped_swap(client, LIVE_CALENDAR)["acquisitions"] == {
        "cap": 7, "used": 5, "verified": True, "counter_basis": "ESPN current matchup key"}
    assert not client.posts
    assert live_shaped_swap(client, LIVE_CALENDAR, apply=True)["status"] == "ok"


@pytest.mark.parametrize("apply", [False, True])
def test_live_scaled_seven_of_seven_refused(apply):
    client = live_shaped_client(7)
    with pytest.raises(SwapRefused, match="used up"):
        live_shaped_swap(client, LIVE_CALENDAR, apply=apply)
    assert not client.posts


@pytest.mark.parametrize("calendar", [{}, {**LIVE_CALENDAR, "season": 2026},
    {**LIVE_CALENDAR, "matchup_id": 1}, {**LIVE_CALENDAR, "through": None},
    {**LIVE_CALENDAR, "game_days": None}, {**LIVE_CALENDAR, "through": "2026-11-02"},
    {**LIVE_CALENDAR, "matchup_start_source": "legacy_saved_boundary"}])
def test_live_scaled_unverifiable_days_refuse_apply(calendar):
    client = live_shaped_client()
    assert live_shaped_swap(client, calendar)["acquisitions"]["verified"] is False
    with pytest.raises(SwapRefused, match="unavailable"):
        live_shaped_swap(client, calendar, apply=True)
    assert not client.posts


def test_scaled_matchup_can_have_different_length():
    days = {**LIVE_CALENDAR["game_days"], "2026-11-02": True, "2026-11-03": True}
    result = live_shaped_swap(live_shaped_client(), {**LIVE_CALENDAR, "through": "2026-11-03", "game_days": days})
    assert result["acquisitions"] == {"cap": 9, "used": 5, "verified": True, "counter_basis": "ESPN current matchup key"}


def test_non_scaled_allowance_still_allows_add():
    result = swap(FakeClient(), apply=True)
    assert result["acquisitions"] == {"cap": 7, "used": 0, "verified": True, "counter_basis": "ESPN current matchup key"}


@pytest.mark.parametrize('season_total,verified', [(9, True), (10, False)])
def test_swap_preview_uses_reconciled_current_zero_without_submitting(season_total, verified):
    client = live_shaped_client()
    original = client.get_league
    def league(views):
        data = original(views)
        data['status']['currentMatchupPeriod'] = 3
        data['teams'][0]['transactionCounter'] = {
            'acquisitions': season_total, 'matchupAcquisitionTotals': {'1': 2, '2': 7}}
        return data
    client.get_league = league
    result = live_shaped_swap(client, {**LIVE_CALENDAR, 'matchup_id': 3})
    assert result['status'] == 'preview' and not client.posts
    assert result['acquisitions']['verified'] is verified
    assert result['acquisitions']['used'] == (0 if verified else None)
    if verified:
        assert 'season totals reconcile' in result['acquisitions']['counter_basis']


def test_radar_scaled_output_unchanged():
    from courtside.radar import acquisition_rules
    client = live_shaped_client()
    league = client.get_league([])
    with SQLiteStoreForTest() as store:
        rules = acquisition_rules(store, {"id": "test", "season": 2027}, league,
                                  league["teams"][0], LIVE_CALENDAR)
    assert rules == {"version": 2, "cap": 7, "standard_week_cap": 7.0,
        "scaled_by_matchup_days": True, "per_scoring_day_rate": 1.0,
        "used_matchup": 5, "counter_verified": True, "counter_basis": "ESPN current matchup key", "remaining_matchup": 2,
        "source": "ESPN rate 1/game day × 7 game days (2026-10-26–2026-11-01, 7 days)",
        "last_verified": None, "waiver_hours": None, "season_acquisitions": None}


def test_unprotected_mccain_preview_never_submits():
    from courtside.roster_policy import POLICY as defaults
    client = FakeClient()
    client.roster = {1: "Mikel Brown Jr.", 4683778: "Jared McCain"}
    with SQLiteStoreForTest() as store:
        result = run_swap(client, ACCOUNT, defaults, store=store,
                          add_id=5, add_name="Free Agent", drop_id=4683778,
                          drop_name="Jared McCain", lock=OPEN)
    assert result["status"] == "preview"
    assert client.posts == [] and 4683778 in client.roster


def test_before_submit_runs_after_revalidation_and_aborts_unsubmitted():
    client = FakeClient()
    seen = []
    def check(plan, league):
        seen.append((plan["acquisitions"]["used"], len(client.posts), league["scoringPeriodId"]))
        raise SwapRefused("kill switch")
    with SQLiteStoreForTest() as store:
        with pytest.raises(SwapRefused, match="kill switch"):
            run_swap(client, ACCOUNT, POLICY, add_id=5, add_name="Free Agent", drop_id=1,
                     drop_name="Mikel Brown Jr.", lock=OPEN, apply=True, store=store, before_submit=check)
        assert seen == [(0, 0, 12)] and client.posts == [] and store.list_swaps(None) == []
        # Previews never call it; it only guards a submission.
        run_swap(client, ACCOUNT, POLICY, add_id=5, add_name="Free Agent", drop_id=1,
                 drop_name="Mikel Brown Jr.", lock=OPEN, store=store, before_submit=check)
        assert len(seen) == 1


def test_one_submission_in_flight_across_manual_and_autopilot_callers():
    from espn.roster_swap import TransactionBusy, transaction_lock
    client = FakeClient()
    with transaction_lock():
        with pytest.raises(TransactionBusy, match="in flight"):
            swap(client, apply=True)
        assert swap(client)["status"] == "preview"  # Previews never take the lock.
    assert client.posts == []
    assert swap(client, apply=True)["status"] == "ok" and len(client.posts) == 1


@pytest.mark.parametrize("payload", [{}, {"error": "x"}, {"events": None},
                                     {"events": [{"id": "1", "date": "2026-11-03T23:00Z"}]},
                                     {"events": [{"date": "2026-11-03T23:00Z",
                                                  "competitions": [{"competitors": [{"id": "1"}]}]}]}])
def test_strict_scoreboard_rejects_unverified_shapes(monkeypatch, payload):
    from datetime import date
    from courtside import today
    from espn.espn_client import EspnError
    monkeypatch.setattr(today, "public_json", lambda *a, **k: payload)
    with pytest.raises(EspnError):
        today.fetch_games(date(2026, 11, 3), strict=True)


def test_strict_scoreboard_accepts_a_real_empty_day(monkeypatch):
    from datetime import date
    from courtside import today
    monkeypatch.setattr(today, "public_json", lambda *a, **k: {"events": []})
    assert today.fetch_games(date(2026, 11, 3), strict=True) == {}


LOCKED = {"state": "locked", "date": "2026-11-05", "deadline": "2026-11-06T00:00:00+00:00"}
# 5:30 PM PT on the lock's date.
NOW = datetime(2026, 11, 6, 1, 30, tzinfo=timezone.utc)
CALENDAR = {"season": 2027, "matchup_id": 1, "matchup_start": "2026-11-02", "through": "2026-11-08",
            "matchup_start_revision": 2, "matchup_start_source": "own_matchup_scores"}


class NextDayClient(FakeClient):
    """ESPN's observed after-lock behavior: the move lands in the next period's roster only."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.tomorrow, self.reads = dict(self.roster), []

    def get_league(self, views, scoring_period_id=None):
        self.reads.append(scoring_period_id)
        league = super().get_league(views)
        league["seasonId"] = 2027
        if scoring_period_id == 13:
            league["teams"][0]["roster"]["entries"] = [
                {"playerId": pid, "playerPoolEntry": {"player": {"fullName": name}}} for pid, name in self.tomorrow.items()]
        return league

    def post_free_agent_swap(self, *args):
        self.posts.append(args)
        if self.apply_write:
            self.tomorrow.pop(args[-1])
            self.tomorrow[args[-2]] = "Free Agent"
        return {"status": "EXECUTED"}


def next_day_swap(client, calendar=CALENDAR, **overrides):
    values = {"add_id": 5, "add_name": "Free Agent", "drop_id": 1, "drop_name": "Mikel Brown Jr.",
              "lock": LOCKED, "next_day": True, "now": NOW}
    with SQLiteStoreForTest() as store:
        store.set_preference("simulation:a", calendar)
        result = run_swap(client, {**ACCOUNT, "id": "a"}, POLICY, store=store, **{**values, **overrides})
        return result, store.list_swaps("a")


def test_next_day_preview_states_the_effective_date_and_that_today_still_counts():
    client = NextDayClient()
    result, events = next_day_swap(client)
    assert result["status"] == "preview" and client.posts == [] and events == []
    effective = result["effective"]
    assert effective["scoring_period_id"] == 13 and effective["date"] == "2026-11-06" and effective["refused"] is None
    assert "games today still count" in effective["note"] and "not yet tried" in effective["note"]


def test_next_day_apply_sends_the_current_period_and_confirms_on_the_next():
    client = NextDayClient()
    result, events = next_day_swap(client, apply=True)
    assert client.posts == [(SWID, 3, 12, 5, 1)]
    assert client.reads[-2:] == [13, 12]
    assert result["status"] == "ok" and result["roster_confirmed"] is True
    assert result["effective"]["today_unchanged"] is True
    assert [e["status"] for e in events] == ["submitting", "ok"]
    assert events[-1]["effective"]["scoring_period_id"] == 13 and events[-1]["effective"]["today_unchanged"] is True


def test_next_day_reports_a_next_period_roster_that_did_not_change():
    result, events = next_day_swap(NextDayClient(apply_write=False), apply=True)
    assert result["status"] == "verify_mismatch" and events[-1]["status"] == "verify_mismatch"


@pytest.mark.parametrize("lock, calendar, message", [
    (OPEN, CALENDAR, "lock is open"),
    ({**LOCKED, "date": None}, CALENDAR, "lock date is unverified"),
    (LOCKED, {**CALENDAR, "through": "2026-11-05"}, "starts another matchup"),
    (LOCKED, {**CALENDAR, "matchup_start_revision": 1}, "last day is unverified"),
])
def test_next_day_apply_refuses_without_a_closed_lock_or_a_next_day_in_this_matchup(lock, calendar, message):
    client = NextDayClient()
    preview, _ = next_day_swap(client, calendar=calendar, lock=lock)
    assert message in preview["effective"]["refused"]
    with pytest.raises(SwapRefused, match=message):
        next_day_swap(client, calendar=calendar, lock=lock, apply=True)
    assert client.posts == []


def test_a_next_day_drop_alone_crosses_into_the_next_matchup_but_an_add_does_not():
    over = {**CALENDAR, "through": "2026-11-05"}
    preview, _ = next_day_swap(NextDayClient(), calendar=over, add_id=None, add_name=None)
    assert preview["effective"]["refused"] is None                  # A drop uses no acquisition.
    preview, _ = next_day_swap(NextDayClient(), calendar=over)
    assert "starts another matchup" in preview["effective"]["refused"]  # No readable counter for the next matchup.
    unknown, _ = next_day_swap(NextDayClient(), calendar={**CALENDAR, "matchup_start_revision": 1},
                               add_id=None, add_name=None)
    assert "last day is unverified" in unknown["effective"]["refused"]   # An unknown calendar still refuses.


class BoundaryClient(NextDayClient):
    """Next day is matchup 2; ESPN's counter for it is `nxt` (None: key absent, season totals reconcile)."""

    def __init__(self, nxt=None, **kwargs):
        super().__init__(**kwargs)
        self.nxt = nxt

    def get_league(self, views, scoring_period_id=None):
        league = super().get_league(views, scoring_period_id)
        totals = {"1": 4} if self.nxt is None else {"1": 4, "2": self.nxt}
        league["teams"][0]["transactionCounter"] = {"matchupAcquisitionTotals": totals,
                                                    "acquisitions": sum(totals.values())}
        return league


def test_a_next_day_add_crosses_into_a_next_matchup_with_room_and_refuses_one_without():
    over = {**CALENDAR, "through": "2026-11-05"}
    client = BoundaryClient()
    preview, _ = next_day_swap(client, calendar=over)
    assert preview["effective"]["refused"] is None
    assert preview["effective"]["next_matchup"] == {"matchup": 2, "used": 0, "cap": 7, "room": True,
                                                    "basis": "inferred zero: matchup key absent, season totals reconcile"}
    result, _ = next_day_swap(client, calendar=over, apply=True)
    assert client.posts == [(SWID, 3, 12, 5, 1)] and result["status"] == "ok"
    full = BoundaryClient(nxt=7)
    with pytest.raises(SwapRefused, match="limit is used up"):
        next_day_swap(full, calendar=over, apply=True)
    assert full.posts == []


def test_same_day_mode_still_refuses_after_the_lock_and_points_to_next_day():
    client = NextDayClient()
    with pytest.raises(SwapRefused, match="roster lock is locked; transaction refused; after the lock, preview with --next-day"):
        swap(client, lock=LOCKED, apply=True)
    assert client.posts == [] and "effective" not in swap(client, lock=LOCKED)


class ImmediateClient(NextDayClient):
    """ESPN applying the move today as well: the next-day contract is broken."""

    def post_free_agent_swap(self, *args):
        result = super().post_free_agent_swap(*args)
        self.roster.pop(args[-1])
        self.roster[args[-2]] = "Free Agent"
        return result


def test_next_day_apply_that_also_changes_today_is_a_mismatch():
    result, events = next_day_swap(ImmediateClient(), apply=True)
    assert result["roster_confirmed"] is True and result["effective"]["today_unchanged"] is False
    assert result["status"] == "verify_mismatch" and events[-1]["status"] == "verify_mismatch"


def test_next_day_refuses_when_the_lock_was_read_before_pacific_midnight():
    client = NextDayClient()
    after_midnight = datetime(2026, 11, 6, 8, 5, tzinfo=timezone.utc)
    preview, _ = next_day_swap(client, now=after_midnight)
    assert "disagree" in preview["effective"]["refused"]
    with pytest.raises(SwapRefused, match="disagree"):
        next_day_swap(client, now=after_midnight, apply=True)
    assert client.posts == []


def test_next_day_refuses_when_the_period_is_dated_another_day():
    class Dated(NextDayClient):
        def get_league(self, views, scoring_period_id=None):
            league = super().get_league(views, scoring_period_id)
            # 7 PM ET on Nov 6: period 12 is Friday's, not the locked Thursday.
            league["proGamesByScoringPeriod"] = {"12": [{"date": 1794009600000}]}
            return league
    client = Dated()
    with pytest.raises(SwapRefused, match="disagree"):
        next_day_swap(client, apply=True)
    assert client.posts == []
