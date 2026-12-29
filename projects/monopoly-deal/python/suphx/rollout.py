"""Collects learner decisions from the Rust pools, with snapshot opponents and per-seat advantages."""

from __future__ import annotations

import copy
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Set, Tuple

import numpy as np
import torch
from torch import Tensor

from .batching import ActionStore, upload
from .losses import mask_oracle
from .model import DealSuphxNet
from .v2_layout import CODE_WIDTH, OBS_DIM_V3
from .v2_model import DealSuphxNetV2
from .vec_env import SELF_PLAY, SuphxVecEnv, relative_winner

UNFINISHED = -2


class GameLog:
    """Gives every game an id and remembers its winner."""

    def __init__(self) -> None:
        self.winner = np.full(4096, UNFINISHED, np.int8)
        self.used = 0

    def new(self, count: int) -> np.ndarray:
        ids = np.arange(self.used, self.used + count)
        self.used += count
        if self.used > len(self.winner):
            grown = np.full(2 * self.used, UNFINISHED, np.int8)
            grown[:len(self.winner)] = self.winner
            self.winner = grown
        return ids


@dataclass
class Snapshot:
    model: DealSuphxNet | DealSuphxNetV2
    label: str
    win_share: float
    games: int = 0
    active: bool = True


class League:
    """Frozen past policies, sampled more often the better they do against the learner (PFSP)."""

    def __init__(self, size: int, num_players: int, pin_anchor: bool = False):
        if size < 1:
            raise ValueError("league size must be positive")
        self.size = size
        self.pin_anchor = pin_anchor
        self.fair = 1.0 / num_players
        self.members: Dict[int, Snapshot] = {}
        self._next = 0

    def add(self, model: DealSuphxNet | DealSuphxNetV2, label: str) -> None:
        # The original PPO league always kept its starting v1 policy.
        if self._next == 0 and isinstance(model, DealSuphxNet):
            self.pin_anchor = True
        frozen = copy.deepcopy(model).eval().requires_grad_(False)
        self.members[self._next] = Snapshot(frozen, label, self.fair)
        self._next += 1
        active = [(m.win_share, uid) for uid, m in self.members.items() if m.active]
        if len(active) > self.size:
            eligible = active[1:] if self.pin_anchor else active
            self.members[max(eligible[:-1] or eligible)[1]].active = False

    def sample(self, count: int, rng: np.random.Generator) -> np.ndarray:
        uids = np.array([uid for uid, m in self.members.items() if m.active])
        weight = np.array([(1.0 - self.members[u].win_share) ** 2 + 0.02 for u in uids])
        return rng.choice(uids, size=count, p=weight / weight.sum())

    def record(self, uid: int, share: float) -> None:
        member = self.members[uid]
        member.games += 1
        member.win_share += (share - member.win_share) * max(0.01, 1.0 / (member.games + 10))

    def drop_retired(self, in_use: Set[int]) -> None:
        """A retired snapshot stays loaded until the games it is playing end."""
        self.members = {u: m for u, m in self.members.items() if m.active or u in in_use}

    def report(self) -> Dict[str, Any]:
        return {m.label: {"win_share": round(m.win_share, 3), "games": m.games}
                for m in self.members.values() if m.active}


@dataclass
class Rollout:
    """Learner decisions in time order. `keep` marks the ones with a known next value."""

    obs: Tensor
    oracle: Tensor
    belief: Tensor
    belief_mask: Tensor
    actions: ActionStore
    chosen: Tensor
    logp: Tensor
    value: Tensor
    guide: Optional[Tensor]
    advantage: Tensor
    target: Tensor
    keep: Tensor
    game: np.ndarray
    seat: np.ndarray
    codes: Optional[Tensor] = None  # Packed in the same order as actions.feats for Gen 3.


def advantages(row: np.ndarray, seat: np.ndarray, value: np.ndarray, done: np.ndarray, winner: np.ndarray,
               num_players: int, gamma: float, lam: float) -> Tuple[np.ndarray, np.ndarray]:
    """GAE along each seat's own decisions, given `[T, E]` arrays.

    `row` indexes `value`, or is -1 where the learner did not act. A seat's last decision in an
    unfinished game has nothing to bootstrap from: it only serves as the next value of the one before
    it, and `keep` is false.
    """
    steps, envs = row.shape
    advantage = np.zeros(len(value), np.float32)
    keep = np.zeros(len(value), bool)
    reward = np.zeros((envs, num_players), np.float32)
    next_value = np.zeros_like(reward)
    next_advantage = np.zeros_like(reward)
    known = np.zeros((envs, num_players), bool)
    for t in range(steps - 1, -1, -1):
        ended = np.flatnonzero(done[t])
        won = winner[t, ended]
        reward[ended] = np.where(won[:, None] < 0, 0.0,
                                 np.where(won[:, None] == np.arange(num_players), 1.0, -1.0))
        next_value[ended] = next_advantage[ended] = 0.0
        known[ended] = True

        e = np.flatnonzero(row[t] >= 0)
        r, s = row[t, e], seat[t, e]
        delta = reward[e, s] + gamma * next_value[e, s] - value[r]
        gae = np.where(known[e, s], delta + gamma * lam * next_advantage[e, s], 0.0)
        advantage[r], keep[r] = gae, known[e, s]
        reward[e, s], next_value[e, s], next_advantage[e, s], known[e, s] = 0.0, value[r], gae, True
    return advantage, keep


def require_v3_env(env: SuphxVecEnv) -> None:
    """Require dense codes aligned with env.act. Never invent missing Gen 3 inputs."""
    codes = getattr(env, "codes", None)
    if (env.obs.shape != (env.n_envs, OBS_DIM_V3) or codes is None
            or codes.shape != (*env.act.shape[:2], CODE_WIDTH)):
        raise ValueError("ppo-v3 needs SuphxVecEnv with 304 observations and codes [env, action, 5]")


class Collector:
    """Steps one Rust pool. In a self-play pool some games pit one learner seat against snapshots."""

    def __init__(self, env: SuphxVecEnv, mode: int, games: GameLog, device: torch.device,
                 rng: np.random.Generator, league: Optional[League] = None, mirror_fraction: float = 0.5):
        self.env, self.games, self.device, self.rng = env, games, device, rng
        self.league = league if mode == SELF_PLAY else None
        self.mirror_fraction = mirror_fraction
        self.game = games.new(env.n_envs)
        self.opponent = np.full(env.n_envs, -1)
        self.learner_seat = np.zeros(env.n_envs, np.int64)
        self._deal_opponents(np.arange(env.n_envs))

    def _deal_opponents(self, envs: np.ndarray) -> None:
        if self.league is None or not len(envs):
            return
        self.opponent[envs] = np.where(self.rng.random(len(envs)) < self.mirror_fraction, -1,
                                       self.league.sample(len(envs), self.rng))
        self.learner_seat[envs] = self.rng.integers(self.env.num_players, size=len(envs))

    @torch.no_grad()
    def collect(self, model: DealSuphxNet | DealSuphxNetV2, steps: int, gamma: float, lam: float,
                guide_dropout: float = 1.0) -> Tuple[Rollout, Dict[str, float]]:
        env, device = self.env, self.device
        gen3 = isinstance(model, DealSuphxNetV2)
        if gen3:
            require_v3_env(env)
        shape = (steps, env.n_envs)
        row = np.full(shape, -1, np.int64)
        seat, winner = np.zeros(shape, np.int64), np.zeros(shape, np.int64)
        done = np.zeros(shape, bool)
        parts: List[Dict[str, Any]] = []
        packed: List[Tuple[Tensor, Tensor]] = []
        packed_codes: List[Tensor] = []
        game_ids: List[np.ndarray] = []
        shares: List[float] = []
        total = 0
        for t in range(steps):
            env.observe()
            if not env.act_counts.all():
                raise RuntimeError("the environment returned a decision without legal actions")
            codes = None
            if gen3:
                width = min(int(env.act_counts.max()), env.max_actions)
                codes = torch.from_numpy(env.codes[:, :width]).to(device, dtype=torch.long)
            batch = upload(env, device)
            seat[t] = env.players
            mine = (self.opponent < 0) | (seat[t] == self.learner_seat)
            choice = torch.zeros(env.n_envs, dtype=torch.long, device=device)

            learner = np.flatnonzero(mine)
            if len(learner):
                rows = torch.from_numpy(learner).to(device)
                oracle = batch.oracle[rows]
                guide = mask_oracle(oracle, guide_dropout) if guide_dropout < 1.0 else None
                obs = batch.obs[rows]
                acts, mask = batch.actions.pad(rows)
                if codes is None:
                    out = model(obs, acts, mask, guide)
                    value = model.oracle_value(out.trunk, oracle)
                else:
                    chosen_codes = codes[rows, :acts.size(1)].masked_fill(~mask[..., None], 0)
                    out, value = model.forward_with_critic(obs, acts, chosen_codes, mask, oracle)
                    packed_codes.append(chosen_codes[mask])
                action, logp = _sample(out.logits)
                choice[rows] = action
                part = {"obs": obs, "oracle": oracle, "belief": batch.belief[rows],
                        "belief_mask": batch.belief_mask[rows], "chosen": action, "logp": logp,
                        "value": value}
                if guide is not None:
                    part["guide"] = guide
                parts.append(part)
                packed.append((acts[mask], mask.sum(1)))
                row[t, learner] = np.arange(total, total + len(learner))
                total += len(learner)
                game_ids.append(self.game[learner].copy())

            for uid in np.unique(self.opponent[~mine]):
                rows = torch.from_numpy(np.flatnonzero(~mine & (self.opponent == uid))).to(device)
                rival = self.league.members[uid].model
                acts, mask = batch.actions.pad(rows)
                if codes is None:
                    out = rival(batch.obs[rows], acts, mask)
                else:
                    rival_codes = codes[rows, :acts.size(1)].masked_fill(~mask[..., None], 0)
                    out = rival(batch.obs[rows], acts, rival_codes, mask)
                choice[rows] = _sample(out.logits)[0]

            env.step(choice.cpu().numpy())
            done[t] = env.dones > 0
            winner[t] = env.winners
            shares += self._finish(np.flatnonzero(done[t]), seat[t])

        if not parts:
            raise RuntimeError("no learner decisions were collected, raise --rollout")
        joined = {k: torch.cat([p[k] for p in parts]) for k in parts[0]}
        seats = seat[row >= 0]
        advantage, keep = advantages(row, seat, joined["value"].cpu().numpy(), done, winner, env.num_players,
                                     gamma, lam)
        advantage = torch.from_numpy(advantage).to(device)
        rollout = Rollout(
            actions=ActionStore.join(packed), guide=joined.pop("guide", None), advantage=advantage,
            codes=torch.cat(packed_codes) if packed_codes else None,
            target=advantage + joined["value"], keep=torch.from_numpy(keep).to(device),
            game=np.concatenate(game_ids), seat=seats, **joined)
        stats = {"games": float(done.sum())}
        if shares:
            stats["win_share"] = float(np.mean(shares))
        return rollout, stats

    def _finish(self, ended: np.ndarray, seat: np.ndarray) -> List[float]:
        """Books finished games and deals new ones. Returns the learner's shares where it had a rival."""
        if not len(ended):
            return []
        env, shares = self.env, []
        self.games.winner[self.game[ended]] = env.winners[ended]
        for e in ended:
            rival = self.opponent[e]
            if self.league is not None and rival < 0:
                continue
            learner = seat[e] if self.league is None else self.learner_seat[e]
            won = int(env.winners[e])
            share = 1.0 / env.num_players if won < 0 else float(won == learner)
            shares.append(share)
            if self.league is not None:
                self.league.record(rival, share)
        self.game[ended] = self.games.new(len(ended))
        self._deal_opponents(ended)
        return shares


def _sample(logits: Tensor) -> Tuple[Tensor, Tensor]:
    # Gumbel noise cannot lift a masked action, which the environment would abort on.
    noise = -(-torch.rand_like(logits).clamp(min=1e-20).log()).log()
    logp = logits.log_softmax(-1)
    action = (logits + noise).argmax(-1, keepdim=True)
    return action.squeeze(1), logp.gather(1, action).squeeze(1)


class OutcomeQueue:
    """Holds decisions until their game ends, so win odds also train on games longer than a rollout.

    Training only on games that end within the rollout would favour short games and skew the odds.
    """

    def __init__(self, games: GameLog, num_players: int):
        self.games, self.num_players = games, num_players
        self.waiting: List[Tuple[Tensor, np.ndarray, np.ndarray]] = []

    def push(self, rollout: Rollout) -> None:
        self.waiting.append((rollout.obs, rollout.game, rollout.seat))

    def pop_finished(self) -> Tuple[Tensor, Tensor]:
        ready, labels, waiting = [], [], []
        for obs, game, seat in self.waiting:
            winner = self.games.winner[game]
            over = winner != UNFINISHED
            ready.append(obs[_index(over, obs)])
            labels.append(relative_winner(winner[over], seat[over], self.num_players))
            if not over.all():
                waiting.append((obs[_index(~over, obs)], game[~over], seat[~over]))
        device = self.waiting[0][0].device
        self.waiting = waiting
        return torch.cat(ready), torch.from_numpy(np.concatenate(labels)).to(device)


def _index(mask: np.ndarray, like: Tensor) -> Tensor:
    return torch.from_numpy(np.flatnonzero(mask)).to(like.device)
