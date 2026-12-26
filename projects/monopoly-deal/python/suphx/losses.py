"""Losses shared by the supervised and reinforcement stages. All expect float32 logits."""

from __future__ import annotations

from typing import Optional

import torch
import torch.nn.functional as F
from torch import Tensor


def policy_loss(logits: Tensor, mask: Tensor, chosen: Tensor, smoothing: float = 0.0) -> Tensor:
    logp = F.log_softmax(logits, -1)
    loss = -logp.gather(1, chosen[:, None]).squeeze(1)
    if smoothing:
        uniform = -(logp * mask).sum(1) / mask.sum(1)
        loss = (1.0 - smoothing) * loss + smoothing * uniform
    return loss.mean()


def winner_loss(logits: Tensor, winner: Tensor, scored: Optional[Tensor] = None) -> Tensor:
    """Cross-entropy over seats relative to the observer. Draws (-1) carry no gradient."""
    if scored is not None:
        winner = winner.masked_fill(~scored, -1)
    total = F.cross_entropy(logits, winner, ignore_index=-1, reduction="sum")
    return total / (winner >= 0).sum().clamp(min=1)


def belief_loss(logits: Tensor, target: Tensor, mask: Tensor) -> Tensor:
    loss = F.binary_cross_entropy_with_logits(logits, target, reduction="none")
    return (loss * mask).sum() / mask.sum().clamp(min=1.0)


def outcome(winner: Tensor) -> Tensor:
    """+1 when the observer wins, -1 when someone else does, 0 for a draw."""
    return (winner == 0).float() - (winner > 0).float()


def critic_loss(value: Tensor, winner: Tensor, scored: Tensor) -> Tensor:
    return ((value - outcome(winner)).square() * scored).sum() / scored.sum().clamp(min=1)


def entropy(logits: Tensor) -> Tensor:
    logp = F.log_softmax(logits, -1)
    return -(logp.exp() * logp).sum(-1)


def kl_divergence(reference_logits: Tensor, logits: Tensor) -> Tensor:
    """KL(reference || policy), which grows when the policy drops a move the reference plays."""
    reference = F.log_softmax(reference_logits, -1)
    return (reference.exp() * (reference - F.log_softmax(logits, -1))).sum(-1)


def mask_oracle(oracle: Tensor, dropout: float) -> Tensor:
    """Suphx oracle guiding: hides each perfect-information feature with probability `dropout`."""
    return oracle * torch.bernoulli(torch.full_like(oracle, 1.0 - dropout))
