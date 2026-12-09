import json
import sqlite3
from datetime import datetime, timezone
from types import SimpleNamespace

from courtside import limbo

NOW = datetime(2026, 11, 15, 4, 0, tzinfo=timezone.utc)   # Nov 14 Pacific


def test_curve_censors_and_continues_at_the_tail_hazard():
    pairs = [(2, 60)] * 6 + [(20, 60)] * 2 + [(None, 60)] * 2
    c = limbo.fit_curve(pairs)
    assert c['n'] == 10 and c['returned'] == 8
    assert limbo.survival(c, 1) == 1.0 and limbo.survival(c, 2) == 0.4
    # Fewer than five at risk after day 2: the curve continues at days-14+ events / exposure.
    assert c['last'] == 2 and c['tail'] == round(2 / (2*7 + 2*47), 6)
    assert 0 < limbo.survival(c, 30) < limbo.survival(c, 3) < 0.4


def test_p_back_conditions_on_days_already_out():
    c = limbo.fit_curve([(3, 100)] * 50 + [(None, 100)] * 50)
    assert limbo.p_back(c, 10, 0) == 0.5
    assert limbo.p_back(c, 10, 4) == 0.0      # past the returners, only the never-back remain


def test_never_back_pivots_now_and_a_quick_return_holds():
    gone = limbo.fit_curve([(None, 120)] * 20)
    assert limbo.pivot_day(gone, 30, 22, 0.47, 120) == 0
    soon = limbo.fit_curve([(2, 120)] * 20)
    gap, tau = limbo.hold_gap(soon, 30, 22, 0.47, 120, 0)
    assert gap > 0 and limbo.pivot_day(soon, 30, 22, 0.47, 120) > 0
    # Below replacement after return there is nothing to wait for.
    assert limbo.pivot_day(soon, 20, 22, 0.47, 120) == 0


def _db():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE absence_runs (seq INTEGER PRIMARY KEY, run_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE news_classifications (seq INTEGER PRIMARY KEY, call_key TEXT, player_id INTEGER, '
               'classified_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE autopilot_hold_lists (seq INTEGER PRIMARY KEY, account_id TEXT, season INTEGER, '
               'computed_at TEXT, run_id TEXT, content_hash TEXT, payload TEXT)')
    record = {'id': 7, 'name': 'Dejounte Murray', 'role': 'ours', 'onset': '2026-11-13', 'last_played': '2026-11-11',
              'espn': {'status': 'Out', 'type': 'Ankle', 'return_date': '2026-11-20'},
              'news': {'status_class': 'away_from_team'}, 'non_injury': {'category': 'not_with_team', 'source': 'news'}}
    db.execute('INSERT INTO absence_runs (run_at,payload) VALUES (?,?)',
               ('2026-11-15T03:00:00+00:00', json.dumps({'records': [record]})))
    db.execute('INSERT INTO news_classifications (call_key,player_id,classified_at,payload) VALUES (?,?,?,?)',
               ('k', 7, '2026-11-15', json.dumps({'status_class': 'away_from_team',
                                                  'summary': 'He asked for a trade and will sit until moved.'})))
    db.execute('INSERT INTO autopilot_hold_lists (account_id,computed_at,run_id,content_hash,payload) VALUES (?,?,?,?,?)',
               ('a', '2026-11-14', 'r', 'h', json.dumps({'replacement': {'level': 21.81},
                                                       'players': [{'id': 7, 'value': 29.49}]})))
    return SimpleNamespace(db=db)


def test_a_trade_request_uses_the_sitting_cases_holds_in_ir_and_names_cases():
    report = limbo.report(_db(), NOW)
    [p] = report['players']
    assert p['category'] == 'sitting' and p['days_in_limbo'] == 1 and p['slot'] == 'ir'
    assert p['verdict'] == 'hold' and p['ir']['C'] == 0.0 and p['ir']['H'] > 0
    assert p['bench']['verdict'] in ('pivot now',) or p['bench']['verdict'].startswith('pivot on')
    assert p['bench']['H'] >= p['bench']['C']
    assert 3 <= len(p['cases']) <= 8 and all(c['display'] for c in p['cases'])
    assert p['cases'][0]['mode'] == 'sitting' and 'trade request' in p['cases'][0]['mechanism']
    assert 'Dejounte Murray' in limbo.text(report)


def test_murray_shows_both_curves_with_bands_and_the_other_injury_reading():
    [p] = limbo.report(_db(), NOW)['players']
    assert p['version'] == 'limbo-v1.1' and p['primary'] == 'similar'
    similar, pooled = p['curves']['similar'], p['curves']['pooled']
    assert pooled['n'] == 16 and pooled['effective_n'] == 16      # limbo-v1's pooled curve, unchanged
    assert similar['effective_n'] < similar['n']
    for c in (similar, pooled):
        for d in ('14', '30', '60'):
            lo, hi = c['band'][d]
            assert lo <= c['from_today'][d] <= hi and hi - lo > 0.1    # never a single confident number
        assert c['bench']['range'] and c['bench']['conservative_kind'] in ('pivot now', 'pivot on', 'hold')
    assert p['profile']['initiator'] == 'player' and p['alternative']['injured_at_request'] == 'real'
    weights = [c['weight'] for c in p['cases']]
    assert weights == sorted(weights, reverse=True) and p['cases'][0]['initiator'] == 'player'
    assert 'pooled v1 curve' in p['verdict_text'] and 'IR-ineligible' in p['verdict_text']


def test_initiator_dominates_the_kernel_and_unknowns_sit_halfway():
    live = {'initiator': 'player', 'age': 30, 'salary_tier': 'mid', 'team_motivation': 'rebuilding',
            'injured_at_request': 'listed'}
    worst_same = {'initiator': 'player', 'age': 40, 'salary_tier': 'high', 'season': 2010,
                  'team_motivation': 'contender', 'injured_at_request': 'real'}
    best_other = {**live, 'initiator': 'team', 'season': 2025}
    assert limbo.weight(worst_same, live) > limbo.weight(best_other, live) == 0.1
    assert limbo.weight({**live, 'season': 2025}, live) == 1.0
    assert limbo.weight({**live, 'season': 2025, 'injured_at_request': 'none'}, live) == 1.0   # a cover listing = none
    assert limbo.weight({**live, 'season': 2025, 'age': None}, live) == 0.75
    assert limbo.weight({**live, 'season': 2025, 'initiator': 'unconfirmed'}, live) == 0.0


def test_equal_weights_reproduce_the_unweighted_curve():
    pairs = [(2, 60)] * 6 + [(20, 60)] * 2 + [(None, 60)] * 2
    a, b = limbo.fit_curve(pairs), limbo.fit_curve(pairs, [0.4] * len(pairs))
    assert a['s'] == b['s'] and a['tail'] == b['tail'] and b['effective_n'] == 10


def test_disagreement_is_kind_or_more_than_a_week():
    now, soon, later = ({'kind': 'pivot now', 'pivot_day': 1}, {'kind': 'pivot on', 'pivot_day': 5},
                        {'kind': 'pivot on', 'pivot_day': 13})
    assert limbo._disagree(now, soon) and limbo._disagree(soon, later)
    assert not limbo._disagree(soon, {'kind': 'pivot on', 'pivot_day': 12}) and not limbo._disagree(now, now)


def test_a_stale_absence_run_shows_nobody():
    store = _db()
    store.db.execute("UPDATE absence_runs SET run_at='2026-11-10T00:00:00+00:00'")
    assert limbo.report(store, NOW)['players'] == []


def test_the_frozen_model_names_its_cases_and_curves():
    model = limbo.load_model()
    assert set(model['curves']) == {'away', 'suspension', 'sitting'}
    v1 = [c for c in model['cases'] if c['mode'] == 'sitting' and c['v1']]
    assert len(v1) == model['curves']['sitting']['n'] and all(c['sources'] for c in model['cases'])
    assert limbo.fit_curve([(c['days'], c['horizon']) for c in v1])['s'] == model['curves']['sitting']['s']
    # Every curve case has a sourced initiator; an unconfirmed one is shown but kept out.
    assert all(c['initiator'] in ('player', 'team') for c in limbo.curve_cases(model))
    assert any(c['mode'] == 'sitting' and not c['in_curve'] for c in model['cases'])


def test_the_as_is_grid_setting_is_limbo_v1_1s_kernel():
    assert limbo.kernel_for(limbo.AS_IS) == limbo.KERNEL
    off = limbo.kernel_for({**limbo.AS_IS, 'age': 'off', 'initiator': '1.0'})
    live = {'initiator': 'player', 'age': 30, 'salary_tier': 'mid', 'team_motivation': 'rebuilding',
            'injured_at_request': 'listed'}
    assert limbo.weight({**live, 'initiator': 'team', 'age': 40, 'season': 2025}, live, off) == 1.0
    assert off['unconfirmed']['age'] == 1.0     # halfway to a worst mismatch of 1.0


def test_murrays_sweep_holds_ir_everywhere_and_reports_its_shares():
    [p] = limbo.report(_db(), NOW)['players']
    s = p['sensitivity']
    assert s['settings'] == 729 and s['ir_flips'] == [] and s['ir_shares']['hold'] == 1.0
    assert s['as_is']['bench']['verdict'] == p['bench']['verdict']
    assert s['as_is']['p_back']['30'] == p['curve']['from_today']['30']
    assert abs(sum(s['bench_shares'].values()) - 1) < 0.01
    lo, hi = s['p_back']['30']
    assert lo <= s['as_is']['p_back']['30'] <= hi and s['effective_n'][0] < s['effective_n'][1]
    assert s['line'].startswith('IR hold in all 729 weightings')


def test_the_sweep_names_the_factor_that_moves_the_pivot():
    # Player-initiated cases come back fast, team-initiated never: only the initiator factor matters.
    base = {'age': 30, 'salary_tier': 'mid', 'team_motivation': 'rebuilding', 'injured_at_request': 'none',
            'season': 2024, 'horizon': 120}
    cases = [{**base, 'initiator': 'player', 'days': 5}] * 6 + [{**base, 'initiator': 'team', 'days': None}] * 30
    live = {**base, 'initiator': 'player'}
    s = limbo.sensitivity(cases, live, 0, NOW.date(), 120, 24.0, 22.0, 0.47, 'bench')['summary']
    assert s['pivot_most'] == 'initiator' and s['pivot_moved']
    assert all(s['influence'][k]['pivot_days_mean_range'] == 0 for k in s['influence'] if k != 'initiator')
    assert 'moves most with initiator' in s['line']


def test_the_comparison_shows_every_model_case_by_weight_with_reasons():
    [p] = limbo.report(_db(), NOW)['players']
    c, model = p['comparison'], limbo.load_model()
    assert len(c['rows']) + len(c['excluded']) == len(model['cases'])
    assert len(c['rows']) == len(limbo.curve_cases(model))
    weights = [r['weight'] for r in c['rows']]
    assert weights == sorted(weights, reverse=True)
    team = next(r for r in c['rows'] if r['cells']['initiator']['status'] == 'mismatch')
    assert team['cells']['initiator']['text'] == 'team ×0.1'
    assert all(x['why'] for x in c['excluded'])
    assert 'case comparison' in limbo.compare_text(limbo.report(_db(), NOW))
