"""Timing, matching and estimand checks for the fixed three-test follow-up."""
from copy import deepcopy
from datetime import date

from research.schedule_context import followup as study
from research.schedule_context.run import build


def boxes():
    first = date(2016,1,1).toordinal()
    return [dict(d=first+i*2,game_id=i+1,season=2016,team=team,pid=team*10+player,
                 margin=(1 if team==1 else -1)*(25 if i%3==0 else 5),
                 played=True,starter=player==0,minutes=30. if player==0 else 15.,fpts=35. if player==0 else 15.)
            for i in range(40) for team in (1,2) for player in (0,1)]


def test_directional_features_exclude_current_and_future_results():
    raw = boxes()
    panel,_ = build(raw)
    before,risk = study.directional(panel,raw)
    event = before[-1]['event']
    altered = deepcopy(raw)
    for r in altered:
        if r['game_id']>=event:
            r.update(minutes=48.,fpts=90.,margin=-50 if r['team']==1 else 50)
    changed_panel,_ = build(altered)
    after,new_risk = study.directional(changed_panel,altered)
    a = [r for r in before if r['event']==event]
    b = [r for r in after if r['event']==event]
    assert a and all(x['context']==y['context'] for x,y in zip(a,b))
    assert all(x['minutes']!=y['minutes'] for x,y in zip(a,b))
    assert [(r['win'],r['loss']) for r in risk if r['event']==event] == [(r['win'],r['loss']) for r in new_risk if r['event']==event]
    assert all(0<=r['win']+r['loss']<=1 for r in risk)
    assert all(len(r['context'])==22 for r in before)


def test_directional_features_freeze_every_game_on_the_date():
    raw = boxes()
    last = max(r['d'] for r in raw)
    extra = [{**r,'game_id':1000,'minutes':48.,'fpts':90.} for r in raw if r['d']==last]
    panel,_ = build(raw)
    augmented,_ = build(raw+extra)
    before,_ = study.directional(panel,raw)
    after,_ = study.directional(augmented,raw+extra)
    assert [r['context'] for r in before] == [r['context'] for r in after]


def test_conditional_play_is_explicitly_a_different_population_and_baseline():
    panel = [dict(minutes=0.,baseline_minutes=20.,baseline_fpts=25.,base=[20/36,25/40,0,0,.8,.5,1],context=[1]),
             dict(minutes=25.,baseline_minutes=20.,baseline_fpts=25.,base=[20/36,25/40,0,0,.8,.5,1],context=[1])]
    result = study.conditional(panel)
    assert len(result)==1 and result[0]['baseline_minutes']==25.
    assert result[0]['baseline_fpts']==31.25
    assert result[0]['base'][:2]==[25/36,31.25/40]
    assert panel[1]['baseline_minutes']==20.  # Preserve the all-games reference.


def test_matching_recovers_within_player_pattern_and_rejects_other_roles():
    panel = []
    for season in (2020,2026):
        for pid in range(100):
            day = date(season,1,15).toordinal()+(pid%7)*29
            common = dict(pid=pid,season=season,starter=True,baseline_minutes=30.,baseline_fpts=30.)
            panel.extend([{**common,'d':day-7,'minutes':30.,'fpts':30.,'blowout':False,'final_margin':5},
                          {**common,'d':day,'minutes':24.,'fpts':40.,'blowout':True,'final_margin':25},
                          {**common,'d':day+3,'starter':False,'minutes':1.,'fpts':1.,'blowout':False,'final_margin':5}])
    result = study.matched(panel)
    assert result['starter_win']['stats']['minutes']['mean']==-6
    assert result['starter_win']['stats']['fpts']['mean']==10
    assert result['starter_win']['meaningful_pattern']
    assert not result['bench_mixed_loss']['meaningful_pattern']


def test_prediction_fits_only_prior_seasons(monkeypatch):
    calls = []
    def fake(train,test,target,context):
        calls.append((set(r['season'] for r in train),set(r['season'] for r in test)))
        return [1.]*len(test)
    monkeypatch.setattr(study,'fit_predict',fake)
    rows = [dict(pid=i,d=1,season=s,event=i,team=1,minutes=2.,fpts=3.)
            for s in (2015,2016,2017) for i in range(101)]
    assert study.predict(rows)
    assert calls and all(max(train)<min(test) for train,test in calls)


def test_entire_three_check_report_finishes_on_synthetic_seasons():
    raw = []
    original = boxes()
    for season in range(2013,2027):
        shift = date(season,1,1).toordinal()-date(2016,1,1).toordinal()
        raw.extend({**r,'season':season,'d':r['d']+shift,'game_id':r['game_id']+season*1000} for r in original)
    panel,_ = build(raw)
    report,rows = study.score(panel,raw)
    assert set(report['predictions'])=={'conditional_play','directional_centered'}
    assert report['directional_brier_delta']['n']>0
    assert all(set(r['checks'])=={'minutes','fpts'} for r in report['predictions'].values())
    assert rows['conditional_play'] and rows['directional_centered']
