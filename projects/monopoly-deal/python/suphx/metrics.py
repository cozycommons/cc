"""Calibration, ranking and paired-match statistics."""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional

import numpy as np

from .layout import BELIEF_PER_SLOT, BELIEF_TARGETS


def auroc(scores: np.ndarray, labels: np.ndarray) -> Optional[float]:
    """Chance that a random positive outranks a random negative, or None if a class is missing."""
    labels = labels.astype(bool)
    pos = int(labels.sum())
    neg = len(labels) - pos
    if not pos or not neg:
        return None
    _, inverse, counts = np.unique(scores, return_inverse=True, return_counts=True)
    ranks = np.cumsum(counts) - (counts - 1) / 2.0
    return float((ranks[inverse.reshape(-1)][labels].sum() - pos * (pos + 1) / 2) / (pos * neg))


def belief_report(probs: np.ndarray, target: np.ndarray, mask: np.ndarray,
                  jsn_prior: Optional[np.ndarray] = None) -> Dict[str, Any]:
    """AUROC per hidden-hand target over every active opponent slot."""
    probs, target, mask = (a.reshape(len(a), -1, BELIEF_PER_SLOT) for a in (probs, target, mask))
    report: Dict[str, Any] = {}
    for i, name in enumerate(BELIEF_TARGETS):
        on = mask[:, :, i] > 0
        labels, scores = target[:, :, i][on], probs[:, :, i][on].astype(np.float64)
        report[name] = {
            "auroc": auroc(scores, labels),
            "base_rate": float(labels.mean()) if len(labels) else None,
            "brier": float(np.mean((scores - labels) ** 2)) if len(labels) else None,
        }
    if jsn_prior is not None:
        on = mask[:, :, 0] > 0
        spread = np.repeat(jsn_prior[:, None], on.shape[1], axis=1)
        report["jsn"]["card_counting_auroc"] = auroc(spread[on], target[:, :, 0][on])
    return report


def calibration(probs: np.ndarray, wins: np.ndarray, games: np.ndarray, bins: int = 10) -> Dict[str, Any]:
    if not len(probs):
        return {"decisions": 0, "brier": None, "base_rate_brier": None, "ece": None, "bins": []}
    slot = np.minimum((probs * bins).astype(int), bins - 1)
    rows: List[Dict[str, Any]] = []
    error = 0.0
    for b in range(bins):
        on = slot == b
        if not on.any():
            continue
        predicted, actual = float(probs[on].mean()), float(wins[on].mean())
        error += on.mean() * abs(predicted - actual)
        rows.append({"bin": f"{b / bins:.1f}-{(b + 1) / bins:.1f}", "decisions": int(on.sum()),
                     "games": len(np.unique(games[on])), "predicted": predicted, "actual": actual})
    rate = float(wins.mean())
    return {"decisions": len(probs), "brier": float(np.mean((probs - wins) ** 2)),
            "base_rate_brier": rate * (1.0 - rate), "ece": float(error), "bins": rows}


def set_table(probs: np.ndarray, wins: np.ndarray, games: np.ndarray, my_sets: np.ndarray,
              opp_sets: np.ndarray) -> List[Dict[str, Any]]:
    rows = []
    for mine, theirs in sorted(set(zip(my_sets.tolist(), opp_sets.tolist()))):
        on = (my_sets == mine) & (opp_sets == theirs)
        rows.append({"my_sets": mine, "max_opp_sets": theirs, "decisions": int(on.sum()),
                     "games": len(np.unique(games[on])), "predicted": float(probs[on].mean()),
                     "actual": float(wins[on].mean())})
    return rows


def mean_ci(values: np.ndarray) -> Dict[str, Optional[float]]:
    """Mean and 95% half-width of independent values."""
    if not len(values):
        return {"mean": None, "ci95": None}
    half = 1.96 * float(np.std(values, ddof=1)) / math.sqrt(len(values)) if len(values) > 1 else None
    return {"mean": float(np.mean(values)), "ci95": half}


def clustered_mean_ci(values: np.ndarray, clusters: np.ndarray) -> Dict[str, Optional[float]]:
    """As `mean_ci`, for values that are only independent between clusters (decisions in games)."""
    if not len(values):
        return {"mean": None, "ci95": None}
    mean = float(np.mean(values))
    _, index = np.unique(clusters, return_inverse=True)
    sums = np.bincount(index.reshape(-1), weights=values - mean)
    n = len(sums)
    if n < 2:
        return {"mean": mean, "ci95": None}
    return {"mean": mean, "ci95": 1.96 * math.sqrt(float((sums**2).sum()) * n / (n - 1)) / len(values)}


def implied_elo(rate: float, num_players: int) -> Optional[float]:
    """Elo edge over equal opponents that would produce this win share, or None for a clean sweep."""
    if not 0.0 < rate < 1.0:
        return None
    return 400.0 * math.log10(rate * (num_players - 1) / (1.0 - rate))
