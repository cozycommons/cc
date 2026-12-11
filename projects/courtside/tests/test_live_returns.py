"""Re-entry evidence uses only bench-time features and never becomes a scoring multiplier."""
from copy import deepcopy
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from research.live_returns import run as study
from courtside.live_returns import context, evidence, seconds


def benched_player():
    return dict(starter=True, fouls=5, last_substitution={
        'direction': 'out', 'period': 4, 'clock': '4:36', 'margin': 8, 'fouls': 5})


def test_decimal_clocks_and_contexts():
    assert seconds('31.4') == 31.4
    assert seconds('4:36') == 276
    assert context(4, 276, 8, 5) == 'five_fouls_late'
    assert context(4, 276, 30, 5) == 'blowout'
    assert context(4, 276, 8, 6) is None
    assert context(2, 276, 8, 5) is None


def test_no_historical_model_or_thin_sample_gets_a_precise_return_probability():
    obs = dict(period=4, seconds_left=276, margin=8)
    player = benched_player()
    model = {'available_after': '2026-11-16T04:00:00+00:00', 'contexts': {'five_fouls_late': {'n': 3}}}
    assert evidence(obs, player, '2026-11-16T03:00:00+00:00', frozen=model)['status'] == 'unknown'
    assert evidence(obs, player, '2026-11-16T05:00:00+00:00', frozen=model)['status'] == 'thin'


def test_failed_validation_shows_counts_but_not_a_predictive_probability():
    model = {'available_after': 'a', 'source_through': 'past', 'validation': {'passed': False},
             'contexts': {'five_fouls_late': dict(n=30, returns=15, rate=.5, interval=[.3, .7], estimate=.6)}}
    r = evidence(dict(period=4, seconds_left=276, margin=8), benched_player(), 'z', frozen=model)
    assert r['returns'] == 15 and r['return_probability_at_bench'] is None


def test_return_estimate_stays_at_the_recorded_benching_not_the_current_clock():
    model = {'available_after': 'a', 'source_through': 'past', 'validation': {'passed': True},
             'contexts': {'five_fouls_late': dict(n=30, returns=15, rate=.5, interval=[.3, .7], estimate=.6)}}
    r = evidence(dict(period=4, seconds_left=120, margin=30), benched_player(), 'z', frozen=model)
    assert r['context'] == 'five_fouls_late'  # Margin at the benching was eight, not thirty.
    assert r['seconds_since_benching'] == 156 and r['return_probability_at_bench'] == .6
    assert r['basis'] == 'at_substitution'


def test_fouls_at_bench_time_do_not_include_a_future_sixth_and_offensive_turnover_is_not_double_counted(monkeypatch):
    def play(seq, kind, period, clock, ids):
        return {'sequenceNumber': str(seq), 'type': {'text': kind}, 'period': {'number': period},
                'clock': {'displayValue': clock}, 'participants': [{'athlete': {'id': p}} for p in ids],
                'homeScore': 100, 'awayScore': 92}
    plays = [play(i, 'Personal Foul', 3, '5:00', ['1']) for i in range(1, 5)]
    plays += [play(5, 'Personal Foul', 4, '4:36', ['1']),
              play(6, 'Offensive Foul Turnover', 4, '4:36', ['1']),
              play(7, 'Substitution', 4, '4:36', ['2', '1']),
              play(8, 'Substitution', 4, '2:00', ['1', '2']),
              play(9, 'Personal Foul', 4, '1:30', ['1']),
              play(10, 'End Game', 4, '0.0', [])]
    summary = {'header': {'competitions': [{'status': {'type': {'completed': True}}}]}, 'plays': plays,
               'boxscore': {'players': [{'statistics': [{'names': ['PF'], 'athletes': [
                   {'athlete': {'id': '1'}, 'starter': True, 'stats': ['6']}]}]}]}}
    monkeypatch.setattr(study, 'player_games', lambda _: {'1': {'box_minutes': 30, 'pbp_minutes': 30}})
    rows, reason = study.episodes(summary)
    assert reason is None
    assert len(rows) == 1
    assert rows[0]['fouls'] == 5 and rows[0]['context'] == 'five_fouls_late' and rows[0]['returned'] == 1
    changed = deepcopy(summary)
    changed['plays'] = [p for p in plays if p['sequenceNumber'] not in ('8', '9')]
    changed['boxscore']['players'][0]['statistics'][0]['athletes'][0]['stats'] = ['5']
    rows, _ = study.episodes(changed)
    assert rows[0]['returned'] == 0
