"""DealSuphxNet: imperfect-information policy and value with a training-only omniscient critic."""

from __future__ import annotations

import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Dict, NamedTuple, Optional, Tuple

import torch
import torch.nn as nn
from torch import Tensor

from .common import plain
from .layout import ACT_DIM, BELIEF_DIM, BELIEF_PER_SLOT, OBS_DIM, ORACLE_DIM

CHECKPOINT_FORMAT = "dealsuphx-1"
MASKED = -1e9


@dataclass(frozen=True)
class ModelConfig:
    num_players: int
    hidden: int = 384
    num_blocks: int = 4
    act_hidden: int = 192
    dropout: float = 0.05
    obs_dim: int = OBS_DIM
    act_dim: int = ACT_DIM
    oracle_dim: int = ORACLE_DIM
    belief_dim: int = BELIEF_DIM


class PolicyOutput(NamedTuple):
    logits: Tensor
    belief_logits: Tensor
    trunk: Tensor


class ResidualBlock(nn.Module):
    def __init__(self, width: int, dropout: float):
        super().__init__()
        self.net = nn.Sequential(
            nn.LayerNorm(width), nn.Linear(width, width), nn.SiLU(), nn.Dropout(dropout), nn.Linear(width, width))

    def forward(self, x: Tensor) -> Tensor:
        return x + self.net(x)


class DealSuphxNet(nn.Module):
    """Seats are relative everywhere: index 0 is the observer and `i` is `i` seats clockwise."""

    opponent_slots: Tensor

    def __init__(self, config: ModelConfig):
        super().__init__()
        self.config = config
        h, d = config.hidden, config.act_hidden
        self.trunk = nn.Sequential(
            nn.Linear(config.obs_dim, h), nn.LayerNorm(h), nn.SiLU(),
            *(ResidualBlock(h, config.dropout) for _ in range(config.num_blocks)), nn.LayerNorm(h))
        self.oracle_proj = nn.Linear(config.oracle_dim, h, bias=False)
        self.belief_head = nn.Sequential(nn.Linear(h, h // 2), nn.SiLU(), nn.Linear(h // 2, config.belief_dim))
        self.state_proj = nn.Sequential(nn.Linear(h + config.belief_dim, d), nn.SiLU(), nn.Linear(d, d))
        self.act_proj = nn.Sequential(nn.Linear(config.act_dim, d), nn.SiLU(), nn.Linear(d, d))
        self.scorer = nn.Sequential(
            nn.LayerNorm(3 * d), nn.SiLU(), nn.Linear(3 * d, d // 2), nn.SiLU(), nn.Linear(d // 2, 1))
        self.value_head = nn.Sequential(nn.Linear(h, h // 2), nn.SiLU(), nn.Linear(h // 2, config.num_players))
        self.oracle_enc = nn.Sequential(nn.Linear(config.oracle_dim, h), nn.LayerNorm(h), nn.SiLU())
        self.oracle_critic = nn.Sequential(
            nn.Linear(2 * h, h), nn.LayerNorm(h), nn.SiLU(), nn.Linear(h, h // 2), nn.SiLU(), nn.Linear(h // 2, 1))
        active = torch.arange(config.belief_dim) < (config.num_players - 1) * BELIEF_PER_SLOT
        self.register_buffer("opponent_slots", active.float(), persistent=False)

        nn.init.zeros_(self.oracle_proj.weight)
        for head in (self.scorer, self.belief_head, self.value_head, self.oracle_critic):
            nn.init.orthogonal_(head[-1].weight, gain=0.01)
            nn.init.zeros_(head[-1].bias)

    def forward(self, obs: Tensor, acts: Tensor, act_mask: Tensor, guide: Optional[Tensor] = None) -> PolicyOutput:
        """`guide` is oracle input already thinned by `mask_oracle`. Leave it out for real play.

        It reaches the action scorer only, so belief and win probability never see hidden cards.
        """
        trunk = self.trunk(obs)
        belief_logits = self.belief_head(trunk)
        # Detached so the policy reads the belief without bending it away from the true odds.
        belief = torch.sigmoid(belief_logits.detach()) * self.opponent_slots
        state = trunk if guide is None else trunk + self.oracle_proj(guide)
        q = self.state_proj(torch.cat([state, belief], -1))[:, None]
        k = self.act_proj(acts)
        scores = self.scorer(torch.cat([q.expand_as(k), k, q * k], -1)).squeeze(-1).float()
        return PolicyOutput(scores.masked_fill(~act_mask, MASKED), belief_logits.float(), trunk)

    def win_logits(self, trunk: Tensor) -> Tensor:
        return self.value_head(trunk).float()

    def win_probability(self, trunk: Tensor) -> Tensor:
        """Win probability per relative seat, `[B, num_players]`."""
        return self.win_logits(trunk).softmax(-1)

    def oracle_value(self, trunk: Tensor, oracle: Tensor) -> Tensor:
        """Expected outcome in [-1, 1] given every hidden card. Training only."""
        return self.oracle_critic(torch.cat([trunk, self.oracle_enc(oracle)], -1)).squeeze(-1).float()


def save_checkpoint(path: Path, model: DealSuphxNet, meta: Dict[str, Any], metrics: Dict[str, Any],
                    training: Optional[Dict[str, Any]] = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".partial")
    torch.save({"format": CHECKPOINT_FORMAT, "config": asdict(model.config), "state": model.state_dict(),
                "meta": plain(meta), "metrics": plain(metrics), "training": training}, partial)
    os.replace(partial, path)


def load_checkpoint(path: Path, device: torch.device) -> Tuple[DealSuphxNet, Dict[str, Any]]:
    """Returns the model in eval mode and the whole payload."""
    payload = torch.load(path, map_location=device, weights_only=True)
    if payload.get("format") != CHECKPOINT_FORMAT:
        raise ValueError(f"{path} is not a {CHECKPOINT_FORMAT} checkpoint")
    model = DealSuphxNet(ModelConfig(**payload["config"])).to(device)
    model.load_state_dict(payload["state"])
    return model.eval(), payload
