"""Moves packed decisions to the training device and pads their action lists."""

from __future__ import annotations

from dataclasses import dataclass
from typing import NamedTuple, Optional, Sequence, Tuple

import numpy as np
import torch
from torch import Tensor

from .vec_env import SuphxDataset, SuphxVecEnv


@dataclass
class ActionStore:
    """Action features of many decisions back to back; row `i` owns `offsets[i]:offsets[i + 1]`."""

    feats: Tensor
    offsets: Tensor

    def pad(self, rows: Tensor) -> Tuple[Tensor, Tensor]:
        """Returns features `[B, A, ACT_DIM]` and a mask `[B, A]` that is true for legal actions."""
        starts = self.offsets[rows]
        counts = self.offsets[rows + 1] - starts
        span = torch.arange(max(int(counts.max()), 1), device=rows.device)
        mask = span < counts[:, None]
        index = (starts[:, None] + span).clamp(max=len(self.feats) - 1)
        return self.feats[index], mask

    def select(self, rows: Tensor) -> Tuple[Tensor, Tensor]:
        """Returns the features of `rows` still packed, and their counts."""
        acts, mask = self.pad(rows)
        return acts[mask], mask.sum(1)

    @staticmethod
    def join(parts: Sequence[Tuple[Tensor, Tensor]]) -> "ActionStore":
        counts = torch.cat([c for _, c in parts])
        offsets = torch.cat([counts.new_zeros(1), counts.cumsum(0)])
        return ActionStore(torch.cat([f for f, _ in parts]), offsets)


@dataclass
class EnvBatch:
    obs: Tensor
    oracle: Tensor
    belief: Tensor
    belief_mask: Tensor
    actions: ActionStore


def upload(env: SuphxVecEnv, device: torch.device) -> EnvBatch:
    # The env reuses its buffers, so this must copy even when the target is the CPU.
    def move(array: np.ndarray) -> Tensor:
        return torch.from_numpy(array).to(device, non_blocking=True, copy=True)

    feats, offsets = env.packed_actions()
    return EnvBatch(move(env.obs), move(env.oracle), move(env.belief), move(env.belief_mask),
                    ActionStore(move(feats), torch.from_numpy(offsets).to(device)))


class Batch(NamedTuple):
    """`scored` is false where a random move was played, so the result must not train the value heads."""

    obs: Tensor
    oracle: Tensor
    belief: Tensor
    belief_mask: Tensor
    acts: Tensor
    act_mask: Tensor
    chosen: Tensor
    winner: Tensor
    scored: Tensor


class DatasetStore:
    """Serves dataset batches, from GPU memory when the whole dataset fits there."""

    def __init__(self, data: SuphxDataset, device: torch.device, on_gpu: Optional[bool] = None):
        self.device = device
        if on_gpu is None:
            on_gpu = device.type == "cuda" and data.nbytes < 0.6 * torch.cuda.mem_get_info(device)[0]
        self.home = device if on_gpu else torch.device("cpu")
        self.fields = [torch.from_numpy(a).to(self.home) for a in
                       (data.obs, data.oracle, data.belief, data.belief_mask)]
        self.actions = ActionStore(torch.from_numpy(data.act_feats).to(self.home),
                                   torch.from_numpy(data.act_offsets).to(self.home))
        self.labels = [torch.from_numpy(a).to(self.home) for a in
                       (data.chosen, data.relative_winner, ~data.explored)]

    def batch(self, rows: Tensor) -> Batch:
        rows = rows.to(self.home)
        parts = [*(f[rows] for f in self.fields), *self.actions.pad(rows), *(f[rows] for f in self.labels)]
        return Batch(*(p.to(self.device, non_blocking=True) for p in parts))
