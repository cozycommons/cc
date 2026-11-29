from copy import deepcopy

from courtside.live_return_timing import evidence
from research.live_returns import timing


def player():
    return dict(starter=True,on_court=False,fouls=5,last_substitution=dict(direction='out',period=4,
                clock='4:36',margin=8,fouls=5))


def frozen(n=40):
    return dict(available_after='2026-11-16T04:00:00+00:00',contexts={'five_fouls_late':{
        '120':dict(n=n,returns=8,interval=[.1,.4],estimate=.22)}},validation={'passed':False})


def test_return_conditions_on_full_elapsed_bench_minutes_and_preserves_unknowns():
    obs=dict(period=4,seconds_left=120)
    value=evidence(obs,player(),'2026-11-16T05:00:00+00:00',frozen=frozen())
    assert value['landmark_seconds']==120 and value['elapsed_seconds']==156
    assert value['return_probability']==.22 and value['status']=='unproven'
    assert not value['validation_passed']
    assert evidence(obs,player(),'2026-11-16T03:00:00+00:00',frozen=frozen())['status']=='unknown'
    assert evidence(obs,player(),'2026-11-16T05:00:00+00:00',frozen=frozen(3))['status']=='thin'
    p=player();p['on_court']=True
    assert evidence(obs,p,'2026-11-16T05:00:00+00:00',frozen=frozen())['status']=='unknown'


def test_risk_sets_exclude_returns_already_observed_and_regulation_already_over():
    rows=[dict(seconds_left=300,delay=60,returned=1),dict(seconds_left=300,delay=180,returned=1),
          dict(seconds_left=300,delay=None,returned=0),dict(seconds_left=60,delay=None,returned=0)]
    risk=timing.at_risk(rows,120)
    assert [r['delay'] for r in risk]==[180,None]


def test_first_return_delay_uses_future_plays_only_as_label(monkeypatch):
    monkeypatch.setattr(timing,'episodes',lambda s:([dict(player_id='1',seconds_left=276,returned=1,
                                                         context='five_fouls_late',fouls=5)],None))
    def play(seq,kind,clock,ids):
        return dict(sequenceNumber=seq,type={'text':kind},period={'number':4},clock={'displayValue':clock},
                    participants=[{'athlete':{'id':p}} for p in ids])
    summary={'plays':[play(1,'Substitution','4:36',['2','1']),play(2,'Substitution','2:00',['1','2'])]}
    rows,_=timing.timed_episodes(summary)
    assert rows[0]['delay']==156
    changed=deepcopy(summary);changed['plays'][1]['clock']['displayValue']='1:00'
    altered,_=timing.timed_episodes(changed)
    assert altered[0]['delay']==216 and altered[0]['context']==rows[0]['context']


def test_full_validation_and_cells_on_synthetic_games():
    rows=[dict(event=str(game),start=f'{game:03}',context='normal_late',seconds_left=360,
               returned=int(i%2==0),delay=60 if i%2==0 else None)
          for game in range(40) for i in range(10)]
    cells=timing.cells(rows)
    assert cells['normal_late']['120']['returns']==0
    report=timing.validate(rows)
    assert report['n']>=100 and report['gap']<0


def test_repeated_context_benching_does_not_borrow_first_episode_estimates():
    p=player();p['last_substitution']['context_episode']=2
    assert evidence(dict(period=4,seconds_left=120),p,'2026-11-16T05:00:00+00:00',frozen=frozen())['status']=='unknown'
