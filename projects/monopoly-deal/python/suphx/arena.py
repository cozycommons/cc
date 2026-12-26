"""Duplicate-deal matches against ApexBot: every deal is played once from every seat."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional

import numpy as np
import torch

from .batching import upload
from .layout import OBS_JSN_PRIOR, is_behind, opponent_sets
from .metrics import implied_elo, mean_ci
from .model import DealSuphxNet
from .vec_env import VS_APEX, SuphxVecEnv

# Deal seeds for evaluation live far from the small seeds training starts from.
_SEED_BASE = 0xD5A1 << 48
_BLOCK = 1 << 32
_MAX_STEPS = 20_000

SELECTION_BLOCK = 0
FINAL_BLOCK = 1


@dataclass
class ArenaRecord:
    """One row per decision the network made."""

    game: np.ndarray
    win_prob: np.ndarray
    won: np.ndarray
    my_sets: np.ndarray
    max_opp_sets: np.ndarray
    belief_prob: np.ndarray
    belief: np.ndarray
    belief_mask: np.ndarray
    jsn_prior: np.ndarray


@dataclass
class ArenaResult:
    """`winner[deal, seat]` is relative to the network's seat: 0 is the network, -1 a draw."""

    num_players: int
    winner: np.ndarray
    behind: np.ndarray
    apex_behind: np.ndarray
    decisions: int
    truncated: int
    record: Optional[ArenaRecord] = None

    @property
    def deal_score(self) -> np.ndarray:
        """Win share per deal over all seats. A draw is split evenly."""
        credit = (self.winner == 0) + (self.winner < 0) / self.num_players
        return credit.mean(1)

    def summary(self) -> Dict[str, Any]:
        n = self.num_players
        gain = mean_ci(self.deal_score - 1.0 / n)
        rate = gain["mean"] + 1.0 / n
        apex_won = self.winner[..., None] == np.arange(1, n)
        apex_behind = self.apex_behind
        return {
            "deals": len(self.winner), "games": self.winner.size, "decisions": self.decisions,
            "win_rate": float((self.winner == 0).mean()), "draw_rate": float((self.winner < 0).mean()),
            "win_share": rate, "gain": gain["mean"], "gain_ci95": gain["ci95"],
            "elo": implied_elo(rate, n),
            "behind_games": int(self.behind.sum()),
            "behind_win_rate": float((self.winner == 0)[self.behind].mean()) if self.behind.any() else None,
            "apex_behind_games": int(apex_behind.sum()),
            "apex_behind_win_rate": float(apex_won[apex_behind].mean()) if apex_behind.any() else None,
            "actions_at_cap": self.truncated,
        }

    def gain_over(self, other: "ArenaResult") -> Dict[str, Optional[float]]:
        """Paired difference in win share against another network that played the same deals."""
        return mean_ci(self.deal_score - other.deal_score)


class PairedArena:
    def __init__(self, ruleset: str, num_players: int, n_envs: int, device: torch.device, **env_args: Any):
        self.device = device
        self.num_players = num_players
        self.env = SuphxVecEnv(n_envs, ruleset, num_players, VS_APEX, **env_args)

    def close(self) -> None:
        self.env.close()

    @torch.no_grad()
    def run(self, model: DealSuphxNet, deals: int, block: int = FINAL_BLOCK, record: bool = False) -> ArenaResult:
        n, width = self.num_players, self.env.n_envs
        if not 0 < deals <= _BLOCK:
            raise ValueError("deals must be positive")
        model.eval()
        games = deals * n
        winner = np.full(games, -1, np.int64)
        behind = np.zeros(games, bool)
        apex_behind = np.zeros((games, n - 1), bool)
        log: List[List[np.ndarray]] = []
        decisions = 0
        truncated_before = self.env.truncated
        for first in range(0, games, width):
            ids = np.arange(first, min(first + width, games))
            # A short last batch replays its first game in the spare envs and ignores them.
            padded = np.concatenate([ids, np.full(width - len(ids), first)])
            seeds = np.uint64(_SEED_BASE + block * _BLOCK) + (padded // n).astype(np.uint64)
            decisions += self._play(model, ids, seeds, padded % n, winner, behind, apex_behind,
                                    log if record else None)
        shape = (deals, n)
        return ArenaResult(
            n, winner.reshape(shape), behind.reshape(shape), apex_behind.reshape(*shape, n - 1), decisions,
            self.env.truncated - truncated_before, self._join(log, winner) if log else None)

    def _play(self, model: DealSuphxNet, ids: np.ndarray, seeds: np.ndarray, seats: np.ndarray,
              winner: np.ndarray, behind: np.ndarray, apex_behind: np.ndarray,
              log: Optional[List[List[np.ndarray]]]) -> int:
        env, n = self.env, self.num_players
        env.reset_deals(seeds, seats)
        done = np.zeros(env.n_envs, bool)
        done[len(ids):] = True
        actions = np.zeros(env.n_envs, np.int64)
        decisions = 0
        for _ in range(_MAX_STEPS):
            env.observe()
            live = np.flatnonzero(~done & (env.act_counts > 0))
            if len(live):
                if (env.players[live] != seats[live]).any():
                    raise RuntimeError("the environment returned a decision for a seat the network does not hold")
                batch = upload(env, self.device)
                rows = torch.from_numpy(live).to(self.device)
                out = model(batch.obs[rows], *batch.actions.pad(rows))
                actions[live] = out.logits.argmax(-1).cpu().numpy()
                decisions += len(live)
                self._note(model, out, live, ids, behind, apex_behind, log)
            env.step(actions, auto_reset=False)
            ended = np.flatnonzero((env.dones > 0) & ~done)
            absolute = env.winners[ended].astype(np.int64)
            winner[ids[ended]] = np.where(absolute >= 0, (absolute - seats[ended]) % n, -1)
            done[ended] = True
            if done.all():
                return decisions
            if not len(live) and not len(ended):
                raise RuntimeError("unfinished games offer no legal action")
        raise RuntimeError(f"games still running after {_MAX_STEPS} decisions")

    def _note(self, model: DealSuphxNet, out: Any, live: np.ndarray, ids: np.ndarray, behind: np.ndarray,
              apex_behind: np.ndarray, log: Optional[List[List[np.ndarray]]]) -> None:
        env, game = self.env, ids[live]
        mine, best = env.meta[live, 0].astype(np.int64), env.meta[live, 1].astype(np.int64)
        behind[game] |= is_behind(mine, best)
        opponents = opponent_sets(env.obs[live], self.num_players)
        for o in range(self.num_players - 1):
            others = np.maximum(mine, np.delete(opponents, o, axis=1).max(1, initial=0))
            apex_behind[game, o] |= is_behind(opponents[:, o], others)
        if log is not None:
            log.append([
                game, model.win_probability(out.trunk)[:, 0].cpu().numpy(), mine, best,
                out.belief_logits.sigmoid().cpu().numpy().astype(np.float16),
                env.belief[live] > 0.5, env.belief_mask[live] > 0.5, env.obs[live, OBS_JSN_PRIOR].copy(),
            ])

    @staticmethod
    def _join(log: List[List[np.ndarray]], winner: np.ndarray) -> ArenaRecord:
        game, prob, mine, best, belief_prob, belief, mask, prior = (np.concatenate(c) for c in zip(*log))
        return ArenaRecord(game, prob, (winner[game] == 0).astype(np.float32), mine, best, belief_prob, belief,
                           mask, prior)


def describe(summary: Dict[str, Any]) -> Dict[str, Any]:
    """The few arena numbers worth a log line."""
    keys = ("win_rate", "gain", "gain_ci95", "elo", "behind_win_rate", "apex_behind_win_rate")
    return {k: summary[k] for k in keys}
