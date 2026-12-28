"""Synthetic `MDSX1` file for checking the pipeline without the Rust binary."""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .layout import ACT_DIM, ACTION_KINDS, BELIEF_DIM, BELIEF_PER_SLOT, OBS_DIM, ORACLE_DIM, RULESETS
from .vec_env import HEADER, MAGIC, RECORD


def write_synthetic(path: Path, ruleset: str = "no_mercy", num_players: int = 2, games: int = 120,
                    seed: int = 7) -> Path:
    """Random states where the best action, the winner and the beliefs can be learned from `obs`."""
    rng = np.random.default_rng(seed)
    records = []
    for _ in range(games):
        winner = int(rng.integers(-1, num_players)) if rng.random() < 0.1 else int(rng.integers(num_players))
        for turn in range(1, int(rng.integers(6, 20))):
            seat = (turn - 1) % num_players
            n = int(rng.integers(2, 14))
            obs = rng.random(OBS_DIM, np.float32)
            obs[0] = float(winner == seat)
            acts = np.zeros((n, ACT_DIM), np.float32)
            acts[np.arange(n), rng.integers(len(ACTION_KINDS), size=n)] = 1.0
            acts[:, 41] = rng.random(n)
            active = (num_players - 1) * BELIEF_PER_SLOT
            mask = (np.arange(BELIEF_DIM) < active).astype(np.float32)
            belief = (obs[100:100 + BELIEF_DIM] > 0.7).astype(np.float32) * mask
            records.append(RECORD.pack(n, int(acts[:, 41].argmax()), seat, winner, turn // 7, turn // 6, turn, int(rng.random() < 0.05)))
            for array in (obs, rng.random(ORACLE_DIM, np.float32), belief, mask, acts):
                records.append(array.astype("<f4").tobytes())
    path.parent.mkdir(parents=True, exist_ok=True)
    header = HEADER.pack(MAGIC, 1, RULESETS.index(ruleset), num_players, OBS_DIM, ORACLE_DIM, BELIEF_DIM, ACT_DIM,
                         len(records) // 6)
    path.write_bytes(header + b"".join(records))
    return path
