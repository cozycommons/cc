from datetime import date, datetime, timedelta, timezone

from courtside.lab import collect, freeze, init_lab, report, settle
from courtside.role_watch import PLAYER_ID, VERSION, estimate_role, history, projected_role, record_game, role_report
from courtside.storage import SQLiteStore

ACCOUNT = {"id":"ours","swid":"owner","season":2027}
NOW = datetime(2026,10,21,12,tzinfo=timezone.utc)
WEIGHTS = [{"stat_id":k,"points":v} for k,v in {0:1,13:2,14:-1,15:1,16:-1,17:1,6:1,3:2,2:4,1:4,11:-2}.items()]


def player():
    return {"id":PLAYER_ID,"fullName":"Jared McCain","proTeamId":5,"injuryStatus":"ACTIVE",
            "eligibleSlots":[0,11,12],"stats":[{"seasonId":2027,"statSourceId":1,"statSplitTypeId":0,
            "appliedAverage":20,"averageStats":{"28":20,"14":10,"13":4,"17":2,"21":.4,"16":2.5,"15":2}}]}


def observation(**changes):
    return {"event_id":"100","minutes":20,"fga":10,"three_pa":5,"fta":2.5,"stats":{},**changes}


def test_matching_opportunities_leave_forecast_unchanged_and_makes_do_not_drive_model():
    prior = projected_role(player(),2027)
    sample = observation()
    prediction = estimate_role(prior,[sample],WEIGHTS)
    assert prediction["baseline"] == prediction["minutes_only"] == prediction["opportunity"] == 20
    sample["stats"] = {0:100,13:30,17:20}  # extremely hot makes, same opportunities
    assert estimate_role(prior,[sample],WEIGHTS) == prediction
    assert estimate_role(prior,[],WEIGHTS) is None


def test_minutes_and_shots_are_not_double_counted_but_more_attempts_do_matter():
    prior = projected_role(player(),2027)
    longer = estimate_role(prior,[observation(minutes=30,fga=15,three_pa=7.5,fta=3.75)],WEIGHTS)
    assert longer["minutes_only"] == longer["opportunity"] == 22.5
    busier = estimate_role(prior,[observation(fga=14,three_pa=7,fta=3.5)],WEIGHTS)
    assert busier["minutes_only"] == 20
    assert busier["opportunity"] > 20
    assert busier["efficiency"] == longer["efficiency"]


def test_window_is_fixed_and_invalid_projection_is_not_guessed():
    prior = projected_role(player(),2027)
    samples = [observation(event_id=str(i)) for i in range(4)]
    samples[0]["fga"] = 1000
    result = estimate_role(prior,samples,WEIGHTS)
    assert result["opportunity"] == 20
    assert result["input_events"] == ["1","2","3"]
    p = player(); p["stats"][0]["averageStats"]["21"] = 0
    assert projected_role(p,2027) is None
    assert projected_role(player(),2026) is None


def test_history_is_scoped_idempotent_and_missing_minutes_are_not_zero():
    store = SQLiteStore(":memory:"); init_lab(store)
    game = {"event_id":"100","state":"post","start":(NOW-timedelta(days=1)).isoformat()}
    missing = {"stats":{},"dnp":False}
    record_game(store,ACCOUNT,game,NOW,outcomes=lambda event:{PLAYER_ID:missing})
    assert history(store,ACCOUNT) == []
    actual = {**observation(),"dnp":False,"stats":{0:20,13:7,14:9,15:0,16:0,17:6,6:2,3:2,2:1,1:0,11:2},"fga":9,"three_pa":8,"fta":0,"minutes":22}
    record_game(store,ACCOUNT,game,NOW,outcomes=lambda event:{PLAYER_ID:actual})
    original = history(store,ACCOUNT)
    record_game(store,ACCOUNT,game,NOW,outcomes=lambda event:{PLAYER_ID:{**actual,"fga":99}})
    assert history(store,ACCOUNT) == original
    assert history(store,{**ACCOUNT,"id":"another"}) == []
    assert history(store,{**ACCOUNT,"season":2026}) == []
    assert role_report(store,ACCOUNT)["games"][0]["fantasy_points"] is None
    store.set_preference("role_context:ours:2027",{"prior":projected_role(player(),2027),"scoring":WEIGHTS})
    view = role_report(store,ACCOUNT)
    assert view["games"][0]["fantasy_points"] == 37
    assert view["games"][0]["fixed_efficiency_points"] < 37
    assert store.db.execute("SELECT count(*) FROM lab_forecasts").fetchone()[0] == 0  # history is not a forecast
    store.close()


def test_new_forecasts_have_separate_identity_and_settle_without_rewriting_control():
    store = SQLiteStore(":memory:"); init_lab(store)
    p = player(); game = {"start":(NOW+timedelta(hours=8)).isoformat(),"state":"pre"}
    prediction = estimate_role(projected_role(p,2027),[observation(fga=14,three_pa=7)],WEIGHTS)
    freeze(store,ACCOUNT,2,date(2026,10,21),p,game,"Us",True,0,NOW,WEIGHTS)
    old = store.db.execute("SELECT payload FROM lab_forecasts WHERE version='minutes-v1'").fetchone()[0]
    assert freeze(store,ACCOUNT,2,date(2026,10,21),p,game,"Us",True,0,NOW,WEIGHTS,version=VERSION,prediction=prediction)
    assert store.db.execute("SELECT payload FROM lab_forecasts WHERE version='minutes-v1'").fetchone()[0] == old
    result = report(store,ACCOUNT)
    assert len(result["rows"]) == len(result["role_watch"]["forecasts"]) == 1
    p["stats"].append({"seasonId":2027,"statSourceId":0,"statSplitTypeId":5,"scoringPeriodId":2,"appliedTotal":30})
    payload = {"teams":[{"roster":{"entries":[{"playerId":PLAYER_ID,"playerPoolEntry":{"player":p}}]}}]}
    settle(store,ACCOUNT,2,payload,{5:{"state":"post"}},NOW+timedelta(hours=12))
    result = report(store,ACCOUNT)
    assert result["metrics"]["paired"] == result["role_watch"]["metrics"]["paired"] == 1
    assert result["role_watch"]["forecasts"][0]["actual"] == 30
    store.close()


def test_only_completed_past_games_enter_history_and_confirmed_dnp_is_zero():
    store = SQLiteStore(":memory:"); init_lab(store)
    result = {"stats":{},"dnp":True,"minutes":0,"fga":0,"three_pa":0,"fta":0}
    game = {"event_id":"100","state":"pre","start":(NOW-timedelta(days=1)).isoformat()}
    record_game(store,ACCOUNT,game,NOW,outcomes=lambda event:{PLAYER_ID:result})
    record_game(store,ACCOUNT,{**game,"state":"post","start":(NOW+timedelta(hours=1)).isoformat()},NOW,
                outcomes=lambda event:{PLAYER_ID:result})
    assert history(store,ACCOUNT) == []
    record_game(store,ACCOUNT,{**game,"state":"post"},NOW,outcomes=lambda event:{PLAYER_ID:result})
    assert role_report(store,ACCOUNT)["games"][0]["fantasy_points"] == 0
    assert estimate_role(projected_role(player(),2027),history(store,ACCOUNT),WEIGHTS)["adjusted_minutes"] == 15
    store.close()


def test_collector_keeps_inputs_prospective_and_role_errors_do_not_stop_old_model(monkeypatch):
    import courtside.lab as lab
    store = SQLiteStore(":memory:"); init_lab(store)
    p = player()
    entry = {"playerId":PLAYER_ID,"lineupSlotId":0,"playerPoolEntry":{"player":p}}
    base = {"scoringPeriodId":2,"status":{"currentMatchupPeriod":1},"schedule":[],
            "proGamesByScoringPeriod":{"2":[{"date":int((NOW+timedelta(hours=8)).timestamp()*1000)}]},
            "settings":{"scoringSettings":{"scoringItems":[{"statId":i["stat_id"],"points":i["points"]} for i in WEIGHTS]}},
            "teams":[{"id":3,"name":"Us","owners":["owner"],"roster":{"entries":[entry]}}]}
    class Client:
        def get_league(self,views,scoring_period_id=None):
            return {**base,"scoringPeriodId":scoring_period_id or 2}
    game = {"event_id":"100","state":"post","start":(NOW-timedelta(days=1)).isoformat()}
    record_game(store,ACCOUNT,game,NOW+timedelta(hours=1),outcomes=lambda event:{PLAYER_ID:{**observation(),"dnp":False}})
    monkeypatch.setattr(lab,"refresh_role",lambda *args:None)
    games = lambda day: {5:{"state":"pre","start":(NOW+timedelta(hours=8)).isoformat()}} if day==date(2026,10,21) else {}
    collect(store,ACCOUNT,Client(),now=NOW,games_for_day=games)
    assert len(report(store,ACCOUNT)["rows"]) == 1
    assert report(store,ACCOUNT)["role_watch"]["forecasts"] == []  # future-observed history is not usable
    def fail(*args):
        raise OSError("unavailable")
    monkeypatch.setattr(lab,"refresh_role",fail)
    collect(store,ACCOUNT,Client(),now=NOW,games_for_day=games)
    assert len(report(store,ACCOUNT)["rows"]) == 1
    assert report(store,ACCOUNT)["role_watch"]["error"]
    store.close()
