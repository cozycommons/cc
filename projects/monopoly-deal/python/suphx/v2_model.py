"""DealSuphxNetV2: the v1 trunk and heads, plus the target's belief and board fused into each action."""

from __future__ import annotations

import os
import time
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Dict, NamedTuple, Optional, Tuple

import torch
import torch.nn as nn
import torch.nn.functional as F
from torch import Tensor

from . import v2_layout as v2
from .common import plain
from .layout import ACT_DIM, BELIEF_DIM, BELIEF_PER_SLOT, OBS_DIM
from .model import CHECKPOINT_FORMAT as V1_FORMAT
from .model import MASKED, ResidualBlock

CHECKPOINT_FORMAT = "dealsuphx-2"
FUSION = ("target_proj", "emb_color_from", "emb_color_to", "emb_card_bucket", "flags_proj")
AUX = ("aux_head",)


@dataclass(frozen=True)
class ModelConfigV2:
    """`features` lets the net read `obs[226:]`, `fusion` lets it read targets and action codes."""

    num_players: int
    hidden: int = 384
    num_blocks: int = 4
    act_hidden: int = 192
    dropout: float = 0.05
    obs_dim: int = OBS_DIM
    act_dim: int = ACT_DIM
    belief_dim: int = BELIEF_DIM
    features: bool = True
    fusion: bool = True
    value_dropout: float = 0.0
    oracle_dim: int = 0


class OutputV2(NamedTuple):
    logits: Tensor
    belief_logits: Tensor
    win_logits: Tensor
    aux: Optional[Tensor] = None


class DealSuphxNetV2(nn.Module):
    opponent_slots: Tensor
    obs_keep: Tensor

    def __init__(self, config: ModelConfigV2):
        super().__init__()
        if not 2 <= config.num_players <= v2.MAX_PLAYERS:
            raise ValueError(f"v2 plays 2 to {v2.MAX_PLAYERS} players, not {config.num_players}")
        if not 0.0 <= config.value_dropout < 1.0:
            raise ValueError(f"value_dropout must be in [0.0, 1.0), not {config.value_dropout}")
        if config.oracle_dim < 0:
            raise ValueError("oracle_dim must be nonnegative")
        self.config = config
        h, d = config.hidden, config.act_hidden
        self.trunk = nn.Sequential(
            nn.Linear(config.obs_dim, h), nn.LayerNorm(h), nn.SiLU(),
            *(ResidualBlock(h, config.dropout) for _ in range(config.num_blocks)), nn.LayerNorm(h))
        self.belief_head = nn.Sequential(nn.Linear(h, h // 2), nn.SiLU(), nn.Linear(h // 2, config.belief_dim))
        self.state_proj = nn.Sequential(nn.Linear(h + config.belief_dim, d), nn.SiLU(), nn.Linear(d, d))
        self.act_proj = nn.Sequential(nn.Linear(config.act_dim, d), nn.SiLU(), nn.Linear(d, d))
        self.scorer = nn.Sequential(
            nn.LayerNorm(3 * d), nn.SiLU(), nn.Linear(3 * d, d // 2), nn.SiLU(), nn.Linear(d // 2, 1))
        self.value_head = nn.Sequential(nn.Linear(h, h // 2), nn.SiLU(), nn.Linear(h // 2, config.num_players))
        self.aux_head = nn.Sequential(nn.Linear(h, h // 2), nn.SiLU(), nn.Linear(h // 2, 2))
        self.target_proj = nn.Linear(BELIEF_PER_SLOT + v2.OPPONENT_WIDTH, d)
        self.emb_color_from = nn.Embedding(v2.NUM_COLOR_CODES, d)
        self.emb_color_to = nn.Embedding(v2.NUM_COLOR_CODES, d)
        self.emb_card_bucket = nn.Embedding(v2.NUM_CARD_BUCKETS, d)
        self.flags_proj = nn.Linear(v2.NUM_FLAG_BITS, d)

        active = torch.arange(config.belief_dim) < (config.num_players - 1) * BELIEF_PER_SLOT
        self.register_buffer("opponent_slots", active.float(), persistent=False)
        keep = torch.arange(config.obs_dim) < (config.obs_dim if config.features else v2.V1_OBS_USED)
        self.register_buffer("obs_keep", keep.float(), persistent=False)

        for head in (self.scorer, self.belief_head, self.value_head):
            nn.init.orthogonal_(head[-1].weight, gain=0.01)
            nn.init.zeros_(head[-1].bias)
        self.zero_aux()
        self.zero_new_features()
        self.zero_fusion()
        if config.oracle_dim:
            self.oracle_critic = nn.Sequential(
                nn.Linear(h + config.oracle_dim, h // 2), nn.SiLU(), nn.Linear(h // 2, 1))
            nn.init.orthogonal_(self.oracle_critic[-1].weight, gain=0.01)
            nn.init.zeros_(self.oracle_critic[-1].bias)

    @torch.no_grad()
    def zero_aux(self) -> None:
        """Zeroes the aux output layer so fresh or warm-started heads emit 0 while keeping gradients alive."""
        nn.init.zeros_(self.aux_head[-1].weight)
        nn.init.zeros_(self.aux_head[-1].bias)

    @torch.no_grad()
    def zero_obs_tail(self, start: int) -> None:
        self.trunk[0].weight[:, start:] = 0.0

    @torch.no_grad()
    def zero_new_features(self) -> None:
        """v1 always saw zeros here, so its weights for these inputs are leftover random numbers."""
        self.zero_obs_tail(v2.V1_OBS_USED)

    @torch.no_grad()
    def zero_fusion(self) -> None:
        for name in FUSION:
            for parameter in getattr(self, name).parameters():
                parameter.zero_()

    def targets(self, obs: Tensor, belief: Tensor, hit_mask: Tensor) -> Tuple[Tensor, Tensor]:
        """Largest belief `[B, A, 16]` and mean board `[B, A, 28]` over the opponents each action hits."""
        slots = self.config.num_players - 1
        hit = ((hit_mask[..., None] >> torch.arange(slots, device=hit_mask.device)) & 1).bool()
        hands = belief[:, : slots * BELIEF_PER_SLOT].reshape(len(belief), 1, slots, BELIEF_PER_SLOT)
        boards = obs[:, v2.OPPONENT_AT:][:, : slots * v2.OPPONENT_WIDTH]
        boards = boards.reshape(len(obs), 1, slots, v2.OPPONENT_WIDTH)
        off = ~hit[..., None]
        # Beliefs are never negative, so zeroing the other slots leaves the maximum alone.
        return (hands.masked_fill(off, 0.0).amax(2),
                boards.masked_fill(off, 0.0).sum(2) / hit.sum(2, keepdim=True).clamp(min=1))

    def forward(self, obs: Tensor, acts: Tensor, codes: Tensor, act_mask: Tensor) -> OutputV2:
        """`codes` holds `[hit_mask, color_from, color_to, card_bucket, flags]` per action, as int64."""
        obs = obs * self.obs_keep
        return self._heads(self.trunk(obs), obs, acts, codes, act_mask)

    def _critic(self, trunk: Tensor, oracle: Tensor) -> Tensor:
        if not self.config.oracle_dim:
            raise ValueError("the training critic requires oracle_dim > 0")
        if oracle.shape != (len(trunk), self.config.oracle_dim):
            raise ValueError(f"expected oracle shape {(len(trunk), self.config.oracle_dim)}, got {oracle.shape}")
        return self.oracle_critic(torch.cat([trunk, oracle], -1)).squeeze(-1).float()

    def critic_value(self, obs: Tensor, oracle: Tensor) -> Tensor:
        return self._critic(self.trunk(obs * self.obs_keep), oracle)

    def forward_with_critic(self, obs: Tensor, acts: Tensor, codes: Tensor, act_mask: Tensor,
                            oracle: Tensor) -> Tuple[OutputV2, Tensor]:
        """Share the public trunk, exposing hidden cards only to the training critic."""
        obs = obs * self.obs_keep
        trunk = self.trunk(obs)
        return self._heads(trunk, obs, acts, codes, act_mask), self._critic(trunk, oracle)

    def _heads(self, trunk: Tensor, obs: Tensor, acts: Tensor, codes: Tensor, act_mask: Tensor) -> OutputV2:
        belief_logits = self.belief_head(trunk)
        belief = torch.sigmoid(belief_logits.detach()) * self.opponent_slots
        q = self.state_proj(torch.cat([trunk, belief], -1))[:, None]
        k = self.act_proj[0](acts)
        if self.config.fusion:
            hit_mask, color_from, color_to, bucket, flags = codes.unbind(-1)
            bits = (flags[..., None] >> torch.arange(v2.NUM_FLAG_BITS, device=flags.device)) & 1
            k = (k + self.target_proj(torch.cat(self.targets(obs, belief, hit_mask), -1))
                 + self.emb_color_from(color_from) + self.emb_color_to(color_to) + self.emb_card_bucket(bucket)
                 + self.flags_proj(bits.to(obs.dtype)))
        k = self.act_proj[2](F.silu(k))
        scores = self.scorer(torch.cat([q.expand_as(k), k, q * k], -1)).squeeze(-1).float()
        vh = self.value_head[1](self.value_head[0](trunk))
        if self.config.value_dropout > 0.0:
            vh = F.dropout(vh, p=self.config.value_dropout, training=self.value_head.training)
        win_logits = self.value_head[2](vh).float()
        return OutputV2(scores.masked_fill(~act_mask, MASKED), belief_logits.float(), win_logits,
                        self.aux_head(trunk).float())

    def freeze_for_policy(self) -> None:
        for part in (self.trunk, self.value_head, self.belief_head, self.aux_head):
            part.requires_grad_(False)
        if hasattr(self, "oracle_critic"):
            self.oracle_critic.requires_grad_(False)

    def train(self, mode: bool = True) -> "DealSuphxNetV2":
        """Frozen parts stay in eval mode, so the policy trains on the features it will see in play."""
        super().train(mode)
        for part in self.children():
            if not any(p.requires_grad for p in part.parameters()):
                part.eval()
        return self


def unwrap_model(model: nn.Module) -> Any:
    """Strips `torch.compile` (`_orig_mod`) wrappers so checkpoints never leak `_orig_mod.` keys."""
    while hasattr(model, "_orig_mod"):
        model = model._orig_mod
    return model


def save_checkpoint(path: Path, model: DealSuphxNetV2, meta: Dict[str, Any], metrics: Dict[str, Any],
                    training: Optional[Dict[str, Any]] = None) -> None:
    raw = unwrap_model(model)
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".partial")
    with open(partial, "wb") as handle:
        torch.save({"format": CHECKPOINT_FORMAT, "config": asdict(raw.config), "state": raw.state_dict(),
                    "meta": plain(meta), "metrics": plain(metrics), "training": training}, handle)
        handle.flush()
        os.fsync(handle.fileno())
    for wait in (0.05, 0.1, 0.2, 0.4, 0.8, None):
        try:
            return os.replace(partial, path)
        except PermissionError:
            # Windows refuses while a virus scanner or another reader has the old file open.
            if wait is None:
                raise
            time.sleep(wait)


def load_state_compat(model: DealSuphxNetV2, state: Dict[str, Tensor], *, allow_missing_fusion: bool = False,
                      ignore_extra: bool = False, source: Any = "weights") -> None:
    """Each training-only head may independently be all-present or all-absent."""
    wanted = model.state_dict()
    fusion_keys = {name for name in wanted if name.split(".")[0] in FUSION} if allow_missing_fusion else set()

    extra = sorted(name for name in state if name not in wanted)
    if extra and not ignore_extra:
        raise ValueError(f"{source} has unexpected weights: {extra}")

    missing = {name for name in wanted if name not in state}
    for head in (*AUX, "oracle_critic"):
        keys = {name for name in wanted if name.startswith(head + ".")}
        absent = keys & missing
        if absent and absent != keys:
            raise ValueError(f"{source} has partial {head} weights (missing {sorted(absent)})")
        missing -= absent
    bad_missing = sorted(missing - fusion_keys)
    if bad_missing:
        raise ValueError(f"{source} lacks {bad_missing}")

    model.load_state_dict({**wanted, **{k: v for k, v in state.items() if k in wanted}})


def load_checkpoint(path: Path, device: torch.device) -> Tuple[DealSuphxNetV2, Dict[str, Any]]:
    """Returns the model in eval mode and the whole payload."""
    payload = torch.load(path, map_location=device, weights_only=True)
    if payload.get("format") != CHECKPOINT_FORMAT:
        raise ValueError(f"{path} is not a {CHECKPOINT_FORMAT} checkpoint")
    model = DealSuphxNetV2(ModelConfigV2(**payload["config"])).to(device)
    load_state_compat(model, payload["state"], source=path)
    return model.eval(), payload


def warm_start(path: Path, features: bool = True, fusion: bool = True,
               dropout: Optional[float] = None, obs_dim: Optional[int] = None,
               value_dropout: Optional[float] = None,
               oracle_dim: Optional[int] = None) -> Tuple[DealSuphxNetV2, Dict[str, Any]]:
    """Builds a v2/v3 net from a v1 checkpoint, a v2/v3 checkpoint or an exported `MDSW1`/`MDSW2`/`MDSW3` file.

    From v1 weights the net starts out playing exactly like v1, whatever the new inputs hold.
    When `obs_dim` exceeds the source's `obs_dim` (e.g. `256 -> 304`), `trunk.0.weight` is zero-padded
    without touching the trained columns.
    """
    from .v2_export import read_weights

    with open(path, "rb") as handle:
        exported = handle.read(4) == v2.WEIGHTS_MAGIC[:4]
    if exported:
        config, meta, state = read_weights(path.read_bytes())
        old = meta["version"] == 1
    else:
        payload = torch.load(path, map_location="cpu", weights_only=True)
        if payload.get("format") not in (V1_FORMAT, CHECKPOINT_FORMAT):
            raise ValueError(f"{path} is not a DealSuphx checkpoint")
        old = payload["format"] == V1_FORMAT
        known = ModelConfigV2.__dataclass_fields__
        config = ModelConfigV2(**{k: v for k, v in payload["config"].items() if k in known})
        meta, state = payload["meta"], payload["state"]
        if old:
            # V1 encodes the oracle separately and has an incompatible critic with the same name.
            config = replace(config, oracle_dim=0)
            state = {k: v for k, v in state.items() if not k.startswith("oracle_critic.")}
    dst_obs = config.obs_dim if obs_dim is None else obs_dim
    if dst_obs < config.obs_dim:
        raise ValueError(f"{path} has obs_dim {config.obs_dim}, cannot shrink to {dst_obs}")
    if dst_obs > config.obs_dim:
        if "trunk.0.weight" not in state:
            raise ValueError(f"{path} lacks trunk.0.weight needed for obs_dim expansion")
        state = dict(state)
        w = state["trunk.0.weight"]
        pad = torch.zeros(w.shape[0], dst_obs - w.shape[1], dtype=w.dtype, device=w.device)
        state["trunk.0.weight"] = torch.cat([w, pad], dim=1)
    dst_oracle = config.oracle_dim if oracle_dim is None else oracle_dim
    if dst_oracle != config.oracle_dim:
        state = {k: v for k, v in state.items() if not k.startswith("oracle_critic.")}
    config = replace(config, obs_dim=dst_obs, features=features, fusion=fusion,
                     oracle_dim=dst_oracle,
                     dropout=config.dropout if dropout is None else dropout,
                     value_dropout=config.value_dropout if value_dropout is None else value_dropout)
    model = DealSuphxNetV2(config)
    load_state_compat(model, state, allow_missing_fusion=old, ignore_extra=old, source=path)
    if old or not features:
        model.zero_new_features()
    if not fusion:
        model.zero_fusion()
    return model, meta
