from courtside.market import day_lineup, evaluate
from test_radar import card, slates, NOW


def test_daily_legal_points_and_counts_share_evaluator_without_contract_changes():
    roster=[card(1,30),card(2,20),card(3,10,eligible=[4,12])]
    days=slates()
    daily=day_lineup(roster,days,{0:1},NOW,0,shrink=.9)
    assert daily['credited_starts']==1 and daily['empty_starts']==0
    assert daily['benched_games']==2 and daily['starters']==[1]
    old=evaluate(roster,days,{0:1},NOW,shrink=.9)
    assert old=={'points':daily['points'],'days':[{k:daily[k] for k in ('date','points','starters')}]}
