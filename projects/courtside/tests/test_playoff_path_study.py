"""playoff-path-study-v1 helpers on synthetic inputs. No ESPN, credentials or research store."""
from datetime import date
import importlib.util
from pathlib import Path
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('playoff_path_study', ROOT / 'scripts/playoff_path_study.py')
study = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = study   # dataclasses resolve their module by name
SPEC.loader.exec_module(study)

from research.league_sim.league import OPPONENT, make_draws  # noqa: E402
from research.league_sim.projections import build_tables, preseason  # noqa: E402
from research.league_sim.synthetic import synthetic_season  # noqa: E402


def test_conference_ranks_use_only_games_before_the_day():
    # Boston (2, East) wins on Jan 1 and loses on Jan 3; Atlanta (1, East) the reverse.
    results = [(date(2030, 1, 1), 2, True), (date(2030, 1, 1), 1, False),
               (date(2030, 1, 3), 2, False), (date(2030, 1, 3), 1, True), (date(2030, 1, 3), 3, True)]
    assert study.conference_ranks(results, date(2030, 1, 2)) == {1: 2, 2: 1}
    ranks = study.conference_ranks(results, date(2030, 1, 4))
    assert ranks[1] == 1 and ranks[2] == 2 and ranks[3] == 1   # 3 (New Orleans) ranks in the West
    assert [study.conference_class(r) for r in (1, 4, 5, 6, 7, 10, 11, 15)] == \
        ['top', 'top', 'mid', 'mid', 'bubble', 'bubble', 'lottery', 'lottery']


def test_wins_needed_reads_the_smallest_total_that_reaches_each_level():
    samples = [(10.0, False)] * 60 + [(11.0, True)] * 30 + [(11.0, False)] * 30 + [(12.0, True)] * 60
    table = {str(w): {'n': n, 'p': k / n} for w, (n, k) in study.top_k_given_wins(samples).items()}
    assert table['11.0']['p'] == 0.5
    need = study.wins_needed(table, have=3, remaining=16, levels=(0.5, 0.9))
    assert need['0.5'] == {'final_wins': 11.0, 'from_remaining': 8.0, 'weekly_rate': 0.5}
    assert need['0.9']['final_wins'] == 12.0


def test_shrunk_ratio_moves_toward_one_with_little_evidence():
    assert study.shrunk_ratio(0, 0, 0, 400) == 1.0
    small = study.shrunk_ratio(after=50, before=100, before_games=10, prior_games=400)
    large = study.shrunk_ratio(after=5000, before=10000, before_games=1000, prior_games=400)
    assert 0.5 < large < small < 1.0


def test_hold_policy_pins_survive_streaming_and_never_changes_nothing():
    season = synthetic_season(seed=3)
    pre = preseason(season)
    tables = build_tables(season, pre, study.RULES)
    draws = make_draws(np.random.default_rng(0), len(tables.players), len(tables.days), study.RULES)
    cls = [{} for _ in tables.days]
    team_of = np.zeros((len(tables.days), len(tables.players)), dtype=np.int64)

    def league(switch):
        return study.HoldLeague(tables, pre, season.positions, study.RULES, draws, OPPONENT, None, record=True,
                                switch_days=switch, march={}, cls_by_day=cls, age_of={}, team_of=team_of)

    never = league(None)
    never.run()
    plain = study.League(tables, pre, season.positions, study.RULES, draws, OPPONENT, None, record=True)
    plain.run()
    assert never.log == plain.log   # 'never' is the opponents' policy, unchanged

    held = league(10)
    held.run()
    assert held.hold_log and all(i >= held.switch for i, _, _ in held.hold_log)
    pinned = {p for _, p, _ in held.hold_log}
    dropped_after = {e[4] for e in held.log if e[0] == 'swap' and e[2] == 0 and e[1] >= held.switch}
    if held.released == 0:
        assert not dropped_after & pinned
    assert held.teams[0].adds < never.teams[0].adds
