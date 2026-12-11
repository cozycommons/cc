"""Backtested fantasy league on a tiny synthetic season (research/league_sim)."""
from collections import Counter, defaultdict
from dataclasses import replace
from datetime import date
from pathlib import Path
import sys

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from research.league_sim.data import AsOf, BoxRow  # noqa: E402
from research.league_sim.league import (ANDRE_POLICIES, AUTOPILOT_POLICIES, AUTOPILOT_SHAPES, KEPT_DAYS, LONGTERM_WEIGHTS, DRAFT_STRATEGIES, DROPSCOPE_POLICIES, HOLD_DAYS, POLICIES, SWING_POLICIES, League, assign, make_draws,  # noqa: E402
                                        snake_order)
from research.league_sim.projections import build_tables, preseason  # noqa: E402
from research.league_sim.rules import POSITIONAL_SLOTS, STARTING_SLOTS, LeagueRules, eligible  # noqa: E402
from research.league_sim.synthetic import synthetic_season  # noqa: E402

RULES = LeagueRules()


@pytest.fixture(scope='module')
def world():
    season = synthetic_season(seed=3)
    pre = preseason(season)
    tables = build_tables(season, pre, RULES)
    realized = {p: float(tables.fpts[:, tables.index[p]].sum()) for p in tables.players}
    return season, pre, tables, realized


def _league(world, pairing, rep=0, record=True):
    season, pre, tables, realized = world
    draws = make_draws(np.random.default_rng(rep), len(tables.players), len(tables.days), RULES)
    return League(tables, pre, season.positions, RULES, draws, pairing, realized, record=record)


def test_as_of_view_never_returns_the_decision_day():
    rows = [BoxRow(date(2030, 1, d), 1, 1, True, 10.0) for d in (1, 2, 3)]
    view = AsOf(rows)
    assert [r.day.day for r in view.before(rows[1].day)] == [1]
    assert [r.day.day for r in view.between(rows[0].day, rows[2].day)] == [1, 2]


def test_future_box_scores_change_no_decision_before_they_happen(world):
    season, pre, tables, _ = world
    cut = len(tables.days) // 2
    cut_day = tables.days[cut]
    rng = np.random.default_rng(9)
    # Rewrite every outcome from the cut onward: production and whether the player played.
    future = [r if r.day < cut_day else replace(r, played=bool(rng.random() < .5), fpts=float(rng.normal(30, 20)))
              for r in season.rows]
    altered = replace(season, rows=future)
    assert preseason(altered) == pre
    other = build_tables(altered, pre, RULES)
    for name in ('ppg', 'avail', 'form', 'out', 'has_game', 'week_left', 'season_left',
                 'min_recent', 'min_prior', 'min_season'):
        np.testing.assert_array_equal(getattr(other, name)[:cut + 1], getattr(tables, name)[:cut + 1], err_msg=name)
    assert not np.array_equal(other.fpts[cut:], tables.fpts[cut:])

    def decisions(tb):
        draws = make_draws(np.random.default_rng(4), len(tb.players), len(tb.days), RULES)
        logs = {}
        for pairing in [('market', 'stream'), ('best_total', 'form_chaser'), ('vor', 'shrunk_picker'),
                        ('market', 'riser_stream_hold'), ('market', 'riser'),
                        ('market', 'swing_when_behind'), ('market', 'ceiling_stream'),
                        ('market', 'stream_bottom4'), ('market', 'stream_below_bar')]:
            league = League(tb, pre, season.positions, RULES, draws, pairing, record=True)
            league.run()
            logs[pairing] = [e for e in league.log if e[0] == 'draft' or e[1] <= cut]
        return logs
    assert decisions(other) == decisions(tables)


def test_preseason_reads_no_row_of_the_simulated_season(world):
    season, pre, _, _ = world
    blank = replace(season, rows=[replace(r, played=False, fpts=0.0) for r in season.rows])
    assert preseason(blank) == pre


def test_draft_is_a_legal_snake(world):
    season, _, tables, _ = world
    league = _league(world, ('vor', 'none'))
    order = snake_order(league.draws, RULES)
    first = order[:RULES.teams]
    assert sorted(first) == list(range(RULES.teams))
    for rnd in range(RULES.roster):
        chunk = order[rnd * RULES.teams:(rnd + 1) * RULES.teams]
        assert chunk == (first if rnd % 2 == 0 else first[::-1])
    picks = [p for team in league.teams for p in team.roster]
    assert len(picks) == len(set(picks)) == RULES.teams * RULES.roster
    for team in league.teams:
        assert len(team.roster) == RULES.roster
        assert len(assign(team.roster, POSITIONAL_SLOTS, season.positions)) == len(POSITIONAL_SLOTS)
        assert sum(season.positions[p] == 'C' for p in team.roster) <= RULES.max_centers


def _replay(league):
    """Rosters per day reconstructed from the transaction log."""
    rosters = {e[1]: list(e[2]) for e in league.log if e[0] == 'draft'}
    lineups, swaps = [], defaultdict(list)
    for e in league.log:
        if e[0] == 'swap':
            _, i, k, add, drop = e
            rosters[k][rosters[k].index(drop)] = add
            swaps[(k, league.t.period_of[i])].append(e)
        elif e[0] == 'lineup':
            lineups.append((e[1], e[2], dict(e[3]), list(rosters[e[2]])))
    return lineups, swaps


@pytest.mark.parametrize('policy', POLICIES + ANDRE_POLICIES[1:] + SWING_POLICIES[1:] + DROPSCOPE_POLICIES[1:]
                         + tuple(AUTOPILOT_POLICIES))
def test_lineups_are_legal_and_the_add_budget_holds(world, policy):
    season, _, tables, _ = world
    league = _league(world, ('market', policy))
    league.run()
    lineups, swaps = _replay(league)
    for i, k, owner, roster in lineups:
        started = list(owner.values())
        assert len(started) == len(set(started)) <= len(STARTING_SLOTS)
        for slot, p in owner.items():
            assert p in roster
            assert STARTING_SLOTS[slot] in eligible(season.positions[p])
            assert tables.has_game[i, tables.index[p]]
    for (k, period), done in swaps.items():
        per = tables.periods[period]
        assert len(done) <= RULES.adds_per_game_day * (per.end - per.start + 1)
    used = Counter(len(v) for v in swaps.values())
    assert used, 'opponents stream, so some adds happen'
    # Streaming opponents do exhaust a week's budget, so the cap is binding, not decorative.
    assert any(len(done) == tables.periods[p].end - tables.periods[p].start + 1 for (_, p), done in swaps.items())
    for p in league.rostered:
        assert sum(p in team.roster for team in league.teams) == 1


def test_oracle_draft_beats_every_real_strategy(world):
    def mean_points(draft):
        return np.mean([_league(world, (draft, 'stream'), rep, record=False).run().regular_points
                        for rep in range(6)])
    oracle = mean_points('oracle')
    for draft in DRAFT_STRATEGIES:
        assert oracle > mean_points(draft), draft


def test_report_builds_from_replication_rows(world, tmp_path, monkeypatch):
    from research.league_sim import run
    season, pre, tables, realized = world
    monkeypatch.setattr(run, 'PAIRINGS', [('market', 'stream'), ('best_total', 'stream'), ('market', 'none'), ('best_total', 'none'),
                                          ('oracle', 'stream')])
    monkeypatch.setattr(run, 'DRAFT_STRATEGIES', ('market', 'best_total'))
    monkeypatch.setattr(run, 'POLICIES', ('stream', 'none'))
    monkeypatch.setattr(run, 'PROTOCOL', {**run.PROTOCOL, 'seasons_dev': [1, 2], 'holdout': 3})
    run._init({s: (tables, pre, season.positions, realized) for s in (1, 2, 3)})
    rows = [row for s in (1, 2, 3) for rep in range(3) for row in run._replicate((s, rep))]
    summary = run.summarize(rows)
    base = summary['pairings']['market+stream']
    assert base['diff'][0] == 0 and summary['holdout'] == 3
    assert summary['pairings']['oracle+stream']['diff'][0] > 0
    run.write_report(summary, rows, tmp_path / 'r.md', 'test')
    assert 'leaky ceiling' in (tmp_path / 'r.md').read_text()


@pytest.mark.parametrize('policy', ['stream_hold', 'riser', 'riser_stream_hold'])
def test_andre_policies_keep_their_own_adds_for_the_hold(world, policy):
    """andre-policies-v1: the focal team never drops a player it added fewer than HOLD_DAYS days ago."""
    league = _league(world, ('market', policy))
    league.run()
    added = {}
    for e in league.log:
        if e[0] == 'swap' and e[2] == 0:
            _, i, _, add, drop = e
            assert i - added.get(drop, -HOLD_DAYS) >= HOLD_DAYS
            added[add] = i
    if policy.startswith('riser'):
        assert added, 'synthetic minutes swing enough for some riser add'


def test_swing_policies_change_play_only_on_their_own_days(world):
    """swing-policies-v1: Z = 0 days rank exactly like stream; ceiling always differs; comebacks are a subset."""
    plain = _league(world, ('market', 'stream'))
    base = plain.run()
    late = _league(world, ('market', 'swing_late_behind'))
    result = late.run()
    assert 0 <= result.comebacks <= result.late_behind and 0 <= base.comebacks <= base.late_behind
    swung = {i for (i, k), z in late._zday.items() if k == 0 and z}
    first = min(swung) if swung else len(world[2].days)
    # Until the first swing day the two focal teams make identical moves and lineups.
    same = lambda log: [e for e in log if e[0] != 'draft' and e[1] < first and (e[0] != 'swap' or e[2] == 0)]
    plain_log = _league(world, ('market', 'stream')); plain_log.run()
    late_log = _league(world, ('market', 'swing_late_behind')); late_log.run()
    assert same(plain_log.log) == same(late_log.log)
    ceiling = _league(world, ('market', 'ceiling_stream'))
    ceiling.run()
    assert all(z == 1.0 for (i, k), z in ceiling._zday.items() if k == 0)


def test_drop_scope_streams_drop_only_inside_their_scope_and_reach_past_bottom_two(world):
    """drop-scope-v1: bottom-N drops rank within the N lowest by rest-of-season value; below_bar drops sit under the bar."""
    season, pre, tables, realized = world
    reach = {}
    for policy, scope in (('stream', 2), ('stream_bottom4', 4), ('stream_below_bar', 'bar')):
        ranks = []

        class Checked(League):
            def _swap(self, i, k, add, drop):
                if k == 0:
                    order = sorted(self.teams[0].roster, key=lambda p: (self._ros(i, p), p))
                    ranks.append(order.index(drop) + 1)
                    if scope == 'bar':
                        assert self._ros(i, drop) < self._bar(i)
                    else:
                        assert order.index(drop) < scope
                super()._swap(i, k, add, drop)
        draws = make_draws(np.random.default_rng(0), len(tables.players), len(tables.days), RULES)
        Checked(tables, pre, season.positions, RULES, draws, ('market', policy), realized).run()
        assert ranks, f'{policy} streams'
        reach[policy] = max(ranks)
    assert reach['stream'] <= 2 and max(reach['stream_bottom4'], reach['stream_below_bar']) > 2


def test_punishment_hands_our_drops_to_rivals_with_the_same_draw_under_every_policy(world):
    """drop-scope-punish-v1: at rate 1 every focal drop still free after the lag lands on a rival's roster;
    rate 0 changes nothing; the rival for a given (player, day) is the same whichever policy dropped him."""
    season, pre, tables, realized = world
    draws = make_draws(np.random.default_rng(0), len(tables.players), len(tables.days), RULES)
    run = lambda policy, punish: League(tables, pre, season.positions, RULES, draws, ('market', policy), realized,
                                        record=True, punish=punish)
    plain, zero = run('stream', None), run('stream', [{'below': None, 'rate': 0.0, 'lag_days': 1}])
    assert plain.run().regular_points == zero.run().regular_points and zero.sniped == 0
    rivals = {}
    for policy in ('stream', 'stream_below_bar'):
        harsh = run(policy, [{'below': None, 'rate': 1.0, 'lag_days': 1}])
        result = harsh.run()
        snipes = [e for e in harsh.log if e[0] == 'snipe']
        assert result.sniped == len(snipes) > 0
        drops = {(e[1], e[4]) for e in harsh.log if e[0] == 'swap' and e[2] == 0}
        for _, i, rival, p, out in snipes:
            assert rival != 0 and (i - 1, p) in drops
            assert rivals.setdefault((i, p), rival) == rival


@pytest.mark.parametrize('policy', ['auto2', 'auto3', 'auto2_gain5', 'auto4_gain5_cap2'])
def test_autopilot_shape_swaps_once_a_day_inside_its_spots_and_clears_its_gain(world, policy):
    """autopilot-knobs-v1/v2: at most its focal swaps a day, the drop among the N lowest by rest-of-season value, the add's
    week value at least MIN_GAIN over the drop's and still ahead at 80%."""
    season, pre, tables, realized = world
    spots, gain, per_day = AUTOPILOT_SHAPES[policy]
    days = Counter()

    class Checked(League):
        def _swap(self, i, k, add, drop):
            if k == 0:
                days[i] += 1
                order = sorted(self.teams[0].roster, key=lambda p: (self._ros(i, p), p))
                assert order.index(drop) < spots
                assert self._week(i, add) >= self._week(i, drop) + gain and 0.8 * self._week(i, add) > self._week(i, drop)
            super()._swap(i, k, add, drop)
    draws = make_draws(np.random.default_rng(0), len(tables.players), len(tables.days), RULES)
    Checked(tables, pre, season.positions, RULES, draws, ('market', policy), realized).run()
    assert days and max(days.values()) <= per_day


@pytest.mark.parametrize('policy', ['lt_w05'])
def test_longterm_blend_ranks_and_gates_on_week_plus_weighted_rest_of_season(world, policy):
    """autopilot-longterm-v1: same spots and cap as the promoted shape, but every add/drop comparison uses
    week + w x rest-of-season; kept finds count adds still rostered after KEPT_DAYS."""
    season, pre, tables, realized = world
    spots, gain, per_day = AUTOPILOT_SHAPES[policy]
    w = LONGTERM_WEIGHTS[policy]
    days, seen = Counter(), []

    class Checked(League):
        def _swap(self, i, k, add, drop):
            if k == 0:
                days[i] += 1
                v = lambda p: self._week(i, p) + w * self._ros(i, p)
                order = sorted(self.teams[0].roster, key=lambda p: (self._ros(i, p), p))
                assert order.index(drop) < spots
                assert v(add) >= v(drop) + gain and 0.8 * v(add) > v(drop)
                seen.append((i, add))
            super()._swap(i, k, add, drop)
    draws = make_draws(np.random.default_rng(0), len(tables.players), len(tables.days), RULES)
    league = Checked(tables, pre, season.positions, RULES, draws, ('market', policy), realized)
    result = league.run()
    assert days and max(days.values()) <= per_day
    last = len(tables.days) - 1
    focal = league.teams[0]
    assert result.kept == sum(1 for p in focal.roster if p in focal.added and last - focal.added[p] >= KEPT_DAYS)
    assert result.playoff_points >= 0


def test_deadweek_next_left_counts_the_next_period_and_pivots_only_on_trigger_days(world):
    """deadweek-v1: next_left is today's club's games in the next period; a lastday pivot swaps only on a regular
    period's final game day, inside the bottom 3 spots, never a starter, and clears +5 and 80% on next week's value."""
    from research.league_sim.deadweek import DeadWeekLeague
    season, pre, tables, realized = world
    for i in (0, len(tables.days) // 2):
        nxt = tables.periods[tables.period_of[i] + 1]
        # Synthetic players never change clubs, so the next period's own schedule rows must agree.
        expected = tables.has_game[nxt.start:nxt.end + 1].sum(axis=0)
        assert np.array_equal(tables.next_left[i], expected) and expected.any()
    last = tables.periods[-1]
    assert not tables.next_left[last.start:last.end + 1].any()
    swaps = []

    class Checked(DeadWeekLeague):
        def _pivot(self, i, margin, scope, per_day, accept):
            period = self.t.periods[self.t.period_of[i]]
            assert i == period.end and period.kind == 'regular'
            before = list(self.teams[0].roster)
            starters = set(self.lineup(i, before).values())
            super()._pivot(i, margin, scope, per_day, accept)
            for drop in set(before) - set(self.teams[0].roster):
                order = sorted(before, key=lambda p: (self._ros(i, p), p))
                assert order.index(drop) < scope and drop not in starters
                swaps.append(drop)
    draws = make_draws(np.random.default_rng(0), len(tables.players), len(tables.days), RULES)
    league = Checked(tables, pre, season.positions, RULES, draws, ('market', 'sw_healthy'), realized,
                     variant={'kind': 'lastday', 'draws': 64})
    league.run()
    assert league.trigger_days > 0 and league.pivot_adds == len(swaps)
