import json
import shutil
import subprocess
import time
from pathlib import Path

import pytest
from courtside.simulation import remaining_fraction, simulate, save, performance_day
from datetime import date, datetime, timedelta, timezone
from copy import deepcopy

from courtside import simulation
from courtside.storage import SQLiteStore
from espn.espn_client import EspnAuthError


def test_started_games_only_contribute_remaining_clock():
    assert remaining_fraction({'state':'post'}) == 0
    assert remaining_fraction({'state':'pre'}) == 1
    assert remaining_fraction({'state':'in','detail':'6:00 - 3rd'}) == .375
    assert remaining_fraction({'state':'in','detail':'44.0 - 4th'}) == pytest.approx(44/2880)
    assert remaining_fraction({'state':'in','detail':'End of 1st'}) == .75
    assert remaining_fraction({'state':'in','detail':'End of 3rd Quarter'}) == .25
    assert remaining_fraction({'state':'in','detail':'2:30 - OT'}) == pytest.approx(2.5/48)
    assert remaining_fraction({'state':'in','detail':'1:00 - 2OT'}) == pytest.approx(1/48)
    assert remaining_fraction({'state':'in','detail':'End of OT'}) == 0
    assert remaining_fraction({'state':'in','detail':'44.8 - OT'}) == pytest.approx(44.8/2880)
    assert remaining_fraction({'state':'in','detail':'0.0 - 2OT'}) == 0
    with pytest.raises(ValueError):
        remaining_fraction({'state':'in','detail':'Delayed'})


def test_scores_already_earned_determine_finished_matchup():
    days = [{'players':[[],[]]}]
    assert simulate(days, [374,370], trials=100)['by_day'] == [100]
    assert simulate(days, [370,374], trials=100)['by_day'] == [0]


def test_same_day_replaces_point_and_new_matchup_resets_history():
    class Store:
        data = {}
        def get_preference(self, key, default): return self.data.get(key, default)
        def set_preference(self, key, value): self.data[key] = value
    store = Store()
    def snapshot(day, chance, matchup=1):
        return {'date':day,'captured_at':day,'matchup_id':matchup,'days':[{'chance':chance}]}
    save(store, 'a', snapshot('2026-10-22', 70))
    assert len(save(store, 'a', snapshot('2026-10-22', 65))['history']) == 1
    result = save(store, 'a', snapshot('2026-10-23', 75))
    assert [r['chance'] for r in result['history']] == [65,75]
    assert len(save(store, 'a', snapshot('2026-10-26', 50, 2))['history']) == 1


def test_pregame_benchmark_is_frozen_and_started_days_not_backfilled():
    class Store:
        data = {}
        def get_preference(self, key, default): return self.data.get(key, default)
        def set_preference(self, key, value): self.data[key] = value
    store = Store()
    def result(expected, pregame, actual, captured='now'):
        return {'date':'2026-10-22','captured_at':captured,'matchup_id':1,
                'days':[{'date':'2026-10-23','chance':70,'expected':expected,'pregame':pregame}],
                'performance':[{'date':'2026-10-23','actual':actual}]}
    first = save(store, 'a', result([100,90], True, [None,None]))
    assert first['performance'][0]['baseline'] == [100,90]
    assert first['performance'][0]['baseline_captured_at'] == 'now'
    later = save(store, 'a', result([200,180], False, [110,80], 'later'))
    assert later['performance'][0]['baseline'] == [100,90]
    assert later['performance'][0]['baseline_captured_at'] == first['captured_at']
    assert later['performance'][0]['delta'] == [10,-10]
    no_baseline = save(Store(), 'b', result([200,180], False, [110,80]))
    assert no_baseline['performance'][0]['baseline'] is None
    assert no_baseline['performance'][0]['baseline_captured_at'] is None
    assert no_baseline['performance'][0]['delta'] is None


def test_historical_comparison_uses_that_days_starters_and_preserves_negative_scores():
    def entry(pid, slot, expected, actual):
        return {'playerId': pid, 'lineupSlotId': slot, 'playerPoolEntry': {'player': {
            'id': pid, 'fullName': str(pid), 'proTeamId': 9, 'injuryStatus': 'OUT',
            'stats': [{'seasonId':2027, 'statSourceId':1, 'statSplitTypeId':0, 'appliedAverage':expected},
                      {'seasonId':2027, 'statSourceId':0, 'statSplitTypeId':5, 'scoringPeriodId':2, 'appliedTotal':actual}]}}}
    payload = {'seasonId':2027, 'teams':[
        {'id':3, 'roster':{'entries':[entry(1, 0, 20, -2), entry(2, 12, 50, 60)]}},
        {'id':10, 'roster':{'entries':[entry(3, 11, 30, 40)]}}]}
    result = performance_day(payload, [3,10], 2, date(2026,10,21), {9:{}}, [-2,40], 'final')
    assert result['average'] == [20,30]
    assert result['games'] == [1,1]
    row = result['players'][0][0]
    assert (row['id'], row['expected'], row['actual']) == (1, 20, -2)
    assert row['box']['pts'] is None  # Missing raw stats are not fabricated zeroes.
    raw = payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['stats'][1]
    raw['stats'] = {'0':0, '28':12, '3':2, '11':3, '13':0, '14':4, '6':None}
    measured = performance_day(payload, [3,10], 2, date(2026,10,21), {9:{}}, [-2,40], 'final')
    box = measured['players'][0][0]['box']
    assert (box['pts'], box['min'], box['ast'], box['to'], box['fgm'], box['fga']) == (0,12,2,3,0,4)
    assert box['reb'] is None
    # Future scenarios must use their planned starters, not the saved bench assignment.
    planned = performance_day(payload, [3,10], 2, date(2026,10,21), {9:{}}, [None,None], 'projected', [{2},{3}])
    assert planned['average'] == [50,30]
    payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['stats'] = []
    missing = performance_day(payload, [3,10], 2, date(2026,10,21), {9:{}}, [0,40], 'final')
    assert missing['average'][0] is None
    assert missing['players'][0][0]['actual'] is None
    no_schedule = performance_day(payload, [3,10], 2, date(2026,10,21), {}, [0,40], 'final')
    assert no_schedule['average'] == [None,None]
    payload['teams'][1]['roster']['entries'] = []
    no_roster = performance_day(payload, [3,10], 2, date(2026,10,21), {9:{}}, [0,40], 'final')
    assert no_roster['average'][1] is None
    # A complete schedule and roster with a genuine off day is a known zero.
    off_day = performance_day(payload, [3,10], 2, date(2026,10,21), {10:{}}, [0,40], 'final')
    assert off_day['average'][0] == 0


def test_prediction_refreshes_before_tipoff_then_freezes_with_player_baselines():
    class Store:
        def __init__(self): self.data = {}
        def get_preference(self, key, default): return self.data.get(key, default)
        def set_preference(self, key, value): self.data[key] = value
    store = Store()
    def snapshot(expected, pregame):
        return {'date':'2026-10-22','captured_at':'now','matchup_id':1,
                'days':[{'date':'2026-10-23','chance':70,'ours':1000,'theirs':900,
                         'expected':[expected,90],'pregame':pregame}],
                'performance':[{'date':'2026-10-23','actual':[110,80],
                                'players':[[{'id':1,'expected':expected}],[{'id':2,'expected':90}]]}]}
    save(store, 'a', snapshot(100, True))
    refreshed = save(store, 'a', snapshot(120, True))
    assert refreshed['performance'][0]['baseline'] == [120,90]
    frozen = save(store, 'a', snapshot(150, False))
    assert frozen['performance'][0]['baseline'] == [120,90]
    assert frozen['performance'][0]['players'][0][0]['pregame_expected'] == 120
    assert frozen['history'][0]['projected_totals'] == [1000,900]


@pytest.fixture
def forecast_setup(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    def no_network(*args, **kwargs): pytest.fail('Forecast tests must not access the network')
    monkeypatch.setattr('urllib.request.urlopen', no_network)
    account = {'id':'test', 'season':2027, 'league_id':1, 'swid':'owner', 'espn_s2':'fixture'}
    store = SQLiteStore(); store.save_account(account); store.close()
    def entry(pid, name, value, slot=0, injury='ACTIVE'):
        return {'playerId':pid, 'lineupSlotId':slot, 'playerPoolEntry':{'player':{
            'id':pid, 'fullName':name, 'proTeamId':5, 'injuryStatus':injury,
            'eligibleSlots':[0,12], 'stats':[{'seasonId':2027, 'statSourceId':1,
            'statSplitTypeId':0, 'appliedAverage':value}]}}}
    base = {'seasonId':2027, 'scoringPeriodId':4, 'status':{'currentMatchupPeriod':1,'firstScoringPeriod':1},
        'proGamesByScoringPeriod':{'4':[{'date':1792796400000}]},
        'settings':{'scheduleSettings':{'matchupPeriods':{'1':[4,5,6]}},
                    'rosterSettings':{'lineupSlotCounts':{'0':1,'12':3,'13':1}},
                    'scoringSettings':{'scoringItems':[{'statId':0,'points':1}]}},
        'teams':[{'id':3,'name':'Us','owners':['owner'],'roster':{'entries':[
                    entry(1,'Anfernee Simons',20),entry(9,'Brandin Podziemski',99,13,'DAY_TO_DAY')]}},
                 {'id':10,'name':'Them','roster':{'entries':[entry(4,'Opponent Player',10)]}}],
        'schedule':[{'matchupPeriodId':1,'home':{'teamId':3,'totalPoints':372,'pointsByScoringPeriod':{'3':-2,'4':0}},
                     'away':{'teamId':10,'totalPoints':384,'pointsByScoringPeriod':{'3':20,'4':0}}}]}
    historical = deepcopy(base)
    historical['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['stats'].append(
        {'seasonId':2027,'statSourceId':0,'statSplitTypeId':5,'scoringPeriodId':3,'appliedTotal':-2})
    class Client:
        fail = False
        wrong_period = False
        def __init__(self): self.calls = []
        def get_league(self, views, scoring_period_id=None):
            self.calls.append(scoring_period_id)
            if self.fail: raise EspnAuthError('fixture auth failure')
            p = deepcopy(historical if scoring_period_id == 3 else base)
            if scoring_period_id == 3:
                p['teams'].extend(deepcopy(t) for t in base['teams'] if t['id'] not in {v['id'] for v in p['teams']})
            p['scoringPeriodId'] = 4 if self.wrong_period else scoring_period_id or base['scoringPeriodId']
            return p
    client = Client()
    monkeypatch.setattr(simulation,'EspnClient',lambda *args:client)
    now = datetime(2026,10,23,15,tzinfo=timezone.utc)
    def games(day):
        return {5:{'start':day.isoformat()+'T23:00:00Z','state':'post' if day<date(2026,10,23) else 'pre'}}
    real_capture = simulation.capture
    def capture(**kwargs): return real_capture(**{'now':now, 'games_for_day':games, **kwargs})
    monkeypatch.setattr(simulation,'capture',capture)
    return base,client,entry,now,games,capture


def test_recapture_uses_new_roster_and_future_slots_without_rewriting_history(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    before = capture()
    base['teams'][0]['roster']['entries'][0] = entry(2,'Egor Demin',30)
    after = capture()
    assert all([p['name'] for p in day['players'][0]] == ['Egor Demin'] for day in after['days'])
    assert after['days'][-1]['ours']-before['days'][-1]['ours'] == 29
    assert after['scores'] == before['scores'] == [372,384]
    assert after['performance'][0]['players'][0][0]['name'] == 'Anfernee Simons'
    assert after['performance'][0]['players'][0][0]['actual'] == -2
    assert all('Brandin Podziemski' not in [p['name'] for p in day['players'][0]] for day in after['days'])
    base['teams'][1]['roster']['entries'][0] = entry(5,'New Opponent',35)
    assert capture()['days'][-1]['theirs']-after['days'][-1]['theirs'] == 73
    base['teams'][0]['roster']['entries'][0]['lineupSlotId'] = 12
    benched = capture()
    assert benched['days'][0]['players'][0] == []
    assert benched['days'][1]['players'][0][0]['name'] == 'Egor Demin'
    base['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['injuryStatus'] = 'OUT'
    assert all(day['players'][0] == [] for day in capture()['days'])


def test_refresh_failures_retain_snapshot_mark_stale_and_recover(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    assert simulation.run_once(now=now) is not None
    store = SQLiteStore()
    original = simulation.report(store,now=now)
    assert original['stale'] is False
    client.fail = True
    assert simulation.run_once(now=now) is None
    failed = simulation.report(store,now=now)
    assert failed['stale'] and failed['error']
    assert failed['days'] == original['days']
    assert failed['refresh']['last_success'] == original['captured_at']
    client.fail = False
    assert simulation.run_once(now=now) is not None
    assert simulation.report(store,now=now)['error'] is None
    assert simulation.report(store,now=now+timedelta(minutes=16))['stale']
    # An hourly pre-game cadence stays fresh until its scheduled refresh is overdue.
    store.set_preference('job:simulation', {'next_run': (now+timedelta(minutes=60)).isoformat()})
    assert simulation.report(store,now=now+timedelta(minutes=45))['stale'] is False
    assert simulation.report(store,now=now+timedelta(minutes=66))['stale']
    client.wrong_period = True
    assert simulation.run_once(now=now) is None
    assert simulation.report(store,now=now)['days'] == original['days']
    assert simulation.report(store,now=now)['refresh']['reason'].startswith('ValueError: ESPN returned the wrong')
    store.close()


def test_unexpected_refresh_error_is_recorded_without_stopping(forecast_setup, monkeypatch):
    monkeypatch.setattr(simulation, 'capture', lambda **kwargs: 1/0)
    assert simulation.run_once() is None
    store = SQLiteStore()
    refresh = simulation.report(store)['refresh']
    assert refresh['error'] and refresh['reason'] == 'ZeroDivisionError: division by zero'
    store.close()


def test_calendar_uses_espn_day_and_scopes_saved_boundary_to_matchup(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    assert simulation.forecast_window(base,2027,{}) == (date(2026,10,23),date(2026,10,25),'espn_calendar')
    base['settings']['scheduleSettings']['matchupPeriods'] = {'1':[1]}
    saved = {'matchup_id':1,'through':'2026-10-25','season':2027}
    assert simulation.forecast_window(base,2027,saved)[1:] == (date(2026,10,25),'saved_matchup_boundary')
    for change in [{'matchup_id':2},{'season':2028},{'through':'2026-10-22'}]:
        with pytest.raises(ValueError): simulation.forecast_window(base,2027,{**saved,**change})
    with pytest.raises(ValueError):
        simulation.forecast_window(base,2027,{'matchup_id':1,'through':'2026-10-25'})
    base.pop('proGamesByScoringPeriod')
    class Scoreboard:
        def first_regular_season_date(self,*args): return date(2026,10,20)
    assert simulation.forecast_window(base,2027,saved,scoreboard=Scoreboard())[0] == date(2026,10,23)


def test_worker_runs_immediately_and_retries_on_its_interval(monkeypatch):
    calls = []
    monkeypatch.setattr(simulation,'run_once',lambda:calls.append('refresh'))
    def wait(seconds):
        calls.append(seconds)
        if len(calls)==4: raise RuntimeError('stop test loop')
    monkeypatch.setattr(simulation.time,'sleep',wait)
    monkeypatch.setattr(simulation,'jittered',lambda seconds: seconds)
    with pytest.raises(RuntimeError,match='stop test loop'): simulation.worker()
    assert calls == ['refresh',300,'refresh',300]


def test_lineup_breakdown_preserves_ir_out_bench_and_missing_actuals(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    roster = base['teams'][0]['roster']['entries']
    roster.extend([entry(2,'Bench',15,12), entry(3,'Out',25,12,'OUT'),
                   entry(5,'Off day',12,12), entry(6,'Out starter',18,0,'OUT')])
    roster[1]['playerPoolEntry']['player']['injuryStatus'] = 'OUT'
    roster[-2]['playerPoolEntry']['player']['proTeamId'] = 8
    for item, points in ((roster[1],0), (roster[2],-3)):
        item['playerPoolEntry']['player']['stats'].append({'seasonId':2027, 'statSourceId':0,
            'statSplitTypeId':5, 'scoringPeriodId':4, 'appliedTotal':points})
    roster[3]['playerPoolEntry']['player']['stats'].append({'seasonId':2027, 'statSourceId':0,
        'statSplitTypeId':5, 'scoringPeriodId':4, 'stats':{}})
    past = performance_day(base,[3,10],4,date(2026,10,23),games(date(2026,10,23)),[0,0],'final')
    assert past['lineup'][0] == {'started':2, 'left_out':[
        {'id':9,'name':'Brandin Podziemski','reason':'ir','injury':'OUT','expected':99,'actual':0,'game':games(date(2026,10,23))[5]},
        {'id':2,'name':'Bench','reason':'bench','injury':'ACTIVE','expected':15,'actual':-3,'game':games(date(2026,10,23))[5]},
        {'id':3,'name':'Out','reason':'out','injury':'OUT','expected':25,'actual':None,'game':games(date(2026,10,23))[5]}]}
    future = performance_day(base,[3,10],4,date(2026,10,23),games(date(2026,10,23)),
                             [None,None],'projected',[{2},{4}])
    assert future['games'] == [1,1]
    assert future['lineup'][0]['started'] == 1
    assert [(p['id'],p['reason'],p['actual']) for p in future['lineup'][0]['left_out']] == [
        (1,'bench',None),(9,'ir',None),(3,'out',None),(6,'out',None)]
    captured = capture()
    assert all(day['lineup'][0]['started'] == day['games'][0] for day in captured['performance'])
    assert all(any(p['id'] == 9 and p['reason'] == 'ir' for p in day['lineup'][0]['left_out'])
               for day in captured['performance'])


def test_capture_joins_only_frozen_pregame_lab_forecasts_including_history(forecast_setup):
    from courtside.lab import init_lab
    base,client,entry,now,games,capture = forecast_setup
    store = SQLiteStore()
    init_lab(store)
    fixtures = [
        ('test',2027,3,1,'minutes-v1','2026-10-22T15:00:00Z',21),
        ('test',2027,3,4,'minutes-v1','invalid',12),
        ('test',2027,4,1,'minutes-v1','2026-10-23T23:00:00Z',22),
        ('test',2027,4,4,'minutes-v1','2026-10-23T23:01:00Z',13),
        ('test',2027,5,1,'minutes-v1','2026-10-23T23:30:00Z',23),
        ('test',2027,5,4,'minutes-v1','2026-10-23T23:30:00Z',0),
        ('other',2027,6,1,'minutes-v1','2026-10-24T23:30:00Z',50),
        ('test',2028,6,1,'minutes-v1','2026-10-24T23:30:00Z',50),
        ('test',2027,6,1,'other-v1','2026-10-24T23:30:00Z',50)]
    for account,season,period,pid,version,captured,value in fixtures:
        day = date(2026,10,23)+timedelta(days=period-4)
        store.db.execute('INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload) VALUES(?,?,?,?,?,?,?,?)',
            (account,season,period,pid,version,day.isoformat(),games(day)[5]['start'],
             json.dumps({'opportunity':value,'captured_at':captured})))
    store.db.commit()
    before = store.db.execute('SELECT * FROM lab_forecasts ORDER BY account_id,season,period,player_id,version').fetchall()
    store.set_preference('simulation:test',{'matchup_id':1,'benchmarks':{'2026-10-22':{
        'expected':[19,11], 'captured_at':'2026-10-22T14:00:00Z','players':[[{'id':1,'expected':19}],[]]}}})
    result = capture()
    historical,today,tomorrow,last = result['performance']
    assert historical['baseline_captured_at'] == '2026-10-22T14:00:00Z'
    assert historical['players'][0][0]['pregame_expected'] == 19
    assert historical['players'][0][0]['lab_expected'] == 21
    assert historical['players'][0][0]['lab_captured_at'] == '2026-10-22T15:00:00Z'
    assert historical['lab_coverage'] == [[1,1],[0,1]]
    assert today['baseline_captured_at'] == result['captured_at']
    assert today['lab_coverage'] == [[0,1],[0,1]]
    assert tomorrow['lab_coverage'] == [[1,1],[1,1]]
    assert tomorrow['players'][1][0]['lab_expected'] == 0
    assert last['lab_coverage'] == [[0,1],[0,1]]
    assert all(p['lab_expected'] is None and p['lab_captured_at'] is None
               for day in (today,last) for side in day['players'] for p in side)
    assert store.db.execute('SELECT * FROM lab_forecasts ORDER BY account_id,season,period,player_id,version').fetchall() == before
    store.close()


def test_win_captures_append_deduplicate_and_scope_without_changing_history(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    result = capture()
    store = SQLiteStore()
    original = simulation.report(store,now=now)['captures']
    assert len(original) == 1
    assert original[0] == {'captured_at':result['captured_at'], 'scoring_date':result['date'],
        'chance':result['days'][-1]['chance'], 'low':result['days'][-1]['low'], 'high':result['days'][-1]['high'],
        'projected_totals':[result['days'][-1]['ours'],result['days'][-1]['theirs']],
        'scores':[372,384], 'version':'scenario-v2'}
    duplicate = deepcopy(result)
    duplicate['captured_at'] = (now+timedelta(minutes=1)).isoformat()
    duplicate['days'][-1]['low'] -= 1
    duplicate['days'][-1]['high'] += 1
    save(store,'test',duplicate)
    assert simulation.report(store,now=now)['captures'] == original
    for i,field in enumerate(('chance','ours','scores'),2):
        changed = deepcopy(duplicate)
        changed['captured_at'] = (now+timedelta(minutes=i)).isoformat()
        if field == 'scores': changed['scores'][0] += 1
        else: changed['days'][-1][field] += 1
        save(store,'test',changed)
        duplicate = changed
    rows = simulation.report(store,now=now)['captures']
    assert len(rows) == 4 and rows[0] == original[0]
    assert [r['captured_at'] for r in rows] == sorted(r['captured_at'] for r in rows)
    assert len(simulation.report(store,now=now)['history']) == 1
    save(store,'test',result)  # Reusing a timestamp cannot rewrite its original row.
    assert simulation.report(store,now=now)['captures'] == rows
    for change,account in (({'matchup_id':2},'test'), ({'season':2028},'test'), ({},'other')):
        save(store,account,{**deepcopy(result),**change})
        assert len(store.list_simulation_captures(account,change.get('season',2027),change.get('matchup_id',1))) == 1
    assert simulation.report(store,now=now)['captures'] == []  # Saved season differs from the connected account.
    assert store.list_simulation_captures('test',2027,1) == rows
    store.close()
    reopened = SQLiteStore()
    assert reopened.list_simulation_captures('test',2027,1) == rows
    reopened.close()


def test_report_capture_passes_strict_dashboard_contract(forecast_setup,tmp_path):
    node = shutil.which('node')
    if node is None:
        pytest.skip('node is unavailable')
    base,client,entry,now,games,capture = forecast_setup
    capture()
    store = SQLiteStore()
    result = simulation.report(store,now=now)
    assert not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='lab_forecasts'").fetchone()
    assert result['performance'][0]['baseline_captured_at'] is None
    assert all(day['lab_coverage'] == [[0,1],[0,1]] for day in result['performance'])
    store.close()
    output = tmp_path/'simulation-report.json'
    output.write_text(json.dumps(result))
    with output.open() as source:
        checked = subprocess.run([node,'scripts/check-simulation-contract.mjs'],stdin=source,
                                 cwd=Path(__file__).resolve().parents[1],capture_output=True,text=True)
    assert checked.returncode == 0, checked.stdout+checked.stderr
    assert checked.stdout.strip() == 'simulation contract: ok'


def add_league_matchup(base, entry):
    base['teams'].extend([
        {'id':20, 'name':'Home', 'abbrev':'HME', 'roster':{'entries':[
            entry(20,'Home starter',30), entry(21,'Home bench',50,12),
            entry(22,'Home IR',99,13), entry(23,'Home OUT',90,12,'OUT')]}},
        {'id':30, 'name':'Away', 'abbrev':'AWY', 'roster':{'entries':[entry(30,'Away starter',20)]}}])
    base['schedule'].append({'matchupPeriodId':1, 'home':{'teamId':20,'totalPoints':0},
                            'away':{'teamId':30,'totalPoints':10}})


@pytest.mark.parametrize('primary,owners,expected', [
    ('{PRIMARY-SWID-SENTINEL}', ['SECONDARY-MEMBER-SENTINEL'], 'Anne-Marie'),
    (None, ['PRIMARY-SWID-SENTINEL', 'SECONDARY-MEMBER-SENTINEL'], 'Anne-Marie'),
    ('missing-member', ['SECONDARY-MEMBER-SENTINEL'], None),
    (None, [], None),
])
def test_league_forecasts_save_primary_manager_first_only(tmp_path, primary, owners, expected):
    base = {'scoringPeriodId':4, 'teams':[
        {'id':3, 'name':'Us', 'primaryOwner':primary, 'owners':owners},
        {'id':10, 'name':'Them', 'primaryOwner':'SECONDARY-MEMBER-SENTINEL'}],
        'members':[
            {'id':'primary-swid-sentinel', 'firstName':'  Anne-Marie  ',
             'lastName':'PrivateSurnameSentinel', 'email':'secret@example.invalid',
             'displayName':'Full PrivateSurnameSentinel'},
            {'id':'SECONDARY-MEMBER-SENTINEL', 'firstName':'secret@example.invalid',
             'lastName':'OtherSurnameSentinel', 'displayName':'Oliver'}],
        'schedule':[{'matchupPeriodId':1, 'home':{'teamId':3}, 'away':{'teamId':10}}]}
    result = {'version':'scenario-v1', 'season':2027, 'matchup_id':1, 'trials':10,
        'date':'2026-10-23', 'captured_at':'2026-10-23T15:00:00+00:00', 'scores':[0,0],
        'margin_80':[-10,10],
        'performance':[{'date':'2026-10-23', 'state':'projected', 'games':[1,1]}],
        'days':[{'date':'2026-10-23', 'ours':10, 'theirs':10, 'chance':50, 'low':40,
                 'high':60, 'expected':[10,10], 'state':'projected'}]}
    before = deepcopy(base)
    result['league'] = simulation.league_forecasts(base, 3, result, [])
    assert base == before
    path = tmp_path/'simulation.sqlite3'
    store = SQLiteStore(path)
    try:
        simulation.save(store, 'test', result)
    finally:
        store.close()
    store = SQLiteStore(path)
    try:
        saved = store.get_preference('simulation:test')
        home, away = (saved['league'][0][side] for side in ('home','away'))
        assert home == {'id':3, 'name':'Us', 'abbrev':'', 'logo':None, 'manager_first':expected}
        assert away['manager_first'] is None
        private = ['PrivateSurnameSentinel', 'OtherSurnameSentinel', 'secret@example.invalid',
                   'PRIMARY-SWID-SENTINEL', 'SECONDARY-MEMBER-SENTINEL', 'primary-swid-sentinel']
        assert not any(value in json.dumps(saved) for value in private)
    finally:
        store.close()


def test_league_forecasts_reuse_payloads_preserve_ours_and_measure_time(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    def live(day):
        return {5:{**games(day)[5], 'state':'in', 'detail':'Halftime'}}
    started = time.perf_counter()
    original = capture(games_for_day=live)
    baseline_time = time.perf_counter()-started
    calls = list(client.calls)
    client.calls.clear()
    add_league_matchup(base,entry)
    # A pairing from a different period must not appear in the current league.
    base['schedule'].append({'matchupPeriodId':2,'home':{'teamId':3},'away':{'teamId':20}})
    untouched = deepcopy(base)
    started = time.perf_counter()
    result = capture(games_for_day=live)
    league_time = time.perf_counter()-started
    added = max(0,league_time-baseline_time)
    print(f'fake league timing: 2 teams={baseline_time:.3f}s, 4 teams={league_time:.3f}s, '
          f'added={added:.3f}s; 12 teams estimated={baseline_time+5*added:.3f}s '
          f'(+{5*added:.3f}s, same rosters/window)')
    assert client.calls == calls == [None,5,6,3]
    assert base == untouched
    assert len(result['league']) == 2
    for field in ('days','performance','margin_80','scores','trials'):
        assert result[field] == original[field]
    other = result['league'][1]
    assert other['home'] == {'id':20,'name':'Home','abbrev':'HME','logo':None,'manager_first':None}
    assert other['away'] == {'id':30,'name':'Away','abbrev':'AWY','logo':None,'manager_first':None}
    assert not other['ours'] and other['trials'] == 5000
    assert other['scores'] == [0,10]
    assert other['projected_totals'] == [115,60]
    assert [d['expected'] for d in other['days']] == [[30,20],[50,20],[50,20]]
    assert [d['games'] for d in other['days']] == [[1,1]]*3


@pytest.mark.parametrize('away',[False,True])
def test_league_our_entry_stays_on_public_basis_in_home_and_away_order(forecast_setup,away):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    if away:
        matchup = base['schedule'][0]
        matchup['home'],matchup['away'] = matchup['away'],matchup['home']
    result = capture()
    ours = next(e for e in result['league'] if e['ours'])
    old_days = []
    for offset, day in enumerate(result['days']):
        old_players, old_expected, _ = simulation.legacy_projected_lineup(
            base, result['team_ids'], 4+offset, games(date.fromisoformat(day['date'])), bool(offset))
        old_days.append({'date': day['date'], 'players': old_players, 'expected': old_expected})
    public = simulation.public_basis(old_days, result['scores'])
    last = public['days'][-1]
    assert ours['trials'] == result['trials'] == 20000
    assert ours['chance'] == (round(100-last['chance'],1) if away else last['chance'])
    assert ours['low'] == (round(100-last['high'],1) if away else last['low'])
    assert ours['high'] == (round(100-last['low'],1) if away else last['high'])
    order = [1,0] if away else [0,1]
    assert ours['scores'] == [result['scores'][i] for i in order]
    assert ours['projected_totals'] == [[last['ours'],last['theirs']][i] for i in order]
    assert ours['margin_80'] == ([-v for v in reversed(public['margin_80'])] if away else public['margin_80'])
    for d, main in zip(ours['days'],public['days']):
        assert d['expected'] == [main['expected'][i] for i in order]
        assert d['games'] == [1,1]
    for observed in ours['history']:
        assert observed['expected'] == [sum(p['expected'] for p in side) for side in observed['players']]
        assert all('expectation_basis' in p for side in observed['players'] for p in side)



def test_league_history_keeps_missing_actuals_and_matches_performance(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    del base['schedule'][0]['away']['pointsByScoringPeriod']['3']
    other = base['schedule'][1]
    other['home']['pointsByScoringPeriod'] = {'2':0, '3':-5, '4':50, '5':60}
    other['away']['pointsByScoringPeriod'] = {'3':None}
    result = capture()
    ours = result['league'][0]['history']
    assert [d['actual'] for d in ours] == [[None,None],[-2,None]]
    assert [d['actual'] for d in ours] == [d['actual'] for d in result['performance'] if d['state'] == 'final']
    assert [{k:d[k] for k in ('date','actual')} for d in result['league'][1]['history']] == [
        {'date':'2026-10-21','actual':[0,None]}, {'date':'2026-10-22','actual':[-5,None]}]
    assert client.calls == [None,5,6,2,3]


@pytest.mark.parametrize('scores,chance',[([50,40],100),([40,50],0)])
def test_league_finished_matchup_uses_live_scores(forecast_setup,scores,chance):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    matchup = base['schedule'][1]
    for side,score in zip(('home','away'),scores):
        matchup[side]['totalPointsLive'] = score
    def finished(day): return {5:{**games(day)[5], 'state':'post'}}
    result = capture(through=date(2026,10,23),games_for_day=finished)
    other = result['league'][1]
    assert other['chance'] == other['low'] == other['high'] == chance
    assert other['scores'] == other['projected_totals'] == scores
    assert other['margin_80'] == [scores[0]-scores[1]]*2
    assert other['days'][0]['expected'] == [30,20]
    assert other['days'][0]['games'] == [1,1]


@pytest.mark.parametrize('broken',['projection','roster','score','simulation'])
def test_league_other_failure_preserves_our_saved_capture(forecast_setup,monkeypatch,broken):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    if broken == 'projection':
        base['teams'][-1]['roster']['entries'][0]['playerPoolEntry']['player']['stats'] = []
    elif broken == 'roster':
        base['teams'].pop()
    elif broken == 'score':
        base['schedule'][1]['away']['totalPoints'] = None
    else:
        real_simulate = simulation.legacy_simulate
        def fail_other(*args, **kwargs):
            if kwargs.get('trials') == simulation.LEAGUE_TRIALS and 'cv' not in kwargs:
                raise RuntimeError('Other simulation failed')
            return real_simulate(*args, **kwargs)
        monkeypatch.setattr(simulation,'legacy_simulate',fail_other)
    result = capture()
    ours,other = result['league']
    assert isinstance(ours['chance'], (int, float))
    assert other['error']
    assert all(other[k] is None for k in ('chance','low','high'))
    assert all(other[k] == [None,None] for k in ('scores','projected_totals','margin_80'))
    assert other['days'] == []
    store = SQLiteStore()
    assert store.get_preference('simulation:test')['league'] == result['league']
    report = simulation.report(store,now=now)
    assert report['error'] is None and len(report['captures']) == 1
    assert set(report['league_captures']) == {'3-10'}
    store.close()


@pytest.mark.parametrize('away',[False,True])
def test_every_pairing_gets_private_v2_beside_unchanged_public_v1(forecast_setup,away):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    if away:
        matchup = base['schedule'][0]
        matchup['home'],matchup['away'] = matchup['away'],matchup['home']
    result = capture()
    ours = next(e for e in result['league'] if e['ours'])
    other = next(e for e in result['league'] if not e['ours'])
    last = result['days'][-1]
    assert ours['v2']['chance'] == (100-last['chance'] if away else last['chance'])
    assert ours['v2']['projected_totals'] == ([last['theirs'],last['ours']] if away else [last['ours'],last['theirs']])
    assert other['v2']['version'] == 'scenario-v2' and other['v2']['trials'] == simulation.LEAGUE_TRIALS
    assert other['v2']['chance'] != other['chance'] or other['v2']['projected_totals'] != other['projected_totals']
    assert all(set(d) == {'date','expected','state','games'} for d in other['v2']['days'])
    store = SQLiteStore()
    rows = store.db.execute('SELECT home_id,scoring_date,payload FROM simulation_league_replays').fetchall()
    assert len(rows) == 2 and {r[1] for r in rows} == {result['date']}
    replay = next(json.loads(r[2]) for r in rows if r[0] == other['home']['id'])
    assert replay['model_chance'] == other['v2']['chance'] and replay['public_chance'] == other['chance']
    assert replay['days'][0]['players'] and replay['matchup_start'] == result['matchup_start']
    assert set(simulation.report(store,now=now)['league_v2_captures']) == {f"{e['home']['id']}-{e['away']['id']}" for e in result['league']}


def test_one_failed_v2_pairing_keeps_public_v1_and_saves_the_rest(forecast_setup,monkeypatch):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    real = simulation.simulate
    calls = []
    def broken(days,scores,**kwargs):
        calls.append(kwargs)
        if kwargs.get('trials') == simulation.LEAGUE_TRIALS and 'cv' not in kwargs:  # league pairings, not the band
            raise ValueError('bad roster')
        return real(days,scores,**kwargs)
    monkeypatch.setattr(simulation,'simulate',broken)
    result = capture()
    other = next(e for e in result['league'] if not e['ours'])
    assert any(c.get('trials') == simulation.LEAGUE_TRIALS and 'cv' not in c for c in calls)
    assert 'v2' not in other and other['v2_error'] == 'bad roster' and other['chance'] is not None
    assert next(e for e in result['league'] if e['ours'])['v2']


def test_league_captures_append_deduplicate_and_scope(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    result = capture()
    store = SQLiteStore()
    original = simulation.report(store,now=now)['league_captures']
    assert set(original) == {'3-10','20-30'}
    other = result['league'][1]
    assert original['20-30'] == [{'captured_at':result['captured_at'],
        **{k:other[k] for k in ('chance','low','high','projected_totals','scores')}}]
    changed = deepcopy(result)
    changed['captured_at'] = (now+timedelta(minutes=1)).isoformat()
    changed['league'][1]['low'] -= 1
    changed['league'][1]['high'] += 1
    save(store,'test',changed)
    assert simulation.report(store,now=now)['league_captures'] == original
    for i,field in enumerate(('chance','projected_totals','scores'),2):
        changed['captured_at'] = (now+timedelta(minutes=i)).isoformat()
        if field == 'chance': changed['league'][1][field] -= 1
        else: changed['league'][1][field][0] += 1
        save(store,'test',changed)
    rows = simulation.report(store,now=now)['league_captures']
    assert len(rows['20-30']) == 4 and rows['20-30'][0] == original['20-30'][0]
    assert rows['3-10'] == original['3-10']
    assert [r['captured_at'] for r in rows['20-30']] == sorted(r['captured_at'] for r in rows['20-30'])
    save(store,'test',result)  # An old timestamp cannot overwrite an existing row.
    assert store.list_simulation_league_captures('test',2027,1) == rows
    changed['captured_at'] = (now+timedelta(minutes=5)).isoformat()
    changed['league'][1]['away']['id'] = 40
    save(store,'test',changed)
    paired = store.list_simulation_league_captures('test',2027,1)
    assert paired['20-30'] == rows['20-30'] and len(paired['20-40']) == 1
    for change,account in (({'matchup_id':2},'test'), ({'season':2028},'test'), ({},'other')):
        save(store,account,{**deepcopy(result),**change})
        scoped = store.list_simulation_league_captures(account,change.get('season',2027),change.get('matchup_id',1))
        assert all(len(history) == 1 for history in scoped.values())
    assert simulation.report(store,now=now)['league_captures'] == {}
    assert store.list_simulation_league_captures('test',2027,1) == paired
    store.close()
    reopened = SQLiteStore()
    assert reopened.list_simulation_league_captures('test',2027,1) == paired
    reopened.close()


def test_league_report_passes_strict_contract_and_rejects_invalid_fields(forecast_setup):
    node = shutil.which('node')
    if node is None: pytest.skip('node is unavailable')
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    capture()
    store = SQLiteStore()
    result = simulation.report(store,now=now)
    store.close()
    def check(data):
        return subprocess.run([node,'scripts/check-simulation-contract.mjs'],input=json.dumps(data),
            cwd=Path(__file__).resolve().parents[1],capture_output=True,text=True)
    assert check(result).returncode == 0
    old = deepcopy(result)
    del old['league']
    assert check(old).returncode == 0
    old = deepcopy(result)
    for entry in old['league']: del entry['history']
    assert check(old).returncode == 0
    for field,value in (('chance',101),('chance',None),('scores',[None,0]),('home',{}),
                        ('history',{}),('history',[{'date':'2026-10-22','actual':[0,'private']}]),
                        ('history',[{'actual':[None,None]}]),
                        ('trials',0),('days',[{'date':'2026-10-23','expected':[None,0],'games':[1,1]}])):
        invalid = deepcopy(result)
        invalid['league'][1][field] = value
        checked = check(invalid)
        assert checked.returncode == 1 and 'league[1]' in checked.stdout
    base['teams'][-1]['roster']['entries'][0]['playerPoolEntry']['player']['stats'] = []
    failed = capture()
    failed['captures'] = result['captures']
    assert failed['league'][1]['error']
    checked = check(failed)
    assert checked.returncode == 0, checked.stdout+checked.stderr


def test_league_other_matchup_uses_labeled_recent_fallback(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    add_league_matchup(base,entry)
    player = base['teams'][-1]['roster']['entries'][0]['playerPoolEntry']['player']
    player['stats'] = [{'seasonId':2027,'statSourceId':0,'statSplitTypeId':1,'appliedAverage':12.0,'appliedTotal':12.0,'stats':{}}]
    result = capture()
    ours,other = result['league']
    assert 'error' not in other and other['estimated'] == [player['fullName']]
    assert 'estimated' not in ours


@pytest.mark.parametrize('away', [False, True])
def test_league_player_expectations_prefer_latest_pregame_and_publish(forecast_setup, tmp_path, away):
    from courtside import publish
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    if away:
        matchup = base['schedule'][0]
        matchup['home'], matchup['away'] = matchup['away'], matchup['home']
    capture(through=date(2026,10,23))
    for team in base['teams']:
        team['roster']['entries'][0]['playerPoolEntry']['player']['stats'][0]['appliedAverage'] += 5
    capture(through=date(2026,10,23), now=now+timedelta(hours=1))
    for team in base['teams']:
        team['roster']['entries'][0]['playerPoolEntry']['player']['stats'][0]['appliedAverage'] = 80
    client.calls.clear()
    # ESPN can still say "pre" at tip-off; the timestamp must prevent an overwrite.
    result = capture(through=date(2026,10,23), now=now+timedelta(hours=8))
    assert client.calls == [None,3]
    current = [e['history'][-1] for e in result['league']]
    order = [1,0] if away else [0,1]
    assert [side[0]['expected'] for side in current[0]['players']] == [[25,15][i] for i in order]
    assert [side[0]['expected'] for side in current[1]['players']] == [35,25]
    performance = result['performance'][-1]['players']
    assert [side[0]['expected'] for side in performance] == [80,80]
    assert [side[0]['pregame_expected'] for side in performance] == [25,15]
    for day in result['league'][0]['history']:
        main = next(d for d in result['performance'] if d['date'] == day['date'])
        assert [[p['expected'] for p in side] for side in day['players']] == [
            [p['pregame_expected'] if p['pregame_expected'] is not None else p['expected']
             for p in main['players'][i]] for i in order]
    store = SQLiteStore()
    try:
        assert store.get_preference('simulation:test')['league'] == result['league']
        snapshot = publish.publish(store, tmp_path/'public.json', with_extras=True, allow_stale=True)
        for matchup, saved in zip(snapshot['matchups'], current):
            assert matchup['days'][-1]['players'] == [[{k:p[k] for k in ('id','name','points','expected','acquired')} for p in side] for side in saved['players']]
    finally:
        store.close()


def test_league_player_expectations_capture_later_games_and_keep_unknown_null(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    for team in (base['teams'][0], base['teams'][-2]):
        team['roster']['entries'][0]['playerPoolEntry']['player']['proTeamId'] = 6
    # The forecast can use its labeled recent fallback; public expected must not.
    unknown = base['teams'][-1]['roster']['entries'][0]['playerPoolEntry']['player']
    unknown['stats'] = [{'seasonId':2027,'statSourceId':0,'statSplitTypeId':1,
                         'appliedAverage':12,'appliedTotal':12,'stats':{}}]
    def staggered(day):
        return {5:{**games(day)[5], 'state':'in', 'detail':'Halftime'},
                6:{'start':day.isoformat()+'T23:30:00Z', 'state':'pre'}}
    first = capture(through=date(2026,10,23), games_for_day=staggered,
                    now=now+timedelta(hours=8, minutes=15))
    assert first['days'][0]['pregame'] is False
    assert first['league'][1]['history'][-1]['players'][1][0]['expected'] is None
    for team in (base['teams'][0], base['teams'][-2]):
        team['roster']['entries'][0]['playerPoolEntry']['player']['stats'][0]['appliedAverage'] = 90
    def finished(day):
        return {tid:{**game, 'state':'post'} for tid, game in staggered(day).items()}
    client.calls.clear()
    second = capture(through=date(2026,10,23), games_for_day=finished,
                     now=now+timedelta(hours=10))
    assert client.calls == [None,3]
    assert second['league'][0]['history'][-1]['players'][0][0]['expected'] == 20
    assert second['performance'][-1]['players'][0][0]['pregame_expected'] == 20
    assert second['league'][1]['history'][-1]['players'][0][0]['expected'] == 30
    assert second['league'][1]['history'][-1]['players'][1][0]['expected'] is None


@pytest.mark.parametrize('acquisition,pick_fields,expected', [
    ('DRAFT', {}, {'how':'draft','round':11,'pick':130}),
    ('ADD', {}, {'how':'add'}),
    ('TRADE', {}, {'how':'trade'}),
    (None, {}, None), ('UNKNOWN', {}, None), ('draft', {}, None),
    ('DRAFT', {'teamId':999}, None),
    ('DRAFT', {'playerId':999}, None),
    ('DRAFT', None, None),
    ('DRAFT', {'roundId':None}, None),
    *[('DRAFT', {key:value}, None)
      for key in ('roundId','overallPickNumber')
      for value in (0, -1, True, '11', 11.0)],
    ('DRAFT', {'teamId':3.0}, None),
    ('DRAFT', {'playerId':True}, None),
])
def test_capture_validates_acquisitions_reuses_draft_view_and_publishes(
        forecast_setup, tmp_path, acquisition, pick_fields, expected):
    from courtside import publish
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    # Exercise both sides and both our and other league pairings.
    base['draftDetail'] = {'picks': [] if pick_fields is None else [
        {'playerId':item['playerId'], 'teamId':team['id'], 'roundId':11,
         'overallPickNumber':130, 'league_id':'private-league', **pick_fields}
        for team in base['teams'] for item in team['roster']['entries']]}
    original = client.get_league
    requests = []
    def with_acquisitions(views, scoring_period_id=None):
        requests.append((views, scoring_period_id))
        payload = original(views, scoring_period_id)
        for team in payload['teams']:
            for item in team['roster']['entries']:
                if acquisition is not None:
                    item['acquisitionType'] = acquisition
        if scoring_period_id is not None:
            payload.pop('draftDetail', None)  # Draft data comes only from the base request.
        return payload
    client.get_league = with_acquisitions
    def live(day): return {5:{**games(day)[5], 'state':'in', 'detail':'Halftime'}}
    result = capture(through=date(2026,10,23), games_for_day=live)
    assert client.calls == [None,3]
    assert requests[0] == (['mSettings','mTeam','mRoster','mMatchupScore','mScoreboard','mDraftDetail'], None)
    assert all('mDraftDetail' not in views for views, period in requests[1:])
    for matchup in result['league']:
        for day in matchup['history']:
            assert all(player['acquired'] == expected for side in day['players'] for player in side)
    store = SQLiteStore()
    try:
        assert store.get_preference('simulation:test')['league'] == result['league']
        snapshot = publish.publish(store, tmp_path/'public.json', with_extras=True, allow_stale=True)
        for matchup in snapshot['matchups']:
            for day in matchup['days']:
                assert all(player['acquired'] == expected for side in day['players'] for player in side)
        assert 'private-league' not in json.dumps(snapshot)
    finally:
        store.close()


def test_capture_acquisition_uses_each_observed_roster(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    original = client.get_league
    def with_acquisitions(views, scoring_period_id=None):
        payload = original(views, scoring_period_id)
        for team in payload['teams']:
            for item in team['roster']['entries']:
                item['acquisitionType'] = 'TRADE' if scoring_period_id is None else 'ADD'
        return payload
    client.get_league = with_acquisitions
    def live(day): return {5:{**games(day)[5], 'state':'in', 'detail':'Halftime'}}
    result = capture(through=date(2026,10,23), games_for_day=live)
    for matchup in result['league']:
        for day in matchup['history']:
            expected = {'how':'trade' if day['date'] == result['date'] else 'add'}
            assert all(player['acquired'] == expected for side in day['players'] for player in side)


@pytest.mark.parametrize('away', [False, True])
def test_league_observed_players_reuse_each_period_match_performance_and_keep_dnp_zero(forecast_setup, away):
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    base['teams'][-2]['roster']['entries'].extend([
        entry(24,'Off day private',30), entry(25,'OUT counted starter',30,0,'OUT')])
    base['teams'][-2]['roster']['entries'][-2]['playerPoolEntry']['player']['proTeamId'] = 8
    base['schedule'][1]['home']['pointsByScoringPeriod'] = {'2':0, '3':0, '4':0}
    if away:
        matchup = base['schedule'][0]
        matchup['home'], matchup['away'] = matchup['away'], matchup['home']
    original = client.get_league
    def payload_with_actuals(views, scoring_period_id=None):
        payload = original(views, scoring_period_id)
        period = payload['scoringPeriodId']
        for team in payload['teams']:
            for item in team['roster']['entries']:
                player = item['playerPoolEntry']['player']
                player['stats'] = [s for s in player['stats'] if s['statSourceId'] != 0]
                if player['id'] in (1,20,21,22,24,25):
                    player['stats'].append({'seasonId':2027,'statSourceId':0,'statSplitTypeId':5,
                                           'scoringPeriodId':period,'appliedTotal':0})
        return payload
    client.get_league = payload_with_actuals
    def live(day):
        return {5:{**games(day)[5], 'state':'post' if day < date(2026,10,23) else 'in', 'detail':'Halftime'}}
    result = capture(through=date(2026,10,23), games_for_day=live)
    assert client.calls == [None,2,3]  # Each missing past period once, shared by every pairing.
    assert [d['state'] for d in result['performance']] == ['final','final','live']
    ours, other = result['league']
    order = [1,0] if away else [0,1]
    for day, performance in zip(ours['history'], result['performance']):
        assert day['players'] == [[{'id':p['id'],'name':p['name'],'points':p['actual'],
                     'expected':p['pregame_expected'] if p.get('pregame_expected') is not None else p['expected'],
                     'acquired':p['acquired'], 'pregame':p.get('pregame_expected') is not None,
                         'expectation_basis':'frozen' if p.get('pregame_expected') is not None else 'retrospective'}
                                  for p in performance['players'][s]] for s in order]
        assert day['players'][order.index(0)][0]['points'] == 0
        assert day['players'][order.index(1)][0]['points'] is None
    for day in other['history']:
        assert [[{k:p[k] for k in ('id','name','points','expected','acquired')} for p in side] for side in day['players']] == [[{'id':20,'name':'Home starter','points':0,'expected':30,'acquired':None},
                                   {'id':25,'name':'OUT counted starter','points':0,'expected':30,'acquired':None}],
                                  [{'id':30,'name':'Away starter','points':None,'expected':20,'acquired':None}]]
    assert all(len(e['history']) == 3 for e in result['league'])


def test_capture_embeds_custom_logo_once_and_publish_never_fetches(forecast_setup, monkeypatch, tmp_path):
    import io
    from PIL import Image
    from courtside import publish
    base, client, entry, now, games, capture = forecast_setup
    source = 'https://mystique-api.fantasy.espn.com/private-upload-source.png'
    base['teams'][0]['logo'] = base['teams'][1]['logo'] = source
    calls = []
    def image(url):
        calls.append(url)
        output = io.BytesIO()
        Image.new('RGB',(150,150),'orange').save(output,'PNG')
        return output.getvalue()
    monkeypatch.setattr(client, 'get_image', image, raising=False)
    first = capture(through=date(2026,10,23))
    assert all(first['league'][0][side]['logo'].startswith('data:image/png;base64,') for side in ('home','away'))
    capture(through=date(2026,10,23))
    assert calls == [source]
    def forbidden(*args): pytest.fail('Publish must not fetch any image')
    monkeypatch.setattr(client, 'get_image', forbidden)
    store = SQLiteStore()
    try:
        result = publish.publish(store, tmp_path/'public.json', allow_stale=True)
        assert all(team['logo'].startswith('data:image/png;base64,') for team in result['teams'])
        assert source not in json.dumps(result)
    finally:
        store.close()


def test_league_completed_days_keep_saved_projections_across_capture(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    first = capture()
    expected = first['league'][1]['days'][1]['expected']
    assert expected == [50,20]
    base['scoringPeriodId'] = 6
    for matchup in base['schedule']:
        for side in ('home','away'):
            matchup[side]['pointsByScoringPeriod'] = {'3':0,'4':0,'5':0,'6':0}
    def completed(day): return {5:{**games(day)[5], 'state':'post'}}
    second = capture(games_for_day=completed, now=now+timedelta(days=2))
    assert second['date'] == '2026-10-25', second['date']
    assert not second['league'][1].get('error'), second['league'][1]
    past = next(d for d in second['league'][1]['history'] if d['date'] == '2026-10-24')
    assert past['expected'] == [sum(p['expected'] for p in side) for side in past['players']]
    assert past['expected'] != expected  # Planned bench player cannot inflate counting starters.
    assert past['projection'] == expected  # Keep the original plan separately.
    assert past['players'][0][0]['name'] == 'Home starter'  # Actual slots, even when the forecast planned a bench player.


def test_private_v2_never_changes_public_basis_or_published_allowlist(forecast_setup, monkeypatch, tmp_path):
    from courtside import publish
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    first = capture()
    monkeypatch.setattr(simulation, 'fit_shrink', lambda *args, **kwargs:
                        {'factor': .75, 'n': 999, 'ratio': .7, 'private_marker': 'FITTED_SECRET'})
    second = capture(now=now+timedelta(minutes=1))
    assert first['days'][-1]['ours'] != second['days'][-1]['ours']
    for a, b in zip(first['league'], second['league']):
        assert [a[k] for k in ('chance', 'low', 'high', 'projected_totals')] == [b[k] for k in ('chance', 'low', 'high', 'projected_totals')]
    # Verify publishing takes the frozen function's chance/range for every pairing.
    for entry in second['league']:
        ids = [entry[s]['id'] for s in ('home', 'away')]
        days = []
        for offset, day in enumerate(second['days']):
            players, expected, _ = simulation.legacy_projected_lineup(base, ids, 4+offset,
                games(date.fromisoformat(day['date'])), bool(offset), set())
            days.append({'date': day['date'], 'players': players, 'expected': expected})
        basis = simulation.public_basis(days, entry['scores'], trials=entry['trials'],
                                       sensitivity_trials=5000 if entry['ours'] else 2000)['days'][-1]
        assert [entry[k] for k in ('chance', 'low', 'high')] == [basis[k] for k in ('chance', 'low', 'high')]
    store = SQLiteStore()
    try:
        # Poison fields at every relevant level: export remains an allowlist.
        saved = store.get_preference('simulation:test')
        poison = dict(p_play=.123, shrink=.75, private_ppg=999, inputs=['FITTED_SECRET'], swap_delta=42)
        saved.update(poison)
        for entry in saved['league']:
            entry.update(poison)
            for day in entry['days']:
                day.update(poison)
            for day in entry['history']:
                day.update(poison)
                for side in day.get('players', []):
                    for p in side:
                        p.update(poison)
        store.set_preference('simulation:test', saved)
        snapshot = publish.publish(store, tmp_path/'public.json', with_extras=True, allow_stale=True)
        assert snapshot['version'] == 'public-v2'
        for actual, entry in zip(snapshot['matchups'], second['league']):
            assert actual['chance'] == entry['chance']
            assert actual['range'] == [entry['low'], entry['high']]
        raw = json.dumps(snapshot)
        for forbidden in (*poison, 'FITTED_SECRET', 'scenario-v2', 'p_play'):
            assert forbidden not in raw
    finally:
        store.close()


@pytest.mark.parametrize('calendar',[{'1':[1],'2':[2]}, {'1':list(range(1,7)),'2':list(range(7,14))}])
def test_matchup_two_rejects_foreign_period_but_keeps_dropped_player_scores(forecast_setup, monkeypatch, tmp_path, calendar):
    from courtside import publish
    base,client,entry,now,games,capture=forecast_setup
    base['scoringPeriodId']=10
    base['status']['currentMatchupPeriod']=2
    base['proGamesByScoringPeriod']={'10':[{'date':int(datetime(2026,10,29,23,tzinfo=timezone.utc).timestamp()*1000)}]}
    base['settings']['scheduleSettings']['matchupPeriods']=calendar
    base['teams'][0]['roster']['entries'][0]=entry(2,'Reed Sheppard',25)
    base['schedule'][0]['matchupPeriodId']=2
    base['schedule'][0]['home']['pointsByScoringPeriod']={'7':36,'8':0,'9':29,'10':0}
    base['schedule'][0]['away']['pointsByScoringPeriod']={'7':20,'8':0,'9':20,'10':0}
    # A different pairing's current-matchup row carries a rogue week-one key.
    add_league_matchup(base,entry)
    base['schedule'][1]['matchupPeriodId']=2
    base['schedule'][1]['home']['pointsByScoringPeriod']={'2':50,'7':20}
    base['schedule'][1]['away']['pointsByScoringPeriod']={'7':10}
    original=client.get_league
    def historical(views,scoring_period_id=None):
        payload=original(views,scoring_period_id)
        if scoring_period_id in (7,9):
            old=entry(99,'Daniel Gafford',30)
            old['playerPoolEntry']['player']['stats'].append({'seasonId':2027,'statSourceId':0,'statSplitTypeId':5,'scoringPeriodId':scoring_period_id,'appliedTotal':36 if scoring_period_id==7 else 29})
            payload['teams'][0]['roster']['entries'][0]=old
        return payload
    monkeypatch.setattr(client,'get_league',historical)
    def slate(day):return {5:{'start':day.isoformat()+'T23:00:00Z','state':'post' if day<date(2026,10,29) else 'pre'}}
    old_store=SQLiteStore()
    old_store.set_preference('simulation:test',{'season':2027,'matchup_id':2,'period':10,
        'date':'2026-10-29','matchup_start':'2026-10-21','through':'2026-11-01'})
    old_store.close()
    result=capture(now=datetime(2026,10,29,15,tzinfo=timezone.utc),games_for_day=slate,through=date(2026,11,1))
    assert result['matchup_start']=='2026-10-26'
    assert 2 not in client.calls
    assert all('2026-10-26'<=d['date']<='2026-11-01' for d in result['performance'])
    for date_,points in [('2026-10-26',36),('2026-10-28',29)]:
        day=next(d for d in result['performance'] if d['date']==date_)
        assert [(p['name'],p['actual']) for p in day['players'][0]]==[('Daniel Gafford',points)]
        history=next(d for d in result['league'][0]['history'] if d['date']==date_)
        assert history['players'][0][0]['points']==points
    store=SQLiteStore()
    try:
        # Contamination in an older saved report is cleaned on read, not rewritten.
        rogue={**deepcopy(result['performance'][0]),'date':'2026-10-21','actual':[None,None]}
        result['performance'].insert(0,rogue)
        for pair in result['league']:
            pair['history'].insert(0,{'date':'2026-10-21','actual':[None,None],'players':[[],[]]})
        store.set_preference('simulation:test',result)
        clean=simulation.report(store,now=datetime(2026,10,29,15,tzinfo=timezone.utc))
        assert '2026-10-21' not in [d['date'] for d in clean['performance']]
        assert '2026-10-21' in [d['date'] for d in store.get_preference('simulation:test')['performance']]
        for extras in (False,True):
            snapshot=publish.publish(store,tmp_path/f'public-{extras}.json',allow_stale=True,with_extras=extras)
            for pair in snapshot['matchups']:
                assert '2026-10-21' not in [d['date'] for d in pair['days']]
            published=snapshot['matchups'][0]['days']
            for date_,points in [('2026-10-26',36),('2026-10-28',29)]:
                day=next(d for d in published if d['date']==date_)
                assert day['players'][0][0]['name']=='Daniel Gafford'
                assert day['players'][0][0]['points']==points
    finally:store.close()


def test_legacy_display_scope_keeps_actuals_and_merged_week_history():
    data={'date':'2026-10-29','through':'2026-11-01','performance':[
        {'date':'2026-10-21','actual':[None,None]}, {'date':'2026-10-26','actual':[36,20]}]}
    assert [d['date'] for d in simulation.scope_matchup(data)['performance']]==['2026-10-26']
    # Legacy merged weeks with real team totals cannot be truncated to seven days.
    data['performance'][0]['actual']=[14,20]
    assert len(simulation.scope_matchup(data)['performance'])==2
    data['matchup_start']='2026-10-26'
    assert len(simulation.scope_matchup(data)['performance'])==1


def test_matchup_start_recovery_is_scoped_to_season_and_does_not_slide_forward():
    payload={'seasonId':2027,'scoringPeriodId':12,'status':{'currentMatchupPeriod':2}}
    previous={'season':2027,'matchup_id':2,'period':10,'date':'2026-10-29','matchup_start':'2026-10-26'}
    assert simulation.matchup_start_period(payload,previous)==7
    assert simulation.matchup_start_period(payload,{**previous,'season':2026}) is None
    payload['schedule']=[{'matchupPeriodId':2,'home':{'teamId':3,'pointsByScoringPeriod':{'7':36,'9':29}},'away':{'teamId':10}}, {'matchupPeriodId':2,'home':{'teamId':20,'pointsByScoringPeriod':{'2':50}}}]
    assert simulation.matchup_start_period(payload,ours_id=3)==7


def test_save_prunes_previous_out_of_matchup_player_benchmarks(forecast_setup):
    base,client,entry,now,games,capture=forecast_setup
    result=capture()
    result['matchup_start']=result['date']
    store=SQLiteStore()
    try:
        old=deepcopy(result)
        old['league'][0]['player_benchmarks']['2026-10-01']=[[{'id':99,'expected':99}],[]]
        store.set_preference('simulation:test',old)
        saved=simulation.save(store,'test',result)
        assert '2026-10-01' not in saved['league'][0]['player_benchmarks']
        assert '2026-10-01' not in store.get_preference('simulation:test')['league'][0]['player_benchmarks']
    finally:store.close()


def test_matchup_id_calendar_cannot_establish_daily_boundaries():
    payload={'seasonId':2027,'scoringPeriodId':10,'status':{'currentMatchupPeriod':2},
             'settings':{'scheduleSettings':{'matchupPeriods':{'1':[1],'2':[2]}}},
             'schedule':[{'matchupPeriodId':2,'home':{'teamId':3,'pointsByScoringPeriod':{'7':36,'10':0}}}]}
    assert simulation.scoring_period_calendar(payload)=={}
    assert simulation.matchup_start_period(payload,ours_id=3)==7
    assert simulation.matchup_start_period(payload) is None
    previous={'season':2027,'matchup_id':2,'period':10,'date':'2026-10-29','matchup_start':'2026-10-26'}
    assert simulation.matchup_start_period(payload,previous)==7


def test_real_week_two_calendar_repairs_poisoned_saved_start():
    # Scoring period 1 is Oct 20; period 7 is Oct 26; period 13 is Nov 1.
    payload={'seasonId':2027,'scoringPeriodId':10,'status':{'currentMatchupPeriod':2},
             'settings':{'scheduleSettings':{'matchupPeriods':{'1':list(range(1,7)),'2':list(range(7,14))}}}}
    previous={'season':2027,'matchup_id':2,'period':10,'date':'2026-10-29','matchup_start':'2026-10-21'}
    assert simulation.matchup_boundary(payload,previous)==(7,'scoring_period_calendar')
    payload['settings']['scheduleSettings']['matchupPeriods']={'1':[1],'2':[2]}
    payload['schedule']=[{'matchupPeriodId':2,'home':{'teamId':3,'pointsByScoringPeriod':{'7':36,'9':29}},
                          'away':{'teamId':10,'pointsByScoringPeriod':{'7':20}}},
                         {'matchupPeriodId':2,'home':{'teamId':20,'pointsByScoringPeriod':{'2':50}}}]
    assert simulation.matchup_boundary(payload,previous,3)==(7,'own_matchup_scores')
    # Subsequent snapshots can retain the repaired boundary even if ESPN trims score keys.
    repaired={**previous,'matchup_start':'2026-10-26','matchup_start_source':'own_matchup_scores','matchup_start_revision':2}
    payload['schedule'][0]['home']['pointsByScoringPeriod']={'10':0}
    payload['schedule'][0]['away']['pointsByScoringPeriod']={'10':0}
    assert simulation.matchup_boundary(payload,repaired,3)==(7,'own_matchup_scores')


def test_real_week_id_calendar_with_multiweek_playoffs_is_not_daily_periods():
    calendar={str(i):[i] for i in range(1,20)}
    calendar.update({'20':[20,21],'21':[22,23]})
    payload={'seasonId':2027,'scoringPeriodId':10,'status':{'currentMatchupPeriod':2},
        'settings':{'scheduleSettings':{'matchupPeriods':calendar}},
        'schedule':[{'matchupPeriodId':2,'home':{'teamId':3,'pointsByScoringPeriod':{'7':36,'10':0}}}]}
    old={'season':2027,'matchup_id':2,'period':10,'date':'2026-10-29','matchup_start':'2026-10-21','matchup_start_source':'scoring_period_calendar'}
    assert simulation.scoring_period_calendar(payload)=={}
    assert simulation.matchup_boundary(payload,old,3)==(7,'own_matchup_scores')


def test_daily_projection_survives_live_and_failed_pairing(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    add_league_matchup(base, entry)
    first = capture()
    original = first['league'][1]['daily_projections']
    day = first['date']
    assert original['v1'][day] and original['v2'][day]
    def live(d): return {5:{**games(d)[5], **({'state':'in', 'detail':'6:00 - 2nd'} if d == date(2026,10,23) else {})}}
    second = capture(games_for_day=live, now=now+timedelta(hours=9))
    assert second['league'][1]['daily_projections'] == original
    assert second['league'][1]['history'][-1]['projection_v2'] == original['v2'][day]
    # An unavailable pairing must retain all saved dates, even without history.
    failed = deepcopy(second)
    failed['league'][1]['days'] = []
    failed['league'][1]['history'] = []
    failed['league'][1].pop('v2', None)
    store = SQLiteStore()
    try:
        simulation.save(store, 'test', failed)
        saved = store.get_preference('simulation:test')['league'][1]['daily_projections']
        assert saved == original
    finally:
        store.close()


def test_publish_keeps_saved_daily_projection():
    from courtside.publish import _days
    entry = {'days': [], 'history': [{'date':'2026-10-30', 'actual':[60, 70],
                                      'expected':[55, 65], 'projection':[80, 90], 'players':[[], []]}]}
    assert _days(entry, '2026-10-31')[0]['projection'] == [80, 90]


def test_player_cluster_shadow_cannot_change_live_or_public_forecasts(forecast_setup, monkeypatch, tmp_path):
    from courtside import lab, player_clusters, publish
    base, client, entry, now, games, capture = forecast_setup
    first = capture()
    store = SQLiteStore(); lab.init_lab(store)
    account = store.get_account()
    def extreme_fit(*args):
        return {'global': {'factor': 1}, 'clusters': {c: {'factor': .01} for c in player_clusters.CLUSTERS}}
    monkeypatch.setattr(player_clusters, 'fit', extreme_fit)
    source = base['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']
    lab.freeze(store, account, 4, now.date(), source, games(now.date())[5], 'Us', True, 0, now,
               [{'stat_id': 0, 'points': 1}])
    shadow = player_clusters.rows(store.db, account['id'], account['season'])[0]
    assert shadow['cluster_mean'] == .2 and shadow['flat_mean'] == 20
    second = capture()
    for key in ('days', 'scores', 'shrink', 'spread_shadow', 'inputs'):
        assert first[key] == second[key]
    assert [(r['chance'], r['projected_totals']) for r in first['league']] == [
        (r['chance'], r['projected_totals']) for r in second['league']]
    snapshot = publish.publish(store, tmp_path/'public.json', with_extras=True, allow_stale=True)
    assert 'player-cluster' not in json.dumps(snapshot)
    assert 'cluster_mean' not in json.dumps(snapshot)
    store.close()


def test_weekly_id_calendar_chains_end_from_previous_verified_matchup(forecast_setup):
    base,client,entry,now,games,capture = forecast_setup
    # Scoring period 4 is Thursday Oct 22; ESPN score keys start this matchup at period 1, Monday Oct 19.
    base['proGamesByScoringPeriod'] = {'4':[{'date':1792796400000-86400000}]}
    def current(matchup, keys=('1','4')):
        base['status']['currentMatchupPeriod'] = matchup
        base['schedule'][0]['matchupPeriodId'] = matchup
        for side in ('home','away'):
            base['schedule'][0][side]['pointsByScoringPeriod'] = {k:0 for k in keys}
    base['settings']['scheduleSettings']['matchupPeriods'] = {'1':[1],'2':[2],'3':[3,4]}
    previous = {'matchup_id':1,'season':2027,'through':'2026-10-18'}
    current(2)
    assert simulation.forecast_window(base,2027,previous) == (date(2026,10,22),date(2026,10,25),'chained_weekly_boundary')
    current(3)
    assert simulation.forecast_window(base,2027,{**previous,'matchup_id':2})[1] == date(2026,11,1)
    # A wrong earlier Sunday must not silently shorten a merged matchup.
    with pytest.raises(ValueError, match='Matchup calendar disagrees'):
        simulation.forecast_window(base,2027,{**previous,'matchup_id':2,'through':'2026-10-11'})
    current(2)
    for change in [{'matchup_id':0},{'season':2028},{'through':'2026-10-19'},{'through':'2026-10-11'},{'through':None}]:
        with pytest.raises(ValueError, match='Matchup calendar disagrees'):
            simulation.forecast_window(base,2027,{**previous,**change})
    for keys in [(), ('3','4')]:
        current(2, keys)
        with pytest.raises(ValueError, match='Matchup calendar disagrees'):
            simulation.forecast_window(base,2027,previous)
    assert simulation.forecast_window(base,2027,previous,through=date(2026,10,24))[1:] == (date(2026,10,24),'operator_verified')


def test_empty_slate_is_an_off_day_only_when_cached_schedule_agrees(forecast_setup, monkeypatch, tmp_path):
    from courtside import publish
    base,client,entry,now,games,capture = forecast_setup
    def with_off_day(day): return {} if day == date(2026,10,24) else games(day)
    with pytest.raises(ValueError, match='Schedule unavailable or empty'):
        capture(games_for_day=with_off_day)
    assert client.calls == [None]  # no future or historical roster fetch before validation
    store = SQLiteStore()
    def cache(days, through='2027-04-30'):
        store.db.execute('INSERT OR REPLACE INTO season_schedules(season,attempted_at,captured_at,payload) VALUES(2027,?,?,?)',
            (now.isoformat(), now.isoformat(), json.dumps({'first':'2026-10-20','through':through,'days':days})))
        store.db.commit()
    cache({'2026-10-24':[5]})
    with pytest.raises(ValueError, match='Schedule unavailable or empty'):
        capture(games_for_day=with_off_day)
    cache({'2026-10-24':[]}, through='2026-10-23')
    with pytest.raises(ValueError, match='Schedule unavailable or empty'):
        capture(games_for_day=with_off_day)
    cache({'2026-10-24':[]})
    result = capture(games_for_day=with_off_day)
    off = next(d for d in result['days'] if d['date'] == '2026-10-24')
    assert off['players'] == [[],[]] and off['expected'] in ([0,0],[0.0,0.0]) and off['state'] == 'projected'
    assert result['game_days'] is None  # Earlier matchup days are missing from the cached schedule.
    cache({**{f'2026-10-{d}': [5] for d in range(20, 26)}, '2026-10-24': []})
    flags = capture(games_for_day=with_off_day)['game_days']
    assert list(flags) == [f'2026-10-{d}' for d in range(20, 26)] and sum(flags.values()) == 5 and not flags['2026-10-24']
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None): return now
    monkeypatch.setattr(simulation, 'datetime', Clock)
    assert publish.publish(store, tmp_path/'off-day.json')['matchup']['ends'] == '2026-10-25'
    store.close()


@pytest.fixture
def rollover_setup(forecast_setup):
    base, client, entry, _, games, capture = forecast_setup
    def configure(day, matchup=3, keys=()):
        period = (day-date(2026,10,20)).days+1
        base['scoringPeriodId'] = period
        base['proGamesByScoringPeriod'] = {str(period): [
            {'date': int(datetime.combine(day, datetime.min.time(), timezone.utc).timestamp()*1000)+20*3600000}]}
        base['settings']['scheduleSettings']['matchupPeriods'] = {'1':[1], '2':[2], '3':[3], '4':[4,5]}
        base['status']['currentMatchupPeriod'] = matchup
        base['schedule'][0]['matchupPeriodId'] = matchup
        for side in ('home', 'away'):
            base['schedule'][0][side]['totalPoints'] = 0
            base['schedule'][0][side]['pointsByScoringPeriod'] = {str(k):0 for k in keys}
        previous_end = day-timedelta(days=day.weekday()+1)
        store = SQLiteStore()
        store.set_preference('simulation:test', {'season':2027, 'matchup_id':matchup-1,
                                               'through':previous_end.isoformat()})
        store.close()
        return datetime.combine(day, datetime.min.time(), timezone.utc)+timedelta(hours=15)
    return base, client, games, capture, configure


@pytest.mark.parametrize('day,matchup', [(date(2026,10,26),2), (date(2026,11,2),3)])
def test_rollover_without_score_keys_saves_publishable_calendar(rollover_setup, tmp_path, day, matchup, monkeypatch):
    from courtside import publish
    base, client, games, capture, configure = rollover_setup
    now = configure(day, matchup)
    result = capture(now=now)
    assert result['matchup_start'] == result['date'] == day.isoformat()
    assert result['through'] == (day+timedelta(days=6)).isoformat()
    assert result['calendar_source'] == result['matchup_start_source'] == 'chained_weekly_boundary'
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None): return now
    monkeypatch.setattr(simulation, 'datetime', Clock)
    store = SQLiteStore()
    snapshot = publish.publish(store, tmp_path/'snapshot.json')
    assert snapshot['matchup'] == {'id':matchup, 'ends':result['through']}
    # Later own score keys can correct a saved chain; they are not hidden by it.
    base['schedule'][0]['home']['pointsByScoringPeriod'] = {str(base['scoringPeriodId']-1):0}
    assert simulation.matchup_boundary(base, result, 3) == (base['scoringPeriodId']-1, 'own_matchup_scores')
    store.close()


def test_rollover_can_bridge_only_confirmed_off_days(rollover_setup):
    base, client, games, capture, configure = rollover_setup
    day = date(2026,11,3)
    now = configure(day, keys=(15,))
    with pytest.raises(ValueError, match='Matchup calendar disagrees'):
        capture(now=now)
    store = SQLiteStore()
    store.db.execute('INSERT INTO season_schedules VALUES(2027,?,?,?)',
        (now.isoformat(), now.isoformat(), json.dumps({'first':'2026-10-20','through':'2027-04-30',
                                                     'days':{'2026-11-02':[]}})))
    store.db.commit()
    result = capture(now=now)
    assert result['matchup_start'] == '2026-11-02'
    assert result['through'] == '2026-11-08'
    # A score key before the verified previous end conflicts with the chain.
    base['schedule'][0]['home']['pointsByScoringPeriod'] = {'13':0}
    store.set_preference('simulation:test', {'season':2027,'matchup_id':2,'through':'2026-11-01'})
    with pytest.raises(ValueError, match='Matchup calendar disagrees'):
        capture(now=now)
    store.close()


def test_scoring_day_advancing_before_matchup_stays_on_short_retry(rollover_setup):
    base, client, games, capture, configure = rollover_setup
    now = configure(date(2026,11,2))
    base['status']['currentMatchupPeriod'] = base['schedule'][0]['matchupPeriodId'] = 2
    for attempt in range(6):
        assert simulation.run_once(now=now+timedelta(minutes=5*attempt)) is None
    store = SQLiteStore()
    status = store.get_preference('simulation_status:test:2027')
    assert status['reason'].startswith('RolloverPending:')
    assert status['retry_seconds'] == 300 and status['failure_count'] == 0
    assert len(client.calls) == 6
    store.close()


def test_missing_rollover_scores_fail_before_more_reads(rollover_setup):
    base, client, games, capture, configure = rollover_setup
    now = configure(date(2026,11,2))
    del base['schedule'][0]['home']['totalPoints']
    with pytest.raises(ValueError, match='Live scores unavailable'):
        capture(now=now)
    assert client.calls == [None]


def test_deterministic_failure_backoff_persists_skips_reads_and_recovers(forecast_setup, monkeypatch):
    base, client, entry, now, games, capture = forecast_setup
    assert simulation.run_once(now=now)
    def fail(**kwargs):
        client.calls.append('failed capture')
        raise ValueError('Schedule unavailable or empty for 2026-10-24; no scenario saved')
    monkeypatch.setattr(simulation, 'capture', fail)
    store = SQLiteStore()
    key = 'simulation_status:test:2027'
    for count, interval in enumerate((300,600,1200,2400,3600,3600), 1):
        assert simulation.run_once(now=now) is None
        status = store.get_preference(key)
        assert status['failure_count'] == min(count, 5)
        assert status['retry_seconds'] == interval
        assert status['last_success']
        assert f'{interval//60} minutes' in status['error']
        calls = len(client.calls)
        assert simulation.run_once(now=now+timedelta(seconds=interval-1)) is None
        assert len(client.calls) == calls
        assert simulation.retry_delay(now=now+timedelta(seconds=interval-1)) == 1
        assert simulation.report(store, now=now)['refresh']['interval_seconds'] == interval
        now += timedelta(seconds=interval)
    # A changed deterministic failure starts a fresh five-minute streak.
    def changed(**kwargs): raise ValueError('Live scores unavailable')
    monkeypatch.setattr(simulation, 'capture', changed)
    simulation.run_once(now=now)
    assert store.get_preference(key)['failure_count'] == 1
    now += timedelta(minutes=5)
    monkeypatch.setattr(simulation, 'capture', capture)
    assert simulation.run_once(now=now)
    assert store.get_preference(key) == {'last_success':now.isoformat(), 'error':None}
    assert simulation.retry_delay(now=now) == 300
    store.close()


def test_network_failures_keep_five_minute_cadence(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    client.fail = True
    for attempt in range(6):
        simulation.run_once(now=now+timedelta(minutes=5*attempt))
    store = SQLiteStore()
    status = store.get_preference('simulation_status:test:2027')
    assert status['failure_count'] == 0 and status['retry_seconds'] == 300
    assert status['next_attempt_at'] is None
    assert len(client.calls) == 6
    store.close()


def test_worker_uses_backoff_deadline_even_when_jitter_wakes_early(monkeypatch):
    calls = []
    monkeypatch.setattr(simulation, 'run_once', lambda: calls.append('capture'))
    monkeypatch.setattr(simulation, 'retry_delay', lambda: 3590)
    monkeypatch.setattr(simulation, 'jittered', lambda seconds: seconds*.8)
    monkeypatch.setattr(simulation.jobs, 'next_run', lambda name, delay: calls.append((name,delay)))
    def stop(seconds):
        calls.append(seconds)
        raise RuntimeError('stop timer')
    monkeypatch.setattr(simulation.time, 'sleep', stop)
    with pytest.raises(RuntimeError, match='stop timer'):
        simulation.worker()
    assert calls == ['capture', ('simulation',3590), 3590]


def test_manual_refresh_bypasses_backoff_and_clears_it(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    store = SQLiteStore()
    store.set_preference('simulation_status:test:2027', {
        'next_attempt_at':(now+timedelta(hours=1)).isoformat(), 'failure_count':5, 'retry_seconds':3600})
    assert simulation.run_once(now=now) is None and client.calls == []
    assert simulation.run_once(now=now, force=True)
    assert store.get_preference('simulation_status:test:2027') == {'last_success':now.isoformat(), 'error':None}
    store.close()


@pytest.mark.parametrize('deadline', ['broken', '2026-10-23T16:00:00'])
def test_invalid_backoff_deadline_does_not_block_recovery(forecast_setup, deadline):
    base, client, entry, now, games, capture = forecast_setup
    store = SQLiteStore()
    store.set_preference('simulation_status:test:2027', {'next_attempt_at':deadline})
    assert simulation.run_once(now=now)
    assert client.calls
    store.close()


def test_off_day_gap_requires_every_missing_day(rollover_setup):
    base, client, games, capture, configure = rollover_setup
    configure(date(2026,11,4), keys=())
    previous = {'season':2027, 'matchup_id':2, 'through':'2026-11-01'}
    for confirmed in (set(), {date(2026,11,2)}, {date(2026,11,3)}):
        assert simulation.chained_weekly_end(base, 2027, previous, date(2026,11,4),
            off_day=lambda day: day in confirmed) is None
    assert simulation.chained_weekly_end(base, 2027, previous, date(2026,11,4),
        off_day=lambda day: day in {date(2026,11,2), date(2026,11,3)}) == date(2026,11,8)


def test_matchup_game_days_cover_every_date_or_none():
    cached = {'2026-11-02': [1, 2], '2026-11-03': [], '2026-11-04': [3], '2026-11-05': [4]}
    slates = {date(2026, 11, 5): {}, date(2026, 11, 6): {7: {}}}
    assert simulation.matchup_game_days(cached, slates, '2026-11-02', '2026-11-06') == {
        '2026-11-02': True, '2026-11-03': False, '2026-11-04': True, '2026-11-05': False, '2026-11-06': True}
    assert simulation.matchup_game_days(cached, slates, '2026-11-02', '2026-11-07') is None
    assert simulation.matchup_game_days(cached, slates, None, '2026-11-06') is None


def test_live_draw_spread_and_pregame_stream():
    import math
    from statistics import pstdev
    from courtside.simulation import _stream, player_draws

    player = {'id': 123, 'mean': 10, 'p_play': 1}
    baseline = player_draws(player, '2026-11-08', trials=50000, cv=.5)
    rng = _stream(71, player['id'], '2026-11-08', 'points')
    sigma = math.sqrt(math.log1p(.5*.5))
    old = [10 * math.exp(sigma*rng.gauss(0, 1)-sigma*sigma/2) for _ in range(50000)]
    assert baseline == old
    live = player_draws({**player, 'remaining_fraction': .25}, '2026-11-08', trials=50000, cv=.5)
    assert pstdev(live) / pstdev(baseline) == pytest.approx(2 * (10 + 7/12) / 10, rel=.05)
    late = player_draws({**player, 'mean': .1, 'remaining_fraction': .1}, '2026-11-08', trials=50000, cv=.5)
    assert min(late) < 0
    assert sum(late)/len(late) == pytest.approx(.1, abs=.01)
    assert set(player_draws({**player, 'p_play': 0, 'remaining_fraction': .1}, '2026-11-08', trials=100)) == {0}


def test_capture_saves_finished_player_results_without_remaining_draws(forecast_setup):
    base, client, entry, now, games, capture = forecast_setup
    capture()  # Freeze a real pregame expectation before the game ends.
    def finished(day): return {5: {**games(day)[5], 'state': 'post'}}
    result = capture(games_for_day=finished, now=now+timedelta(hours=12))
    day = result['days'][0]
    assert day['players'] == [[], []]
    expected = [[{**{k: p.get(k) for k in ('id', 'actual', 'pregame_expected')}, 'finished': True}
                 for p in side] for side in result['performance'][-1]['players']]
    assert day['results'] == expected
    assert any(p['pregame_expected'] is not None for side in expected for p in side)
    store = SQLiteStore()
    saved = json.loads(store.db.execute('SELECT payload FROM simulation_replays ORDER BY captured_at DESC LIMIT 1').fetchone()[0])
    assert saved['days'][0]['results'] == expected
    store.close()


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_realized_mean_shrinks_v22_means_toward_played_games_and_the_switch_restores_them(forecast_setup, monkeypatch):
    # rostered-realized-v1 (owner 2026-11-17): matchup v2.2's per-game mean shrinks toward realized per-game.
    from courtside import breakouts, forecast_model
    base, client, entry, now, games, capture = forecast_setup
    before = capture()
    assert before['realized_mean'] == forecast_model.REALIZED_VERSION
    store = SQLiteStore()
    breakouts.init(store)
    for i in range(10):  # Simons: ten played games of 40, then a DNP that never counts.
        tip = now - timedelta(days=12 - i)
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('test', 2027, 1, f'g{i}', json.dumps({
            'event_id': f'g{i}', 'tipoff': tip.isoformat(), 'observed_at': (tip + timedelta(hours=4)).isoformat(),
            'dnp': i == 9, 'minutes': 0 if i == 9 else 30, 'stats': {'0': 0 if i == 9 else 40}})))
    store.db.commit(); store.close()
    after = capture()
    mean = lambda snap: next(i['mean'] for i in snap['inputs'] if i['id'] == 1)
    shrink = after['shrink']['factor']
    assert mean(after) == pytest.approx((9 * 40 + 10 * mean(before)) / 19)
    assert mean(after) == pytest.approx(forecast_model.realized_mean(20 * shrink, (360.0, 9)))
    monkeypatch.setenv('COURTSIDE_REALIZED_MEAN', 'off')
    off = capture()
    assert off['realized_mean'] == 'off' and mean(off) == pytest.approx(mean(before))


def test_realized_mean_is_taken_after_the_shared_shrink():
    from courtside import forecast_model
    assert forecast_model.realized_mean(20.0, None) == 20.0
    assert forecast_model.realized_mean(20.0, (300.0, 10), scale=.9) == pytest.approx((300 + 10 * 18) / 20 / .9)
    with pytest.raises(ValueError):
        import os
        os.environ['COURTSIDE_REALIZED_MEAN'] = 'maybe'
        try:
            forecast_model.realized_mean_enabled()
        finally:
            del os.environ['COURTSIDE_REALIZED_MEAN']


def test_stream_fills_reuse_the_draw_cache_with_identical_totals(monkeypatch):
    # 2026-11-23: the Plan build redrew every open start's streamer 16,225 times (250 of 407 s).
    days = [{'date': '2026-11-24', 'players': [[{'id': 1, 'mean': 30}], [{'id': 2, 'mean': 28}]]},
            {'date': '2026-11-25', 'players': [[{'id': 1, 'mean': 30}], [{'id': 2, 'mean': 28}]]}]
    streams = [{'q': .7, 'budget': 3, 'days': [{'date': d['date'], 'open': 2, 'mean': 20, 'p_play': .9} for d in days]},
               {'q': .5, 'budget': 2, 'days': [{'date': '2026-11-25', 'open': 1, 'mean': 18, 'p_play': .9}]}]
    options = dict(trials=300, seed=71, cv=.5, bias=.1, streams=streams)
    expected = simulation._trial_totals(days, [100, 95], **options)
    cache = {}
    assert simulation._trial_totals(days, [100, 95], draw_cache=cache, **options) == expected
    real, calls = simulation.player_draws, []
    monkeypatch.setattr(simulation, 'player_draws', lambda *a, **k: calls.append(a) or real(*a, **k))
    assert simulation._trial_totals(days, [100, 95], draw_cache=cache, **options) == expected
    assert calls == []
