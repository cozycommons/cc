from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
import json

import pytest

from courtside import breakouts
from courtside.breakouts import (VERSION, actual_points, available_players, collect, estimate,
                                 fit, freeze, init, observe, report)
from courtside.storage import SQLiteStore
from espn.espn_client import EspnClient

NOW = datetime(2026, 10, 21, 12, tzinfo=timezone.utc)
DAY = date(2026, 10, 21)
ACCOUNT = {"id": "private-account", "season": 2027, "swid": "private-owner"}
WEIGHTS = [{"stat_id": k, "points": v} for k, v in {0:1, 13:2, 14:-1, 15:1, 16:-1, 17:1, 6:1, 3:2, 2:4, 1:4, 11:-2}.items()]


def player(pid=1):
    return {"id": pid, "fullName": f"Player {pid}", "proTeamId": 5, "injuryStatus": "ACTIVE",
            "defaultPositionId": 1, "eligibleSlots": [0, 11, 12, 13], "droppable": True,
            "stats": [{"seasonId": 2027, "statSourceId": 1, "statSplitTypeId": 0,
                       "appliedAverage": 20, "averageStats": {"28":20, "14":10, "13":4,
                       "17":2, "21":.4, "16":2.5, "15":2}}]}


def observation(**changes):
    return {"event_id": "10", "tipoff": (NOW-timedelta(days=1)).isoformat(),
            "observed_at": (NOW-timedelta(hours=20)).isoformat(), "minutes": 20,
            "fga": 10, "three_pa": 5, "fta": 2.5, "dnp": False,
            "stats": {0:20, 13:4, 14:10, 15:2, 16:2.5, 17:2, 6:3, 3:2, 2:1, 1:0, 11:1}, **changes}


def entry(pid, own=False):
    p = player(pid)
    return {"playerId": pid, "lineupSlotId": 0, "playerPoolEntry": {"player": p}} if own else {
        "id": pid, "player": p, "onTeamId": 0, "status": "FREEAGENT"}


def payload():
    return {"scoringPeriodId":2, "seasonId":2027,
            "proGamesByScoringPeriod":{"2":[{"date":int((NOW+timedelta(hours=8)).timestamp()*1000)}]},
            "teams":[{"id":3, "owners":[ACCOUNT["swid"]], "roster":{"entries":[entry(99,True)]}}],
            "settings":{"rosterSettings":{"lineupSlotCounts":{"0":1,"12":1,"13":1}},
                        "scoringSettings":{"scoringItems":[{"statId":w["stat_id"],"points":w["points"]} for w in WEIGHTS]}}}


def card(pid, **changes):
    return {"id":pid, "name":f"P{pid}", "projection":20, "team":5, "position":1,
            "eligible":[0,12], "injury":"ACTIVE", "droppable":True, "slot":12,
            "lineup_locked":False, "roster_locked":False, "status":"FREEAGENT", "on_team":0, **changes}


def slates():
    return [{"date":"2026-10-22", "games":{5:{"event_id":"20", "state":"pre", "start":(NOW+timedelta(days=1)).isoformat()}}}]


def test_model_responds_to_workload_not_makes_and_labels_small_samples():
    p=player(); cold=observation(minutes=32,fga=16,three_pa=8,fta=4)
    hot={**cold,"stats":{0:1000,13:50,17:30}}
    result=estimate(p,2027,[cold],WEIGHTS)
    assert result==estimate(p,2027,[hot],WEIGHTS)
    assert result["watch"] and result["evidence_label"]=="Early watch"
    assert result["minutes_only"]==result["opportunity"]==23
    assert estimate(p,2027,[cold]*3,WEIGHTS)["evidence_label"]=="Workload watch"
    assert result["inputs"][0]["observed_at"]==cold["observed_at"]


def test_shot_opportunities_can_increase_without_more_minutes():
    result=estimate(player(),2027,[observation(fga=16,three_pa=8,fta=4)],WEIGHTS)
    assert result["minutes_only"]==20 and result["opportunity"]>20
    assert result["evidence"][1]=={"label":"Shots","prior":10,"observed":16}


def test_incomplete_shooting_uses_explicit_minutes_only_not_invented_zero():
    p=player(); p["stats"][0]["averageStats"].pop("21")
    result=estimate(p,2027,[observation(minutes=32)],WEIGHTS)
    assert result["model_kind"]=="minutes only" and result["opportunity"]==23
    assert result["evidence"][2]["prior"] is None
    assert estimate(p,2026,[],WEIGHTS) is None
    p["stats"][0]["appliedAverage"]=float('nan')
    assert estimate(p,2027,[],WEIGHTS) is None


def test_missing_history_differs_from_confirmed_dnp_and_window_is_fixed():
    empty=estimate(player(),2027,[],WEIGHTS)
    assert empty["opportunity"]==20 and empty["recent_games"]==0 and not empty["watch"]
    dnp=estimate(player(),2027,[observation(minutes=0,fga=0,three_pa=0,fta=0,dnp=True,stats={})],WEIGHTS)
    assert dnp["opportunity"]==15 and dnp["recent_games"]==1
    assert estimate(player(),2027,[observation(minutes=1000)]+[observation()]*3,WEIGHTS)["opportunity"]==20
    assert actual_points(observation(stats={}),WEIGHTS) is None
    assert actual_points(observation(dnp=True,stats={}),WEIGHTS)==0


def test_pagination_reaches_low_owned_players_and_detects_repeated_or_truncated_pages(monkeypatch):
    monkeypatch.setattr(breakouts,"PAGE_SIZE",2); calls=[]
    class Client:
        def get_available_players(self,limit,offset):
            calls.append((limit,offset)); return [entry(1),entry(2)] if offset==0 else [entry(3)]
    pool, complete=available_players(Client())
    assert [p["id"] for p in pool]==[1,2,3] and complete and calls==[(2,0),(2,2)]
    class Repeated:
        def get_available_players(self,**kwargs): return [entry(1),entry(2)]
    assert available_players(Repeated())[1] is False
    monkeypatch.setattr(breakouts,"MAX_PAGES",1)
    assert available_players(Client())[1] is False


def test_client_pagination_stays_on_read_endpoint(monkeypatch):
    c=EspnClient("not-a-cookie","not-a-cookie",1,2027); seen=[]
    def get(url,headers,what):
        seen.append((url,json.loads(headers["X-Fantasy-Filter"]))); return {"players":[]}
    monkeypatch.setattr(c,"_get",get)
    assert c.get_available_players(limit=250,offset=500)==[]
    assert seen[0][1]["players"]["offset"]==500 and "writes" not in seen[0][0]


def test_observations_are_scoped_idempotent_and_missing_is_not_zero():
    s=SQLiteStore(":memory:"); init(s); event={"event_id":"10","start":(NOW-timedelta(days=1)).isoformat()}; calls=[]
    def outcomes(e): calls.append(e); return {1:observation(),2:observation(minutes=None)}
    coverage=observe(s,ACCOUNT,[event],NOW,outcomes)
    assert coverage["pending_events"]==1 and s.db.execute('SELECT count(*) FROM breakout_games').fetchone()[0]==1
    observe(s,ACCOUNT,[event],NOW,outcomes); assert len(calls)==2
    original=s.db.execute('SELECT payload FROM breakout_games WHERE player_id=1').fetchone()[0]
    recovered=observe(s,ACCOUNT,[event],NOW+timedelta(hours=1),lambda e:{1:observation(minutes=40),2:observation()})
    assert recovered['pending_events']==0
    assert s.db.execute('SELECT payload FROM breakout_games WHERE player_id=1').fetchone()[0]==original
    observe(s,ACCOUNT,[event],NOW,outcomes); assert len(calls)==2
    observe(s,{**ACCOUNT,"season":2026},[event],NOW,outcomes); assert len(calls)==3
    observe(s,ACCOUNT,[{**event,"event_id":"20","start":(NOW+timedelta(days=1)).isoformat()}],NOW,outcomes)
    assert len(calls)==3
    missing=observe(s,ACCOUNT,[{**event,"event_id":"30"}],NOW,lambda e:{})
    assert missing["pending_events"]==1
    s.close()


@pytest.mark.parametrize('hours,state',[(0,'pre'),(-1,'pre'),(25,'pre'),(1,'in'),(1,'post')])
def test_freeze_rejects_started_future_and_outside_window(hours,state):
    s=SQLiteStore(":memory:"); init(s)
    p={"id":1,"name":"P1","availability":"FREEAGENT","injury":"ACTIVE"}
    pred=estimate(player(),2027,[observation()],WEIGHTS)
    assert not freeze(s,ACCOUNT,p,{"event_id":"20","start":(NOW+timedelta(hours=hours)).isoformat(),"state":state},pred,NOW)
    s.close()


def test_freeze_is_immutable_preserves_inputs_and_rejects_future_observation():
    s=SQLiteStore(":memory:"); init(s)
    p={"id":1,"name":"P1","availability":"FREEAGENT","injury":"ACTIVE"}; game={"event_id":"20","start":(NOW+timedelta(hours=2)).isoformat(),"state":"pre"}
    pred=estimate(player(),2027,[observation()],WEIGHTS)
    assert freeze(s,ACCOUNT,p,game,pred,NOW)
    original=report(s,ACCOUNT)["forecasts"][0]
    assert not freeze(s,ACCOUNT,p,game,{**pred,"opportunity":99},NOW)
    assert report(s,ACCOUNT)["forecasts"][0]==original
    late=estimate(player(),2027,[observation(observed_at=(NOW+timedelta(seconds=1)).isoformat())],WEIGHTS)
    assert not freeze(s,ACCOUNT,p,{**game,"event_id":"30"},late,NOW)
    assert report(s,{**ACCOUNT,"id":"other"})["forecasts"]==[]
    assert report(s,{**ACCOUNT,"season":2026})["forecasts"]==[]
    s.close()


def test_open_slot_fit_counts_congestion_position_caps_and_ir_return_condition():
    settings=payload(); roster=[card(99,slot=0),card(98,slot=13,injury="OUT")]
    congested=fit(roster,card(1,projection=10),slates(),settings,NOW)
    assert congested["gain"]==0 and congested["starts"]==0 and congested["drop"] is None
    gain=fit(roster,card(1,projection=30),slates(),settings,NOW)
    assert gain["gain"]==9.7 and gain["starts"]==1 and gain["ir_returns"]==['P98']
    assert gain['changes']['added'][0]['player_id']==1 and gain['changes']['lost'][0]['player_id']==99
    capped=deepcopy(settings); capped['settings']['rosterSettings']['positionLimits']={'1':1}
    assert fit(roster,card(1),slates(),capped,NOW)["kind"]=='review'
    assert fit(roster,card(1,status='WAIVERS'),slates(),settings,NOW)["kind"]=='review'
    roster[1]['injury']='ACTIVE'
    assert 'IR activation' in fit(roster,card(1),slates(),settings,NOW)['reason']


def test_full_roster_swap_uses_explicit_protection():
    settings=payload(); roster=[card(4683778,projection=10,slot=0,protected=True),card(99,projection=20)]
    result=fit(roster,card(1,projection=40),slates(),settings,NOW)
    assert result["drop"]=='P99' and result["gain"]==19.4
    roster[0]["protected"] = False
    assert fit(roster,card(1,projection=40),slates(),settings,NOW)["drop"] == "P4683778"


def test_end_to_end_freezes_controls_and_settles_after_membership_changes_without_touching_old_lab():
    s=SQLiteStore(":memory:"); init(s)
    s.db.execute('CREATE TABLE lab_forecasts(payload TEXT, actual REAL, settled_at TEXT, tipoff TEXT, account_id TEXT, season INTEGER, version TEXT)'); s.db.execute("INSERT INTO lab_forecasts(payload) VALUES('do not rewrite')"); s.db.commit()
    class Client:
        pool=[entry(1),entry(2)]
        def get_league(self,views): return payload()
        def get_available_players(self,**kwargs): return self.pool
    c=Client(); old={"event_id":"10","start":(NOW-timedelta(days=1)).isoformat()}
    def games(day):
        return {5:{"event_id":"20","start":(NOW+timedelta(hours=8)).isoformat(),"state":"pre"}} if day==DAY else {}
    result=collect(s,ACCOUNT,c,now=NOW,events_for_day=lambda *args:[old],outcomes_for_game=lambda e:{1:observation(minutes=36,fga=18,three_pa=9,fta=4.5),2:observation()},games_for_day=games)
    assert result['coverage']['available']==2 and result['coverage']['with_history']==2
    r=report(s,ACCOUNT); assert r['metrics']['frozen']==3 and r['metrics']['paired']==0
    assert {f['watch'] for f in r['forecasts']}=={True,False}
    c.pool=[]  # dropped/claimed players must still get outcomes
    finished={"event_id":"20","start":(NOW+timedelta(hours=8)).isoformat()}
    collect(s,ACCOUNT,c,now=NOW+timedelta(days=1),events_for_day=lambda *args:[finished],
            outcomes_for_game=lambda e:{1:observation(),2:observation(dnp=True,stats={},minutes=0,fga=0,three_pa=0,fta=0)},games_for_day=lambda day:{})
    r=report(s,ACCOUNT)
    assert r['metrics']['paired']==2 and r['metrics']['watch_paired']==1
    assert next(f for f in r['forecasts'] if f['player_id']==2)['actual']==0
    assert s.db.execute('SELECT payload FROM lab_forecasts').fetchone()[0]=='do not rewrite'
    assert ACCOUNT['id'] not in str(r) and ACCOUNT['swid'] not in str(r)
    s.close()


def test_preview_cache_and_outcomes_are_isolated_by_model_version(monkeypatch):
    s=SQLiteStore(':memory:'); init(s)
    s.set_preference(breakouts.key(ACCOUNT),{'version':VERSION,'rows':[{'name':'Old model'}]})
    assert report(s,ACCOUNT)['rows']==[{'name':'Old model'}]
    monkeypatch.setattr(breakouts,'VERSION','breakout-role-v2')
    assert report(s,ACCOUNT)['rows']==[] and report(s,ACCOUNT)['metrics']['frozen']==0
    s.close()


def test_watch_freeze_handles_owned_players_and_records_first_actionable_comparison_separately():
    s=SQLiteStore(':memory:'); init(s)
    game={'event_id':'20','start':(NOW+timedelta(hours=20)).isoformat(),'state':'pre'}
    p={'id':1,'name':'P1','availability':'Our roster','injury':'ACTIVE'}
    prediction={**estimate(player(),2027,[observation(minutes=36,fga=18,three_pa=9,fta=4.5)],WEIGHTS),'scoring':WEIGHTS,'fit':None}
    assert prediction['watch'] and freeze(s,ACCOUNT,p,game,prediction,NOW)
    assert report(s,ACCOUNT)['decision_metrics']['frozen']==0
    p['availability']='FREEAGENT'
    scenario=fit([card(99,slot=0)],card(1,projection=30),slates(),payload(),NOW)
    proposed={**prediction,'fit':scenario,'fit_window':['2026-10-22']}
    assert not freeze(s,ACCOUNT,p,game,proposed,NOW+timedelta(minutes=1))
    decision=report(s,ACCOUNT)['decisions'][0]
    assert decision['fit']['gain']==9.7 and decision['captured_at']!=(report(s,ACCOUNT)['forecasts'][0]['captured_at'])
    freeze(s,ACCOUNT,p,game,{**proposed,'fit':{**scenario,'gain':999}},NOW+timedelta(minutes=2))
    assert report(s,ACCOUNT)['decisions'][0]==decision
    # A stale calendar cannot create a hindsight roster comparison.
    stale={**proposed,'fit':{**scenario,'changes':{'added':[{'tipoff':NOW.isoformat()}],'lost':[]}}}
    assert freeze(s,ACCOUNT,{**p,'id':2},game,stale,NOW)
    assert report(s,ACCOUNT)['decision_metrics']['frozen']==1
    s.close()


@pytest.mark.parametrize('availability,injury', [('WAIVERS','ACTIVE'),('FREEAGENT','OUT'),('FREEAGENT','DAY_TO_DAY'),('FREEAGENT','ACTIVE')])
def test_unavailable_role_signals_are_not_actionable_watches(availability,injury):
    s=SQLiteStore(':memory:')
    class Client:
        def get_league(self,views):
            result=payload()
            if availability=='FREEAGENT' and injury=='ACTIVE':
                result['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']['stats']=[]
            return result
        def get_available_players(self,**kwargs):
            row=entry(1); row['status']=availability; row['player']['injuryStatus']=injury
            return [row]
    result=collect(s,ACCOUNT,Client(),now=NOW,
        events_for_day=lambda *args:[{'event_id':'10','start':(NOW-timedelta(days=1)).isoformat()}],
        outcomes_for_game=lambda e:{1:observation(minutes=36,fga=18,three_pa=9,fta=4.5)},games_for_day=lambda day:{})
    row=next(r for r in result['rows'] if r['id']==1)
    assert row['uplift']>=2 and not row['watch'] and row['evidence_label']=='Role signal · review required'
    assert report(s,ACCOUNT)['decision_metrics']['frozen']==0
    s.close()


def test_shadow_comparison_retries_missing_players_and_partial_stats_after_ownership_changes():
    s=SQLiteStore(':memory:')
    class Client:
        pool=[entry(1)]
        def get_league(self,views): return payload()
        def get_available_players(self,**kwargs): return self.pool
    c=Client(); c.pool[0]['player']['stats'][0]['appliedAverage']=30
    old={'event_id':'10','start':(NOW-timedelta(days=1)).isoformat()}
    game={'event_id':'20','start':(NOW+timedelta(hours=20)).isoformat(),'state':'pre'}
    collect(s,ACCOUNT,c,now=NOW,events_for_day=lambda *args:[old],
        outcomes_for_game=lambda e:{1:observation(minutes=36,fga=18,three_pa=9,fta=4.5)},
        games_for_day=lambda day:{5:game} if day==DAY+timedelta(days=1) else {})
    before=report(s,ACCOUNT); assert before['decision_metrics']['frozen']==1
    frozen=before['decisions'][0]; assert frozen['fit']['gain']==9.7
    c.pool=[]
    final={'event_id':'20','start':game['start']}; later=NOW+timedelta(days=2)
    def run(outcomes):
        return collect(s,ACCOUNT,c,now=later,events_for_day=lambda *args:[final],
                       outcomes_for_game=lambda e:outcomes,games_for_day=lambda day:{})
    first=run({1:observation()})  # ESPN omitted the frozen comparator entirely.
    assert first['coverage']['missing_results']==1
    assert report(s,ACCOUNT)['decision_metrics']['paired']==0
    partial=run({99:observation(stats={0:1})})
    assert partial['coverage']['missing_results']==1
    assert report(s,ACCOUNT)['decision_metrics']['paired']==0
    # Once complete, replace only the incomplete comparator; do not rewrite P1's final observation.
    last=run({1:observation(stats={**observation()['stats'],0:999}),99:observation(dnp=True,stats={},minutes=0,fga=0,three_pa=0,fta=0)})
    result=report(s,ACCOUNT)
    assert last['coverage']['missing_results']==0 and result['decision_metrics']['paired']==1
    assert result['decisions'][0]['actual_gain']==actual_points(observation(),WEIGHTS)
    assert result['decisions'][0]['fit']==frozen['fit']
    assert result['metrics']['paired']==2
    s.close()


@pytest.mark.parametrize('injury,slot',[('ACTIVE',13),('OUT',12)])
def test_ir_return_invalidates_conditional_shadow_comparison(injury,slot):
    s=SQLiteStore(':memory:'); init(s)
    roster=[card(99,slot=0),card(98,slot=13,injury='OUT')]
    p={'id':1,'name':'P1','availability':'FREEAGENT','injury':'ACTIVE'}
    pred={**estimate(player(),2027,[observation(minutes=36,fga=18,three_pa=9,fta=4.5)],WEIGHTS),'scoring':WEIGHTS,
          'fit':fit(roster,card(1,projection=30),slates(),payload(),NOW),'fit_window':['2026-10-22']}
    freeze(s,ACCOUNT,p,{'event_id':'20','start':(NOW+timedelta(hours=20)).isoformat(),'state':'pre'},pred,NOW)
    class Client:
        def get_league(self,views):
            result=payload(); occupant={**entry(98,True),'lineupSlotId':slot}
            occupant['playerPoolEntry']['player']['injuryStatus']=injury
            result['teams'][0]['roster']['entries'].append(occupant)
            return result
        def get_available_players(self,**kwargs): return []
    collect(s,ACCOUNT,Client(),now=NOW+timedelta(hours=1),events_for_day=lambda *args:[],games_for_day=lambda day:{})
    result=report(s,ACCOUNT)
    assert result['decision_metrics']['invalidated']==1 and result['decision_metrics']['paired']==0
    assert result['decisions'][0]['actual_gain'] is None
    s.close()


def test_http_read_does_not_collect_decrypt_or_allow_writes(tmp_path,monkeypatch):
    import threading
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer
    from courtside.server import Handler
    monkeypatch.setenv('COURTSIDE_DATA_DIR',str(tmp_path))
    monkeypatch.setattr(breakouts,'run_once',lambda:pytest.fail('GET must not collect'))
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
    url=f'http://127.0.0.1:{server.server_port}/api/breakouts'
    try:
        with urllib.request.urlopen(url) as response: result=json.load(response)
        assert result['read_only'] and result['rows']==[] and result['error']
        assert not (tmp_path/'credentials.key').exists()
        with pytest.raises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(urllib.request.Request(url,method='POST'))
        assert error.value.code==501
    finally:
        server.shutdown(); server.server_close(); thread.join()


def test_collector_failure_retains_last_scan_without_exposing_errors(monkeypatch):
    s=SQLiteStore(':memory:'); init(s)
    s.db.execute('INSERT INTO accounts VALUES(?,?,?,?,?)',(ACCOUNT['id'],'Test',1,2027,b'invalid cookie')); s.db.commit()
    s.set_preference(breakouts.key(ACCOUNT),{'rows':[{'name':'Retained'}],'as_of':NOW.isoformat()})
    close=s.close; monkeypatch.setattr(s,'close',lambda:None); monkeypatch.setattr(breakouts,'SQLiteStore',lambda:s)
    def fail(): raise OSError('private upstream detail')
    def stop(_): raise RuntimeError('test stop')
    monkeypatch.setattr(breakouts,'run_once',fail); monkeypatch.setattr(breakouts.time,'sleep',stop)
    with pytest.raises(RuntimeError,match='test stop'): breakouts.worker()
    result=report(s,ACCOUNT)
    assert result['rows']==[{'name':'Retained'}] and result['as_of']==NOW.isoformat()
    assert 'stale' in result['error'] and 'private upstream detail' not in str(result)
    close()


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")


def test_rival_role_freeze_covers_pundits_without_pickup_search(tmp_path, monkeypatch):
    from courtside import pundits
    store = SQLiteStore(tmp_path / 'test.sqlite3')
    init(store)
    source = payload()
    source['teams'].append({'id': 4, 'roster': {'entries': [entry(1, True)]}})
    monkeypatch.setattr(breakouts, 'fit', lambda *a, **k: pytest.fail('Rival must not enter pickup search'))
    count = breakouts.freeze_rival_roles(store, ACCOUNT, source, {99}, {1: [observation()]},
                                       slates(), WEIGHTS, NOW)
    assert count == 1
    assert pundits.role_row(store.db, 1, (NOW-timedelta(seconds=1)).isoformat()) is None
    role = pundits.role_row(store.db, 1, NOW.isoformat())
    assert role['model_kind'] == 'minutes + shots'
    result = pundits.check_mechanism({'id': 'shooting_efficiency_luck'}, 1,
        role=role, injuries=None, team=5, player_id=1, schedule=False)
    assert result['basis'] == 'stat_checked'
    assert store.db.execute('SELECT count(*) FROM breakout_decisions').fetchone()[0] == 0
