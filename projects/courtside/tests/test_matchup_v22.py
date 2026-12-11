"""matchup v2.2: streaming credit, recent-missed availability, spread, rollback. Synthetic data only."""
from copy import deepcopy
from dataclasses import replace
import json
import sqlite3
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from courtside import forecast_model, lead_guard, simulation, streaming_credit as sc  # noqa: E402
from courtside.forecast_model import availability, recent_missed, recent_missed_play  # noqa: E402
from test_lead_guard import fixture  # noqa: E402
from test_whatif import DATES  # noqa: E402
from test_simulation import forecast_setup  # noqa: E402,F401


# -- propensity fit ----------------------------------------------------------------------------------

def test_thin_managers_shrink_to_the_league_and_heavy_ones_keep_their_rate():
    pairs = [('busy', 1, 4, 3)] * 50 + [('idle', 1, 4, 0)] * 50 + [('new', 1, 1, 1)]
    fit = sc.fit(pairs)
    busy, idle, new = (fit['teams'][t] for t in ('busy', 'idle', 'new'))
    assert busy['q'] > .6 and idle['q'] < .1          # 200 open starts each: mostly their own rate
    assert abs(new['q'] - fit['league']) < abs(1 - fit['league']) / 2   # one fill in one open start: near the league
    assert new['sd'] > busy['sd']
    assert sc.propensity(fit, 'unknown') == fit['league']


def test_no_activity_falls_back_to_the_weak_prior_and_identical_managers_pool_fully():
    assert sc.fit([])['league'] == sc.PRIOR_Q
    same = sc.fit([(t, 1, 4, 1) for t in 'abcdef' for _ in range(30)])
    assert same['k'] == sc.K_MAX
    assert len({round(r['q'], 9) for r in same['teams'].values()}) == 1


def test_fills_never_exceed_open_starts_and_weights_count_each_target_day_once():
    fit = sc.fit([('a', .5, 2, 5), ('a', .5, 2, 5)])
    assert fit['teams']['a']['fills'] == fit['teams']['a']['opens'] == 2


# -- live inputs read only what was saved before as_of ------------------------------------------------

def _store(tmp_path):
    db = sqlite3.connect(tmp_path / 'c.sqlite3')
    db.execute('CREATE TABLE accounts (id TEXT, season INTEGER)')
    db.execute("INSERT INTO accounts VALUES ('a', 2027)")
    db.execute('CREATE TABLE season_replays (account_id TEXT, season INTEGER, captured_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE lineup_days (account_id TEXT, season INTEGER, date TEXT, period INTEGER, captured_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT)')
    roster = [{'id': i, 'eligible': [0, 12], 'injury': 'ACTIVE', 'pro_team': i, 'slot': 0 if i == 1 else 12} for i in (1, 2)]
    payload = {'calendar': [{'week': 1, 'start': '2026-11-09', 'end': '2026-11-15'}], 'teams': [{'id': 7, 'name': 'Rival'}],
               'season_v2_inputs': {'rosters': [{'id': 7, 'players': roster}], 'used_matchup': {'7': 0},
                                    'slot_counts': {'0': 2, '12': 3},
                                    'schedule': {'days': {f'2026-11-{d}': [1] for d in range(9, 16)}}}}
    db.execute("INSERT INTO season_replays VALUES ('a', 2027, '2026-11-09T15:00:00+00:00', ?)", (json.dumps(payload),))
    assert db.execute('SELECT COUNT(*) FROM accounts').fetchone()[0] == 1
    return db


def _lineup(db, day, ids):
    rows = [{'id': i, 'slot': 0, 'game': True, 'points': 10.} for i in ids]
    db.execute("INSERT INTO lineup_days VALUES ('a', 2027, ?, 1, ?, ?)", (day, day + 'T12:00:00+00:00', json.dumps({'7': rows})))


def test_live_fit_reads_no_lineup_or_box_line_saved_after_as_of(tmp_path):
    db = _store(tmp_path)
    # Two slots, one healthy starter per day: one open start a day. A streamer fills it on the 10th.
    _lineup(db, '2026-11-10', [1, 99])
    _lineup(db, '2026-11-11', [1])
    early = sc.live_pairs(db, 'a', 2027, '2026-11-12T08:00:00+00:00')
    _lineup(db, '2026-11-12', [1, 98])           # a later day the early fit must not see
    assert sc.live_pairs(db, 'a', 2027, '2026-11-12T08:00:00+00:00') == early
    pairs = early[0]
    assert sum(o for _, _, o, _ in pairs) == 2 and sum(f for _, _, _, f in pairs) == 1
    tip = lambda d: f'2026-11-{d}T00:00:00+00:00'
    for d, dnp, seen in ((9, False, 10), (10, True, 11), (11, True, 13)):
        db.execute("INSERT INTO breakout_games VALUES ('a', 2027, 5, ?, ?)",
                   (str(d), json.dumps({'tipoff': tip(d), 'observed_at': tip(seen), 'dnp': dnp, 'minutes': 0 if dnp else 30})))
    assert recent_missed(db, 'a', 2027, tip(12)) == {5: 1}   # the 11th's DNP was not observed until the 13th
    assert recent_missed(db, 'a', 2027, tip(14)) == {5: 2}


def test_replay_v22_forecast_at_day_t_sees_nothing_after_t():
    from research.league_sim.league import League, make_draws
    from research.league_sim.projections import build_tables, preseason
    from research.league_sim.rules import LeagueRules
    from research.league_sim.synthetic import synthetic_season
    from research.matchup_moments.replay_v22 import MomentsV22
    rules = LeagueRules()
    season = synthetic_season(seed=3)
    pre = preseason(season)

    def forecasts(rows, cut):
        tables = build_tables(replace(season, rows=rows), pre, rules)
        league = League(tables, pre, season.positions, rules,
                        make_draws(np.random.default_rng(2), len(tables.players), len(tables.days), rules), ('market', 'stream'))
        seen = MomentsV22(trials=100)
        league.run(seen.observe)
        return [f for f in seen.pending if f['i'] <= cut], tables
    base, tables = forecasts(season.rows, 10**9)
    cut = len(tables.days) // 2
    rng = np.random.default_rng(9)
    future = [r if r.day < tables.days[cut] else replace(r, played=bool(rng.random() < .5), fpts=float(rng.normal(30, 20)))
              for r in season.rows]
    before = [f for f in base if f['i'] <= cut]
    after, _ = forecasts(future, cut)
    assert before and before == after
    assert any(f['q'][0] != sc.PRIOR_Q for f in before)   # the in-league fit moved off the prior


# -- availability ----------------------------------------------------------------------------------

def test_recent_missed_lowers_only_active_players_and_recovers_by_game():
    plain = availability('ACTIVE', '2026-11-15', '2026-11-14', next_game=True)
    assert availability('ACTIVE', '2026-11-15', '2026-11-14', next_game=True, missed=None) == plain
    first = availability('ACTIVE', '2026-11-15', '2026-11-14', next_game=True, missed=1)
    later = availability('ACTIVE', '2026-11-17', '2026-11-14', missed=1, game_index=2)
    assert first['p_play'] == pytest.approx(82 / 145) and first['availability_rule'] == 'recent_missed'
    curve = availability('ACTIVE', '2026-11-17', '2026-11-14')['p_play']
    assert later['p_play'] == pytest.approx(curve - (curve - 82 / 145) * .75 ** 2)
    assert availability('ACTIVE', '2026-11-15', '2026-11-14', next_game=True, missed=3)['p_play'] == pytest.approx(51 / 123)
    for status in ('OUT', 'DAY_TO_DAY'):
        assert (availability(status, '2026-11-15', '2026-11-14', next_game=True, missed=2)
                == availability(status, '2026-11-15', '2026-11-14', next_game=True))
    assert recent_missed_play(.9, 0, 0) == .9


# -- simulation ------------------------------------------------------------------------------------

DAYS = [{'date': d, 'players': [[{'id': 1, 'mean': 40, 'p_play': .95}], [{'id': 2, 'mean': 45, 'p_play': .95}]]}
        for d in ('2026-11-14', '2026-11-15', '2026-11-16')]


def _streams(q=(.5, .5), budget=(7, 7), open_=(1, 1)):
    return [{'q': q[s], 'budget': budget[s], 'adds_left': budget[s], 'fills_per_add': 1.,
             'days': [{'date': d['date'], 'open': open_[s], 'mean': 30., 'p_play': .945} for d in DAYS[1:]]}
            for s in range(2)]


def test_no_streams_and_unit_spread_reproduce_v2_draws_exactly():
    legacy = simulation._trial_totals(DAYS, [0, 0], trials=500)
    assert simulation._trial_totals(DAYS, [0, 0], trials=500, streams=None, spread=1.0) == legacy
    assert simulation._trial_totals(DAYS, [0, 0], trials=500, streams=_streams(q=(0, 0))) == legacy


def test_streams_add_points_variance_and_respect_the_budget():
    _, base = simulation._trial_totals(DAYS, [0, 0], trials=4000)
    points = [{}, {}]
    _, ours = simulation._trial_totals(DAYS, [0, 0], trials=4000, streams=_streams(q=(1, 0)), stream_points=points)
    assert np.mean(ours) - np.mean(base) == pytest.approx(2 * 30 * .945, rel=.05)
    assert np.std(ours) > np.std(base)
    capped = [{}, {}]
    simulation._trial_totals(DAYS, [0, 0], trials=4000, streams=_streams(q=(1, 0), budget=(1, 7)), stream_points=capped)
    assert sum(capped[0].values()) == pytest.approx(sum(points[0].values()) / 2, rel=.05)


def test_both_sides_use_one_model_so_swapping_sides_mirrors_the_credit():
    one = [{}, {}]
    simulation._trial_totals(DAYS, [0, 0], trials=3000, streams=_streams(q=(.4, .1)), stream_points=one)
    swapped = [{'date': d['date'], 'players': d['players'][::-1]} for d in DAYS]
    two = [{}, {}]
    simulation._trial_totals(swapped, [0, 0], trials=3000, streams=_streams(q=(.1, .4)), stream_points=two)
    assert sum(one[0].values()) == pytest.approx(sum(two[1].values()), rel=.08)
    assert sum(one[1].values()) == pytest.approx(sum(two[0].values()), rel=.08)


def test_narrower_spread_tightens_pregame_but_leaves_late_game_draws_almost_unchanged():
    player = {'id': 1, 'mean': 30, 'p_play': 1}
    wide = np.std(simulation.player_draws(player, 'd', trials=4000))
    narrow = np.std(simulation.player_draws(player, 'd', trials=4000, spread=.8))
    assert narrow / wide == pytest.approx(.8, rel=.03)
    late = dict(player, remaining_fraction=.1)
    ratio = np.std(simulation.player_draws(late, 'd', trials=4000, spread=.8)) / np.std(simulation.player_draws(late, 'd', trials=4000))
    assert ratio > .97


# -- lead guard --------------------------------------------------------------------------------------

def _v22(capture, q=.6, adds_left=3):
    capture = deepcopy(capture)
    capture['spread'] = forecast_model.MATCHUP_V22_SPREAD
    capture['streams'] = [sc.side([{'date': d['date'], 'players': d['players'][s]} for d in capture['days']],
                                  q=q, adds_left=adds_left, fills_per_add=1., slots_n=10,
                                  replacement={d['date']: {'mean': 25., 'p_play': .945} for d in capture['days']})
                          for s in range(2)]
    return capture


def test_lead_guard_applies_the_same_stream_model_to_both_scenarios():
    c, capture = fixture()
    v22 = _v22(capture)
    noop = lead_guard.odds_delta(v22, c, effective=DATES[0])
    assert noop['chance_delta_pp'] == 0 and noop['points_delta'] == 0
    drop = c['roster'][2]
    v2 = lead_guard.odds_delta(capture, c, drop=drop, effective=DATES[0])
    after = lead_guard.odds_delta(v22, c, drop=drop, effective=DATES[0])
    # A dropped starter's start is open now, and we would stream into part of it: the loss shrinks.
    assert v2['points_delta'] < after['points_delta'] < 0
    before, changed = lead_guard.scenarios(v22, c, None, drop, DATES[0])
    b, a = lead_guard.stream_scenarios(v22, c, None, before, changed)
    assert b[1] is a[1] and a[0]['budget'] == b[0]['budget']      # theirs untouched; a pure drop spends no add


def test_lead_guard_charges_one_of_our_adds_for_a_free_agent_add():
    c, capture = fixture()
    v22 = _v22(capture, adds_left=2)
    from test_whatif import card, PG
    add = card(500, 30, c['roster'][0]['team'], [PG])
    before, changed = lead_guard.scenarios(v22, c, add, c['roster'][2], DATES[0])
    b, a = lead_guard.stream_scenarios(v22, c, add, before, changed)
    assert (b[0]['adds_left'], a[0]['adds_left']) == (2, 1) and a[0]['budget'] == b[0]['budget'] - 1


# -- rollback ----------------------------------------------------------------------------------------

def test_rollback_switch_reproduces_matchup_v2_and_saves_v22_beside_it(forecast_setup, monkeypatch):  # noqa: F811
    capture = forecast_setup[-1]
    monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', 'v2')
    v2 = capture()
    assert v2['forecast_version'] == 'matchup-v2' and 'streams' not in v2 and 'spread' not in v2
    assert [d['chance'] for d in v2['days']] == simulation.simulate(v2['days'], v2['scores'])['by_day']
    monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', 'v2.2')
    v22 = capture()
    assert v22['forecast_version'] == 'matchup-v2.2' and v22['spread'] == forecast_model.MATCHUP_V22_SPREAD
    assert v22['shadow']['version'] == 'matchup-v2' and v22['shadow']['by_day'] == [d['chance'] for d in v2['days']]
    assert v2['shadow']['version'] == 'matchup-v2.2' and v2['shadow']['by_day'] == [d['chance'] for d in v22['days']]
    monkeypatch.delenv('COURTSIDE_MATCHUP_FORECAST')
    assert forecast_model.matchup_forecast_version() == 'matchup-v2.2'   # owner-promoted 2026-11-14
    monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', 'v3')
    with pytest.raises(ValueError):
        forecast_model.matchup_forecast_version()
