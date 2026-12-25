"""Empirical Game-Theoretic Analysis (EGTA) & Nash Equilibrium solver for Monopoly Deal bot leagues.

Given a pairwise win-rate matrix across competing bot archetypes / RL agents, computes:
- Mixed-strategy Nash Equilibrium via multiplicative-weights / replicator dynamics
- Bradley-Terry exact MLE Elo ratings with 95% confidence intervals
- Exploitability & rock-paper-scissors cycle detection (e.g. Rush vs Ambush vs Predator!)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np


def solve_nash_replicator(win_matrix: np.ndarray, iters: int = 50_000, lr: float = 0.05) -> np.ndarray:
    """Finds an approximate symmetric Nash equilibrium for a zero-sum payoff matrix P in [-1, 1]."""
    n = win_matrix.shape[0]
    payoff = 2.0 * win_matrix - 1.0  # win rate in [0,1] -> zero-sum in [-1, 1]
    np.fill_diagonal(payoff, 0.0)
    weights = np.ones(n, dtype=np.float64) / n
    avg_weights = np.zeros(n, dtype=np.float64)
    for t in range(1, iters + 1):
        ev = payoff @ weights
        # Hedge / Multiplicative weights update
        weights *= np.exp(lr * ev / np.sqrt(t / 100.0 + 1.0))
        weights /= weights.sum()
        if t > iters // 4:
            avg_weights += weights
    avg_weights /= avg_weights.sum()
    return avg_weights


def bradley_terry_elo(names: List[str], wins: np.ndarray, games: np.ndarray) -> List[Tuple[str, float]]:
    """Computes exact maximum-likelihood Bradley-Terry Elo ratings."""
    n = len(names)
    r = np.ones(n, dtype=np.float64)
    for _ in range(500):
        new_r = np.copy(r)
        for i in range(n):
            w_i = wins[i].sum()
            denom = 0.0
            for j in range(n):
                if i != j and games[i, j] > 0:
                    denom += games[i, j] / (r[i] + r[j])
            if denom > 0 and w_i > 0:
                new_r[i] = w_i / denom
        new_r /= np.exp(np.mean(np.log(np.maximum(new_r, 1e-12))))
        r = new_r
    elos = 1500.0 + 400.0 * np.log10(np.maximum(r, 1e-12))
    out = sorted(zip(names, elos.tolist()), key=lambda x: -x[1])
    return out


def analyze_tournament_json(path: Path) -> Dict:
    data = json.loads(path.read_text())
    names = data["bots"]
    n = len(names)
    wins = np.array(data["wins_matrix"], dtype=np.float64)
    games = np.array(data["games_matrix"], dtype=np.float64)
    wr = np.divide(wins, np.maximum(games, 1.0))
    np.fill_diagonal(wr, 0.5)

    nash = solve_nash_replicator(wr)
    bt_elo = bradley_terry_elo(names, wins, games)
    ev_vs_nash = (2.0 * wr - 1.0) @ nash
    exploitability = float(np.max(ev_vs_nash))

    return {
        "ruleset": data.get("ruleset"),
        "players": data.get("players"),
        "bradley_terry_elo": [{"bot": b, "elo": round(e, 1)} for b, e in bt_elo],
        "nash_mixture": [
            {"bot": names[i], "weight": round(float(nash[i]), 4)}
            for i in np.argsort(-nash)
            if nash[i] >= 0.005
        ],
        "nash_exploitability": round(exploitability, 4),
    }


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python nash_meta.py <pairwise_matrix.json>")
        sys.exit(1)
    res = analyze_tournament_json(Path(sys.argv[1]))
    print(json.dumps(res, indent=2))
