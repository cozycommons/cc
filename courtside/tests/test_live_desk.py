from copy import deepcopy

from courtside import live_desk, live_rotation
from courtside.simulation import simulate
from test_live_rotation import result, observed


def test_price_is_a_fair_probability_conversion_and_handles_boundaries():
    p=live_desk.fair_price(.6,20000)
    assert p['yes_cents']==60 and p['no_cents']==40 and p['american']==-150
    assert p['decimal']==1.67 and p['simulation_interval'][0]<60<p['simulation_interval'][1]
    assert live_desk.fair_price(0,100)['decimal'] is None
    assert live_desk.fair_price(1,100)['american'] is None


def test_coupled_scenario_order_reverses_for_an_opponent_and_keeps_input_immutable():
    p=result();original=deepcopy(p)
    obs=observed();obs['g']['players']['2']['on_court']=False
    r=live_rotation.estimate(p,obs)
    ours,theirs=r['coverage']
    assert ours['if_done_chance']<ours['if_pace_chance']
    assert theirs['if_done_chance']>theirs['if_pace_chance']
    assert len(ours['remaining_80'])==2 and r['desk']['price']['trials']==p['trials']
    assert p==original


def test_done_scenario_removes_random_negative_tail_and_ties_are_not_wins():
    p=result()
    p['days'][0]['players'][1]=[]
    p['days'][-1]['chance']=100
    r=live_rotation.estimate(p,observed())
    assert r['coverage'][0]['if_done_chance']==0
    assert r['coverage'][0]['if_pace_chance']>0
    obs=observed();obs['g']['players']['1']['fouls']=6
    r=live_rotation.estimate(p,obs)
    assert r['coverage'][0]['remaining_80']==[0,0]
    assert r['chance']==0


def test_coupled_branches_match_direct_engine_reruns_and_preserve_future_games():
    p=result()
    p['days'].append({'date':'2026-11-16','players':[[dict(id=1,mean=5,p_play=.97)],[dict(id=2,mean=4,p_play=.97)]]})
    p['days'][-1]['chance']=50
    obs=observed();obs['g']['margin']=8
    r=live_rotation.estimate(p,obs)
    for side in (0,1):
        pid=side+1
        if side==1:
            continue
        days=deepcopy(p['days']);days[0]['players'][side][0]['p_play']=0
        expected=simulate(days,p['scores'],cv=p['cv'],bias=p['bias'],trials=p['trials'],seed=p['seed'],spread=p['spread'])['by_day'][-1]
        assert abs(r['coverage'][side]['if_done_chance']-expected)<=.5
    assert p['days'][1]['players'][0][0]['mean']==5


def test_entertainment_scenarios_are_bounded_to_four_benched_players():
    p=result();obs=observed()
    p['days'][0]['players'][0]=[dict(id=i,name=str(i),mean=8,p_play=1,remaining_fraction=1/6,game_id='g') for i in range(10,16)]
    obs['g']['players']={str(i):dict(on_court=False,starter=True,minutes=30,fouls=0) for i in range(10,16)}
    r=live_rotation.estimate(p,obs)
    assert sum('if_done_chance' in row for row in r['coverage'])==4
