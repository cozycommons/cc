"""Small two-sided tests for the coaching report. A label never gates a claim."""

from __future__ import annotations

import math
from collections.abc import Iterable
from itertools import groupby
from typing import Literal, TypedDict


class Evidence(TypedDict):
    p: float | None
    label: Literal["solid", "leaning", "early call"]
    n: int
    say: str


def fisher(k1: int, n1: int, k2: int, n2: int) -> float:
    """Exact fixed-margin test, summing tables no likelier than the observed one."""
    if not (0 <= k1 <= n1 and 0 <= k2 <= n2):
        raise ValueError("Successes must be between zero and the sample size.")
    k = k1 + k2
    observed = math.comb(n1, k1) * math.comb(n2, k2)
    weights = (math.comb(n1, x) * math.comb(n2, k - x)
               for x in range(max(0, k - n2), min(k, n1) + 1))
    return sum(w for w in weights if w <= observed) / math.comb(n1 + n2, k)


def games_test(pairs: Iterable[tuple[float, float]]) -> tuple[float, int, int]:
    """Exact sign test, returning p and the counts with the first value lower or higher."""
    lower = higher = 0
    for you, other in pairs:
        lower += you < other
        higher += you > other
    n = lower + higher
    p = min(1.0, 2 * sum(math.comb(n, k) for k in range(min(lower, higher) + 1)) / (1 << n))
    return p, lower, higher


def label(p: float | None, n: int = 0, *, test: str = "") -> Evidence:
    if p is None:
        return {"p": None, "label": "early call", "n": n,
                "say": "There is not enough comparable data to test this gap yet."}
    rating = "solid" if p < 0.05 else "leaning" if p < 0.25 else "early call"
    chance = "less than once" if p < 0.01 else f"about {100 * p:.0f} times"
    return {"p": p, "label": rating, "n": n,
            "say": f"{test + ', a' if test else 'A'} gap at least this unusual would show up {chance} in 100 if there were no real difference."}


def normal(z: float, n: int, test: str) -> Evidence:
    return label(math.erfc(abs(z) / math.sqrt(2)), n, test=test)


def adjust(ev: Evidence, tests: int) -> Evidence:
    """Sidak multiple-testing adjustment when picking the standout from several comparisons."""
    if tests <= 1 or ev["p"] is None:
        return ev
    p = min(1.0, 1.0 - (1.0 - min(1.0, max(0.0, ev["p"]))) ** tests)
    return label(p, ev["n"], test=f"After adjusting for checking {tests} comparisons")


def paired(pairs: Iterable[tuple[float, float]], test: str = "When each game gets one vote") -> Evidence:
    rows = list(pairs)
    p, lower, higher = games_test(rows)
    n = lower + higher
    if rows and not n:
        return {"p": 1.0, "label": "early call", "n": 0,
                "say": "Neither value was higher in any comparable game."}
    return label(p if rows else None, n, test=test)


def against(values: Iterable[float], benchmark: float | None) -> Evidence:
    """Compare game-level observations with the displayed, fixed corpus median."""
    return paired(((v, benchmark) for v in values), "Against the fixed rank benchmark") if benchmark is not None else label(None)


def rank_sum(first: list[float], second: list[float], *,
             test: str = "Comparing separate games on those agents") -> Evidence:
    """Exact permutation test of ranks, using midranks for ties."""
    if not first or not second:
        return label(None)
    if len(first) > len(second):
        first, second = second, first
    size, total = len(first), len(first) + len(second)
    ranks: list[int] = []
    observed = 0
    for _, group in groupby(sorted([(v, 1) for v in first] + [(v, 0) for v in second]), key=lambda pair: pair[0]):
        tied = [tag for _, tag in group]
        rank = 2 * len(ranks) + len(tied) + 1  # twice the midrank, so rank sums are integers
        ranks.extend([rank] * len(tied))
        observed += rank * sum(tied)
    # Count each way to choose size games by its rank sum, without enumerating each subset.
    ways: list[dict[int, int]] = [{0: 1}] + [{} for _ in range(size)]
    for i, rank in enumerate(ranks, 1):
        for j in range(min(i, size), 0, -1):
            for score, count in ways[j - 1].items():
                ways[j][score + rank] = ways[j].get(score + rank, 0) + count
    center = size * (total + 1)
    p = sum(count for score, count in ways[size].items() if abs(score - center) >= abs(observed - center))
    return label(p / math.comb(total, size), total, test=test)


def trade_rate(k: int, n: int, rate: float) -> Evidence:
    """Exact binomial tails against the fixed corpus rate, to its stored precision."""
    if rate in (0, 1):
        # A rounded corpus rate at the edge is not proof the outcome is impossible.
        return label(None, n)
    # Binomial weights in log space allow large samples without converting huge integers.
    log_n, log_hit, log_miss = math.lgamma(n + 1), math.log(rate), math.log1p(-rate)

    def log_mass(x: int) -> float:
        return log_n - math.lgamma(x + 1) - math.lgamma(n - x + 1) + x * log_hit + (n - x) * log_miss

    cutoff = log_mass(k) + 1e-10
    p = min(1.0, math.fsum(math.exp(w) for x in range(n + 1) if (w := log_mass(x)) <= cutoff))
    return label(p, n, test="Counting each trade chance separately")


def rate_gap(p1: float, n1: int, p2: float, n2: int, test: str) -> Evidence:
    """Approximate two-proportion score test for corpus rates stored rounded."""
    n = n1 + n2
    if not n1 or not n2:
        return label(None, n)
    pooled = (p1 * n1 + p2 * n2) / n
    if min(pooled, 1 - pooled) * min(n1, n2) < 5:
        return label(None, n)
    se = math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2))
    return normal((p1 - p2) / se, n, test)
