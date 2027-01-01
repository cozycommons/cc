import pytest

import copylint
import evidence


def test_guardian_example():
    kd = evidence.fisher(24, 52, 36, 95)
    wins = evidence.fisher(21, 38, 33, 76)
    assert kd == pytest.approx(0.381567)
    assert wins == pytest.approx(0.24141875)
    assert evidence.fisher(36, 95, 24, 52) == kd
    assert evidence.label(kd, 147)["label"] == "early call"
    assert evidence.label(wins, 114)["label"] == "leaning"


def test_game_sign_test_uses_each_game_once_and_drops_ties():
    diffs = [(8, 9), (7, 9), (2, 3), (0, 9), (8, 10), (3, 3)]
    assert evidence.games_test(diffs) == (0.0625, 5, 0)
    assert evidence.games_test((b, a) for a, b in diffs) == (0.0625, 0, 5)
    assert evidence.paired(diffs)["n"] == 5
    assert evidence.paired([(3, 3)])["p"] == 1
    assert evidence.paired([])["p"] is None


@pytest.mark.parametrize(("p", "expected"), [(0.0499, "solid"), (0.05, "leaning"),
                                             (0.2499, "leaning"), (0.25, "early call"), (None, "early call")])
def test_labels_and_copy(p, expected):
    out = evidence.label(p, 7)
    assert (out["p"], out["label"], out["n"]) == (p, expected, 7)
    assert out["say"].endswith(".")
    assert not copylint.lint_text([out["say"]])


def test_rank_sum_compares_separate_games_and_handles_ties():
    assert evidence.rank_sum([1, 2], [3, 4])["p"] == pytest.approx(1 / 3)
    assert evidence.rank_sum([1, 2], [2, 3])["p"] == pytest.approx(2 / 3)
    assert evidence.rank_sum([1, 1], [1, 1])["p"] == 1
    assert evidence.rank_sum([1], [])["p"] is None


def test_trade_rate_does_not_treat_peer_chances_as_the_owners_sample():
    out = evidence.trade_rate(9, 75, 0.1383)
    assert out["n"] == 75
    assert out["p"] == pytest.approx(0.740246)


def test_sidak_adjustment_scales_multi_comparison_evidence_and_passes_copylint():
    raw = evidence.label(0.08, 7)
    assert evidence.adjust(raw, 1) == raw
    adj = evidence.adjust(raw, 5)
    assert adj["p"] == pytest.approx(1 - 0.92 ** 5)
    assert adj["label"] == "early call" and adj["n"] == 7
    assert not copylint.lint_text([adj["say"]])
    assert evidence.adjust(evidence.label(None, 0), 5)["p"] is None
