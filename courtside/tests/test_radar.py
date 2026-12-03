from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
import json
import pytest

from courtside.market import player_card, swap_scenarios, future_watch
from courtside.radar import acquisition_rules, collect, history, init_radar, manager_stats, normalize, save_events
from courtside.storage import SQLiteStore
from espn.espn_client import EspnClient

NOW = datetime(2026, 10, 21, 12, tzinfo=timezone.utc)
ACCOUNT = {"id": "ours", "season": 2027, "swid": "owner"}
SETTINGS = {"settings": {"rosterSettings": {"lineupSlotCounts": {"0": 1, "12": 3, "13": 1}}}}


def card(pid, value=20, **changes):
    return {"id": pid, "name": f"P{pid}", "projection": value, "team": 1, "position": 1,
            "eligible": [0, 12], "injury": "ACTIVE", "droppable": True, "slot": 12,
            "lineup_locked": False, "roster_locked": False, "status": "FREEAGENT", "on_team": 0, **changes}


def slates():
    return [{"date": "2026-10-21", "games": {t: {"state": "pre", "start": (NOW+timedelta(hours=8)).isoformat()} for t in (1, 2)}}]


def test_swap_counts_displaced_points_and_congestion_not_raw_games():
    roster = [card(1, 40, slot=0), card(2, 20)]
    result = swap_scenarios(roster, [card(3, 25)], slates(), SETTINGS, NOW)
    best = result["candidates"][0]
    assert best["gain"] == 0 and best["added_starts"] == 0
    result = swap_scenarios([card(2, 20)], [card(3, 25)], slates(), SETTINGS, NOW)
    best = result["candidates"][0]
    assert best["gain"] == 4.85 and best["displaced_points"] == 19.4 and best["lost_starts"] == 1


def test_protection_injuries_waivers_unknowns_and_cannot_drop_are_not_opportunities():
    drops = [card(99, protected=True), card(1, droppable=False), card(2, injury="OUT"), card(3, roster_locked=True)]
    assert swap_scenarios(drops, [card(4, 50)], slates(), SETTINGS, NOW)["candidates"] == []
    for unavailable in [card(4, 50, status="WAIVERS"), card(4, 50, injury="DAY_TO_DAY"),
                        card(4, 50, on_team=2), card(4, 50, projection=None)]:
        assert swap_scenarios([card(1)], [unavailable], slates(), SETTINGS, NOW)["candidates"] == []
    result = swap_scenarios([card(1, projection=None)], [card(4, 50)], slates(), SETTINGS, NOW)
    assert result["missing_projections"] == ["P1"] and result["candidates"] == []


def test_future_watch_prices_net_gain_without_promising_ir_capacity_or_waiver_access():
    roster = [card(1, 20, roster_locked=True), card(99, 15, protected=True), card(2, 40, slot=13, injury='OUT')]
    pool = [card(3, 25, roster_locked=True), card(4, 90, status='WAIVERS')]
    days = slates() + [dict(slates()[0], date='2026-10-22')]
    full = deepcopy(SETTINGS); full['settings']['rosterSettings']['lineupSlotCounts']['12'] = 1
    result = future_watch(roster, pool, days, full, NOW, '2026-10-22')
    best = result['candidates'][0]
    assert (best['add']['id'], best['drop']['id'], best['gain']) == (3, 1, 4.85)
    assert result['baseline']['points'] == 19.4 and best['displaced_points'] == 19.4
    assert best['matchup_gain'] == 4.85
    assert result['conditional_ir'] == ['P2'] and result['executable'] is False
    assert result['from_date'] == result['through'] == '2026-10-22'
    assert roster[0]['roster_locked'] and pool[0]['roster_locked']  # Inputs stay authoritative.
    assert future_watch(roster, pool, days[:1], full, NOW)['candidates'] == []
    days[1] = dict(days[1], games=None)
    missing = future_watch(roster, pool, days, full, NOW)
    assert missing['blocked_reason'] and missing['candidates'] == []


def test_future_watch_checks_no_drop_capacity_before_proposing_a_release():
    days = slates() + [dict(slates()[0], date='2026-10-22')]
    roster = [card(i) for i in range(4)]  # One starter + three bench; IR is empty.
    roster[0] = card(0, injury='OUT', eligible=[0, 12, 13])
    for players in (roster, roster[1:]):
        result = future_watch(players, [card(5, 50)], days, SETTINGS, NOW)
        assert not result['candidates'] and 'may not require dropping' in result['blocked_reason']


def test_locked_starter_reserves_slot_and_position_caps_are_enforced():
    result = swap_scenarios([card(1, 40, slot=0, lineup_locked=True), card(2)], [card(4, 50)], slates(), SETTINGS, NOW)
    assert result["candidates"][0]["gain"] == 0
    started = slates(); started[0]["games"][1]["state"] = "in"
    assert swap_scenarios([card(1)], [card(4, 50)], started, SETTINGS, NOW)["candidates"] == []
    capped = deepcopy(SETTINGS); capped["settings"]["rosterSettings"]["positionLimits"] = {"5": 1}
    assert swap_scenarios([card(1, position=5), card(99, protected=True)], [card(4, 50, position=5)], slates(), capped, NOW)["candidates"][0]["drop"]["id"] == 1


def test_positive_longer_window_can_hurt_this_matchup():
    game = slates()[0]['games'][1]
    days = slates() + [{'date':'2026-10-22', 'games':{1:game}}, {'date':'2026-10-23', 'games':{2:game}}]
    full = deepcopy(SETTINGS); full['settings']['rosterSettings']['lineupSlotCounts']['12'] = 0
    result = future_watch([card(1, 20)], [card(2, 25, team=2)], days, full, NOW, '2026-10-22')
    assert result['candidates'][0]['gain'] == 4.85
    assert result['candidates'][0]['matchup_gain'] == -19.4


def test_out_production_excluded_and_legitimate_ir_does_not_block_swaps():
    result = swap_scenarios([card(1, 40, injury="OUT"), card(2)], [card(4, 30)], slates(), SETTINGS, NOW)
    assert result["baseline"]["points"] == 19.4 and result["candidates"][0]["gain"] == 9.7
    assert result["ir_review"] == []
    assert swap_scenarios([card(1, injury="OUT", eligible=[0, 12, 13])], [], slates(), SETTINGS, NOW)["ir_review"]
    expanded = [card(i) for i in range(5)]
    expanded[0] = card(0, slot=13, injury="OUT")
    blocked = swap_scenarios(expanded, [card(6, 50)], slates(), SETTINGS, NOW)
    assert blocked["blocked_reason"] is None and blocked["candidates"]


def test_short_horizon_cannot_turn_a_core_player_into_a_practical_drop():
    # Core guard has no games here; all fringe players play. A naive optimizer cuts the core.
    roster = [card(1, 40, team=3), card(2, 20), card(3, 21), card(4, 22)]
    settings = deepcopy(SETTINGS); settings["settings"]["rosterSettings"]["lineupSlotCounts"]["0"] = 4
    result = swap_scenarios(roster, [card(5, 25)], slates(), settings, NOW)
    assert result["horizon_trap"]["drop"]["id"] == 1
    assert result["candidates"][0]["drop"]["id"] == 2
    assert result["candidates"][0]["gain"] == 4.85


def test_two_dimension_upgrade_ranks_above_larger_schedule_only_gain():
    days = slates()*3
    days = [deepcopy(d) for d in days]
    days[0]["games"][3] = days[0]["games"][1]
    settings = deepcopy(SETTINGS); settings["settings"]["rosterSettings"]["lineupSlotCounts"]["0"] = 2
    result = swap_scenarios([card(1, 25, team=3), card(2, 20)], [card(3, 22)], days, settings, NOW)
    candidate = result["candidates"][0]
    assert candidate["drop"]["id"] == 2 and candidate["gain"] == 5.82 and candidate["ppg_change"] == 2


def topic(kind=178, **changes):
    return {"id": "event", "date": int(NOW.timestamp()*1000), "messages": [
        {"messageTypeId": kind, "targetId": 7, "to": 2, "from": 12, "for": 1, **changes}]}


def test_activity_maps_lineups_to_for_not_slot_ids_and_archives_without_duplicates():
    store = SQLiteStore(":memory:"); init_radar(store)
    event = normalize(topic(188, to=0), {7: "Player"}, {1: "Us", 2: "Them"})
    assert event["actions"][0]["team_id"] == 1 and event["lineup_only"]
    assert normalize(topic(239), {}, {})["actions"][0]["team_id"] == 1
    assert normalize(topic(244, **{"from": 1}), {}, {2: "Them"})["actions"][0]["to_team"] == "Them"
    save_events(store, ACCOUNT, [event], NOW)
    save_events(store, ACCOUNT, [event], NOW+timedelta(hours=1))
    assert len(history(store, ACCOUNT)) == 1 and history(store, ACCOUNT)[0]["first_seen"] == NOW.isoformat()
    assert history(store, {**ACCOUNT, "season": 2026}) == []
    assert history(store, {**ACCOUNT, "id": "other"}) == []
    stats = manager_stats([event], {1: "Us"}, NOW)[0]
    assert stats["adds"] == 0 and stats["lineup_changes"] == 1
    store.close()


def test_cards_use_current_season_league_projection_not_points_from_one_hot_game():
    entry = {"player": {"id": 1, "fullName": "Player", "stats": [
        {"seasonId": 2026, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": 99},
        {"seasonId": 2027, "statSourceId": 0, "statSplitTypeId": 5, "appliedTotal": 99},
        {"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 0, "appliedAverage": 20}]}}
    assert player_card(entry, 2027)["projection"] == 20


def test_read_endpoints_only_request_activity_and_available_players(monkeypatch):
    client = EspnClient("not-a-cookie", "not-a-cookie", 1, 2027)
    requests = []
    def get(url, headers, what):
        requests.append((url, json.loads(headers["X-Fantasy-Filter"])))
        return {"topics": []} if "communication" in url else {"players": []}
    monkeypatch.setattr(client, "_get", get)
    assert client.get_activity() == client.get_available_players() == []
    assert requests[0][1]["topics"]["filterType"]["value"] == ["ACTIVITY_TRANSACTIONS"]
    assert requests[1][1]["players"]["filterStatus"]["value"] == ["FREEAGENT", "WAIVERS"]


def test_collection_paginates_scopes_and_stores_read_only_assessment(monkeypatch, caplog):
    store = SQLiteStore(":memory:")
    p = {"id": 1, "fullName": "Us Player", "eligibleSlots": [0], "stats": []}
    entry = {"playerId": 1, "lineupSlotId": 0, "playerPoolEntry": {"player": p}}
    base = {**SETTINGS, "status": {"currentMatchupPeriod": 1}, "scoringPeriodId": 2, "teams": [{"id": 1, "name": "Us", "owners": ["owner"], "roster": {"entries": [entry]}}],
            "proGamesByScoringPeriod": {"2": [{"date": int(NOW.timestamp()*1000)}]}}
    class Client:
        calls = []
        def get_league(self, views): return base
        def get_available_players(self, limit=100): return []
        def get_activity(self, offset, limit):
            self.calls.append(offset)
            return [{**topic(targetId=1), "id": str(i)} for i in range(100)] if offset == 0 else []
    c = Client()
    result = collect(store, ACCOUNT, c, now=NOW, games_for_day=lambda day: {})
    assert c.calls == [0, 100] and result["read_only"] and len(history(store, ACCOUNT)) == 100
    assert result["market"]["missing_projections"] == ["Us Player"]
    assert result["coverage"]["pagination_exhausted"]
    from courtside import saved_evidence
    import copy
    assert store.db.execute('SELECT COUNT(*) FROM free_agent_snapshots').fetchone()[0] == 1
    first = copy.deepcopy(result)
    def fail(*args, **kwargs): raise OSError('private details')
    monkeypatch.setattr(saved_evidence, 'append', fail)
    second = collect(store, ACCOUNT, c, now=NOW, games_for_day=lambda day: {})
    assert c.calls == [0, 100, 0]  # The known newest page stops incremental paging.
    # Runtime diagnostics are deliberately wall-clock measurements.
    for value in (first, second):
        if 'pickup_assessment' in value:
            value['pickup_assessment'].pop('runtime_ms', None)
    assert first == second
    assert 'Free-agent snapshot unavailable: OSError' in caplog.text
    assert 'private details' not in caplog.text
    store.close()


def test_collector_failure_preserves_assessment_and_marks_it_stale_without_decrypting(monkeypatch):
    import courtside.radar as radar
    store = SQLiteStore(":memory:")
    store.db.execute("INSERT INTO accounts VALUES(?,?,?,?,?)", ("ours", "Test", 1, 2027, b"invalid encrypted cookie"))
    store.set_preference(radar.key(ACCOUNT), {"market": {"candidates": []}, "as_of": NOW.isoformat()})
    close = store.close
    monkeypatch.setattr(store, "close", lambda: None)
    monkeypatch.setattr(radar, "SQLiteStore", lambda: store)
    def fail(): raise radar.InvalidToken()
    def stop(_): raise RuntimeError("test stop")
    monkeypatch.setattr(radar, "run_once", fail)
    monkeypatch.setattr(radar.time, "sleep", stop)
    with pytest.raises(RuntimeError, match="test stop"):
        radar.worker()
    saved = store.get_preference(radar.key(ACCOUNT))
    assert saved["market"] == {"candidates": []} and saved["as_of"] == NOW.isoformat()
    assert "stale" in saved["error"]
    close()


def test_scaled_acquisition_limit_is_a_matchup_allowance_not_a_daily_cap():
    store = SQLiteStore(":memory:")
    payload = {"status": {"currentMatchupPeriod": 1}, "settings": {"acquisitionSettings": {
        "matchupAcquisitionLimit": 1.0, "matchupLimitPerScoringPeriod": True}}}
    ours = {"transactionCounter": {"acquisitions": 2, "matchupAcquisitionTotals": {"1": 2}}}
    rules = acquisition_rules(store, ACCOUNT, payload, ours)
    assert rules["standard_week_cap"] == 7 and rules["cap"] is None and rules["remaining_matchup"] is None
    store.set_preference("radar_limits:ours:2027", {"matchup_id": 1, "cap": 6, "rate": 1.0, "scaled": True})
    rules = acquisition_rules(store, ACCOUNT, payload, ours)
    assert rules["cap"] == 6 and rules["remaining_matchup"] == 4
    payload["status"]["currentMatchupPeriod"] = 2
    assert acquisition_rules(store, ACCOUNT, payload, ours)["cap"] is None
    assert acquisition_rules(store, {**ACCOUNT, "id": "another"}, payload, ours)["cap"] is None
    store.close()


def test_low_minutes_free_agent_keeps_role_signal_separate_from_shared_mean(monkeypatch):
    from courtside import trade_lenses
    store = SQLiteStore(':memory:')
    def entry(pid):
        return {'playerId': pid, 'lineupSlotId': 12, 'playerPoolEntry': {
            'status': 'FREEAGENT', 'onTeamId': 0, 'player': {
                'id': pid, 'fullName': f'Player {pid}', 'eligibleSlots': [0],
                'droppable': True, 'injuryStatus': 'ACTIVE',
                'stats': [{'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0,
                           'appliedAverage': 30, 'averageStats': {'28': 30}}]}}}
    recent = [{'event_id': str(i), 'minutes': 13, 'fga': 4, 'three_pa': 1,
               'fta': 0, 'dnp': False} for i in range(3)]
    monkeypatch.setattr(trade_lenses, 'cached_history', lambda *args: {1: recent, 2: recent})
    base = {**SETTINGS, 'scoringPeriodId': 2, 'seasonId': 2027,
            'teams': [{'id': 1, 'owners': ['owner'], 'roster': {'entries': [entry(1)]}}],
            'proGamesByScoringPeriod': {'2': [{'date': int(NOW.timestamp()*1000)}]}}
    class Client:
        def get_league(self, views): return base
        def get_available_players(self, limit=100): return [entry(2)]
        def get_activity(self, **kwargs): return []
    result = collect(store, ACCOUNT, Client(), now=NOW, games_for_day=lambda day: {})
    fa = result['available'][0]
    expected = trade_lenses.player_lens(entry(1)['playerPoolEntry']['player'], 2027, recent, [])
    assert fa['projection'] == fa['public_ppg'] == 30
    assert fa['private_ppg'] == expected['private_ppg'] < 30
    assert fa['recent_minutes'] == 13 and fa['public_ppg'] == 30
    assert result['roster_review'][0]['projection'] == fa['projection']
    assert fa['tier'] == 'drop' and result['market']['candidates'] == []
    store.close()


def test_patience_prevents_pickup_release_and_rest_risk_affects_ranking():
    result = swap_scenarios([card(1, 20, patient_hold=True)], [card(2, 50)], slates(), SETTINGS, NOW)
    assert result['candidates'] == []
    result = swap_scenarios([card(1, 20)], [card(2, 50, rest_risk=True), card(3, 30)], slates(), SETTINGS, NOW)
    assert [c['add']['id'] for c in result['candidates']] == [3, 2]
    assert result['candidates'][1]['gain'] == 29.1  # Risk changes rank, never invents a missed game.


def test_fetched_empty_off_day_is_not_a_schedule_failure():
    roster=[card(1,20),card(99,15,protected=True),card(2,40,slot=13,injury='OUT')]
    full=deepcopy(SETTINGS);full['settings']['rosterSettings']['lineupSlotCounts']['12']=1
    days=slates()+[{'date':'2026-10-22','games':{}}]
    result=future_watch(roster,[card(3,25)],days,full,NOW)
    assert result['blocked_reason'] is None
    assert result['baseline']['points']==0
    days[1]['schedule_error']=True
    assert future_watch(roster,[card(3,25)],days,full,NOW)['blocked_reason']


def test_display_market_and_full_minutes_history_use_real_collector_shapes():
    from courtside.radar import enrich_display
    player = {'id': 1, 'fullName': 'Player', 'stats': [{'seasonId':2027,'statSourceId':1,'statSplitTypeId':0,'appliedAverage':20}]}
    free = {'id':2,'fullName':'Free','stats':[{'seasonId':2027,'statSourceId':1,'statSplitTypeId':0,'appliedAverage':18}]}
    payload = {'seasonId':2027,'teams':[{'id':1,'roster':{'entries':[{'playerId':1,'playerPoolEntry':{'player':player}}]}}]}
    cards = [{'id':1},{'id':2}]
    history = {pid:[{'tipoff':NOW.isoformat(),'observed_at':NOW.isoformat(),'minutes':24+i} for i in range(6)] for pid in (1,2)}
    enrich_display(cards, payload, [{'player':free,'onTeamId':0,'status':'FREEAGENT'}], history, 2027, [])
    assert cards[0]['perceived_ppg'] == 20
    assert cards[1]['perceived_ppg'] == 18
    assert len(cards[0]['minutes_history']) == len(cards[1]['minutes_history']) == 6
    assert cards[0]['recent_games'] == 3  # The model's three-game window is unchanged.


def test_incremental_activity_does_not_repage_capped_history_or_invent_coverage():
    from courtside.radar import activity_pages
    class Client:
        def __init__(self): self.offsets = []
        def get_activity(self, *, offset, limit):
            self.offsets.append(offset)
            return [{'id': str(i)} for i in range(offset, offset+limit)]
    client = Client()
    topics, exhausted = activity_pages(client, set(), full_sync=True, previous_complete=False)
    assert len(topics) == 1000 and exhausted is False
    client.offsets.clear()
    topics, exhausted = activity_pages(client, {str(i) for i in range(1000)},
                                        full_sync=False, previous_complete=False)
    assert client.offsets == [0] and len(topics) == 100 and exhausted is False
    client.offsets.clear()
    activity_pages(client, {str(i) for i in range(1000)}, full_sync=True, previous_complete=False)
    assert client.offsets == list(range(0, 1000, 100))  # Daily resync still runs.


def test_unknown_activity_targets_are_named_through_the_league_route():
    store = SQLiteStore(":memory:")
    p = {"id": 1, "fullName": "Us Player", "eligibleSlots": [0], "stats": []}
    entry = {"playerId": 1, "lineupSlotId": 0, "playerPoolEntry": {"player": p}}
    base = {**SETTINGS, "status": {"currentMatchupPeriod": 1}, "scoringPeriodId": 2, "teams": [{"id": 1, "name": "Us", "owners": ["owner"], "roster": {"entries": [entry]}}],
            "proGamesByScoringPeriod": {"2": [{"date": int(NOW.timestamp()*1000)}]}}
    class Client:
        filters = []
        def get_league(self, views): return base
        def get_available_players(self, limit=100): return []
        def get_activity(self, offset, limit): return [topic(targetId=9)] if offset == 0 else []
        def _fetch_league_players(self, players_filter):
            self.filters.append(players_filter)
            return [{"id": 9, "player": {"id": 9, "fullName": "Elsewhere Guy", "defaultPositionId": 3}}]
    c = Client()
    collect(store, ACCOUNT, c, now=NOW, games_for_day=lambda day: {})
    assert c.filters == [{"players": {"filterIds": {"value": [9]}}}]
    assert "Elsewhere Guy" in json.dumps(history(store, ACCOUNT))
    store.close()


def test_activity_names_are_batched_and_a_failed_batch_keeps_the_capture(caplog):
    from courtside.radar import player_names
    class Client:
        seen = []
        def _fetch_league_players(self, players_filter):
            ids = players_filter["players"]["filterIds"]["value"]
            self.seen.append(len(ids))
            if ids[0] == 50:
                raise RuntimeError("Decoded response exceeds size limit")
            return [{"id": i, "player": {"id": i, "fullName": f"P{i}"}} for i in ids]
    names = player_names(Client(), list(range(120)))
    assert Client.seen == [50, 50, 20] and [p["id"] for p in names] == list(range(50)) + list(range(100, 120))
    assert "Activity name lookup failed for 50 ids: RuntimeError" in caplog.text


def test_failed_name_lookup_keeps_names_and_positions_saved_earlier():
    store = SQLiteStore(":memory:")
    p = {"id": 1, "fullName": "Us Player", "eligibleSlots": [0], "stats": []}
    entry = {"playerId": 1, "lineupSlotId": 0, "playerPoolEntry": {"player": p}}
    base = {**SETTINGS, "status": {"currentMatchupPeriod": 1}, "scoringPeriodId": 2, "teams": [{"id": 1, "name": "Us", "owners": ["owner"], "roster": {"entries": [entry]}}],
            "proGamesByScoringPeriod": {"2": [{"date": int(NOW.timestamp()*1000)}]}}
    class Client:
        fail = False
        def get_league(self, views): return base
        def get_available_players(self, limit=100): return []
        def get_activity(self, offset, limit): return [topic(targetId=9)] if offset == 0 else []
        def _fetch_league_players(self, players_filter):
            if self.fail:
                raise RuntimeError("size limit")
            return [{"id": 9, "player": {"id": 9, "fullName": "Elsewhere Guy", "defaultPositionId": 3}}]
    c = Client()
    collect(store, ACCOUNT, c, now=NOW, games_for_day=lambda day: {})
    store.set_preference(f"activity_sync:{ACCOUNT['id']}:{ACCOUNT['season']}", {})  # Force a full resync.
    c.fail = True
    collect(store, ACCOUNT, c, now=NOW, games_for_day=lambda day: {})
    action = [a for e in history(store, ACCOUNT) for a in e["actions"] if a["player_id"] == 9][0]
    assert action["player"] == "Elsewhere Guy" and action["position"] == 3
    store.close()


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_broad_pool_keeps_ownership_leaders_and_recent_deep_reserves_in_one_read():
    from courtside.radar import available_pool
    def entry(pid, minutes=None, source=0, year=2027):
        return {'player': {'id': pid, 'proTeamId': 9, 'stats': [] if minutes is None else [
            {'seasonId': year, 'statSourceId': source, 'statSplitTypeId': 1,
             'averageStats': {'28': minutes}}]}}
    class Client:
        calls = []
        def get_available_players(self, limit):
            self.calls.append(limit)
            return [entry(i) for i in range(100)] + [entry(100, 5), entry(101, 4.9),
                entry(102, 20, source=1), entry(103, 30, year=2026)]
    client = Client()
    assert [e['player']['id'] for e in available_pool(client, 2027)] == list(range(101))
    assert client.calls == [1000]


@pytest.mark.parametrize('pickup_minutes', [0.2, 11])
def test_saved_capture_stays_fresh_for_out_starter_however_slow_the_pickup_ranking(monkeypatch, pickup_minutes):
    """2026-11-18: radar ran 8-18 minutes and slept 15 more, so out-starter found its snapshot over
    30 minutes old and bench audit paged "lineup coverage stale". The capture saves first (half a minute
    in) and the cadence counts from each run's start; the ranking itself stops at its 10-minute budget."""
    import courtside.radar as radar
    from courtside import jobs, out_starter, read_cadence
    clock, saves = [0.0], []
    def run_once():
        start = clock[0]
        clock[0] += 30
        saves.append((clock[0], start))  # (saved at, as_of)
        clock[0] += pickup_minutes * 60
    def sleep(seconds):
        if len(saves) >= 12:
            raise RuntimeError('test stop')
        clock[0] += seconds
    monkeypatch.setattr(radar, 'run_once', run_once)
    monkeypatch.setattr(radar.time, 'monotonic', lambda: clock[0])
    monkeypatch.setattr(radar.time, 'sleep', sleep)
    monkeypatch.setattr(radar, 'jittered', lambda seconds: seconds * 1.2)  # The longest jitter.
    monkeypatch.setattr(read_cadence, 'refresh_seconds', lambda: 3600)
    monkeypatch.setattr(jobs, 'next_run', lambda *args: None)
    with pytest.raises(RuntimeError, match='test stop'):
        radar.worker()
    # Oldest snapshot out-starter can read: the previous capture's as_of, just before the next save.
    oldest = max(saved - previous_as_of for (_, previous_as_of), (saved, _) in zip(saves, saves[1:]))
    assert pickup_minutes * 60 <= radar.PICKUP_BUDGET_SECONDS + 60
    assert oldest < out_starter.STALE_AFTER.total_seconds() - 5 * 60
