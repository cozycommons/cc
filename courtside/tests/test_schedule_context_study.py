"""Check information timing and a real out-of-season predictive contrast before scoring."""
from copy import deepcopy
from datetime import date

import numpy as np

from research.schedule_context.run import build, fit_predict


def boxes():
    rows = []
    first = date(2016, 1, 1).toordinal()
    for i in range(40):
        for team in (1, 2):
            for pid in range(team*10, team*10+3):
                rows.append(dict(d=first+i*2, game_id=i+1, season=2016, team=team, pid=pid,
                    margin=(1 if team == 1 else -1)*(25 if i%3 == 0 else 5),
                    played=True, starter=pid%3 != 0, minutes=30., fpts=35.))
    return rows


def test_current_game_outcomes_cannot_change_its_features_or_probability():
    data = boxes()
    panel, games = build(data)
    event = panel[-1]['event']
    changed = deepcopy(data)
    for r in changed:
        if r['game_id'] >= event:
            r.update(minutes=2., fpts=1., margin=50 if r['team'] == 1 else -50)
    altered, risk = build(changed)
    before = [r for r in panel if r['event'] == event]
    after = [r for r in altered if r['event'] == event]
    assert before and len(before) == len(after)
    for a,b in zip(before, after):
        assert (a['base'],a['context'],a['probability']) == (b['base'],b['context'],b['probability'])
        assert a['minutes'] != b['minutes']
    assert [r['probability'] for r in games if r['event'] == event] == [r['probability'] for r in risk if r['event'] == event]


def test_same_date_games_are_all_frozen_before_updates():
    data = boxes()
    last = max(r['d'] for r in data)
    extra = [{**r, 'game_id': 1000, 'minutes': 48., 'fpts': 90.} for r in data if r['d'] == last]
    panel, _ = build(data)
    altered, _ = build(data+extra)
    assert [r for r in panel if r['d'] < last] == [r for r in altered if r['d'] < last]
    assert [r['base'] for r in panel if r['d'] == last] == [r['base'] for r in altered if r['d'] == last]


def test_missing_player_at_next_team_game_scores_zero():
    data = boxes()
    panel, _ = build(data)
    chosen = panel[-1]
    data = [r for r in data if not (r['game_id'] == chosen['event'] and r['pid'] == chosen['pid'])]
    changed, _ = build(data)
    actual = next(r for r in changed if r['event'] == chosen['event'] and r['pid'] == chosen['pid'])
    assert actual['minutes'] == actual['fpts'] == 0


def test_context_recovers_a_planted_effect_out_of_sample_without_test_labels():
    rng = np.random.default_rng(1126)
    def rows(n):
        return [dict(base=[0.,1.], context=[float(x)], baseline_minutes=25., minutes=25.+5*x)
                for x in rng.normal(size=n)]
    train, test = rows(1000), rows(300)
    baseline = fit_predict(train, test, 'minutes', False)
    candidate = fit_predict(train, test, 'minutes', True)
    y = np.array([r['minutes'] for r in test])
    assert np.abs(candidate-y).mean() < np.abs(baseline-y).mean()/3
    changed = [{**r, 'minutes': 1000.} for r in test]
    assert np.allclose(candidate, fit_predict(train, changed, 'minutes', True))
