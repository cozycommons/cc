"""Tensor sizes shared with `src/suphx.rs` and names for the slots written by `src/features.rs`."""

from __future__ import annotations

from typing import List

import numpy as np

OBS_DIM = 256
ACT_DIM = 64
ORACLE_DIM = 224
BELIEF_DIM = 64
BELIEF_SLOTS = 4

RULESETS = ("classic", "no_mercy")

COLORS = ("Brown", "LightBlue", "Pink", "Orange", "Red", "Yellow", "Green", "DarkBlue", "Railroad", "Utility")
SET_SIZES = (2, 3, 3, 3, 3, 3, 3, 2, 4, 2)

BELIEF_TARGETS = (
    "jsn", "2plus_jsn", "deal_breaker", "steal_bomb", "tempo_bomb", "wild", *(f"color_{c}" for c in COLORS),
)
BELIEF_PER_SLOT = len(BELIEF_TARGETS)

ACTION_KINDS = (
    "EndTurn", "BankCard", "PlayProperty", "FlipWild", "PassGo", "GoAgain", "House", "Hotel", "Shack", "Rent",
    "DebtCollector", "Birthday", "SlyDeal", "ForcedDeal", "DealBreaker", "Yoink", "ForcedDebt", "Heist",
    "UnfairTrade", "TaxCollector", "MarketCrash", "SuperSlyDeal", "Repossession", "ToughLuck", "SettleDebt",
    "AcceptEffect", "PlayJSN", "PayBank", "PayProperty", "PayBuilding", "PickCard", "KeepTaxCard",
    "KeepRepossessed", "AssignCard", "Discard",
)
DECISION_KINDS = ("main turn", "respond", "pay", "pick card", "tax", "repossession", "debt card", "discard")
HAND_BUCKETS = (
    *COLORS, "DualWild", "RainbowWild", "$1M", "$2M", "$3M", "$4M", "$5M", "$10M", "$15M", "DualRent", "WildRent",
    "Dual2xRent", "Wild2xRent", "DealBreaker", "JustSayNo", "PassGo", "DebtCollector", "Birthday", "SlyDeal",
    "ForcedDeal", "House", "Hotel", "DoubleRent", "PassGoGoGo", "GoAgain", "Shack", "Yoink", "ForcedDebt",
    "Heist", "UnfairTrade", "TaxCollector", "Crash/SuperSly/Repo/ToughLuck",
)

_DECISION = 8
_HAND = 22
_MINE = _HAND + len(HAND_BUCKETS)
_MY_COLORS = _MINE + 8
_OPPONENTS = _MINE + 30
_OPPONENT_WIDTH = 28
_TRACKER = _OPPONENTS + BELIEF_SLOTS * _OPPONENT_WIDTH
OBS_JSN_PRIOR = _TRACKER + 14

_ACT_FLAGS = {35: "completes a set", 36: "wins now", 37: "breaks a set", 46: "forces a debt chip", 54: "action to bank"}


def opponent_sets(obs: np.ndarray, num_players: int) -> np.ndarray:
    """Complete sets per opponent, clockwise from the observer: `[B, num_players - 1]`."""
    columns = [_OPPONENTS + o * _OPPONENT_WIDTH + 1 for o in range(num_players - 1)]
    return np.rint(obs[:, columns] * 3.0).astype(np.int64)


def is_behind(my_sets: np.ndarray, max_opp_sets: np.ndarray) -> np.ndarray:
    return (max_opp_sets >= 2) & (my_sets < 2)


def action_kind(act_feats: np.ndarray) -> np.ndarray:
    return act_feats[..., : len(ACTION_KINDS)].argmax(-1)


def describe_action(feat: np.ndarray) -> str:
    notes = [f"${feat[42] * 15:.0f}M card"] if feat[42] > 0 else []
    notes += [text for slot, text in _ACT_FLAGS.items() if feat[slot] >= 0.99]
    if feat[41] > 0 and feat[42] == 0:
        notes.append(f"gain {feat[41] * 15:.0f}")
    if feat[44] > 0:
        notes.append(f"set {feat[44]:.0%} full")
    if feat[55] > 0:
        notes.append(f"target has {feat[38] * 3:.0f} sets, {feat[55] * 7:.0f} cards")
    kind = ACTION_KINDS[int(action_kind(feat))]
    return f"{kind} ({', '.join(notes)})" if notes else kind


def _colors(fractions: np.ndarray) -> str:
    counts = [(c, round(float(f) * size), size) for c, f, size in zip(COLORS, fractions, SET_SIZES)]
    return " ".join(f"{c} {n}/{size}" for c, n, size in counts if n) or "nothing"


def describe_obs(obs: np.ndarray, num_players: int) -> str:
    hand: List[str] = []
    for name, value in zip(HAND_BUCKETS, obs[_HAND:_MINE]):
        n = round(float(value) * 4)
        if n:
            hand.append(name if n == 1 else f"{n}x {name}")
    parts = [
        f"turn {obs[2] * 60:.0f}, {DECISION_KINDS[int(obs[_DECISION:_DECISION + 8].argmax())]}, "
        f"{obs[3] * 3:.0f} plays left",
        f"hand: {', '.join(hand) or 'empty'}",
        f"me: {obs[_MINE] * 3:.0f} sets, ${obs[_MINE + 1] * 25:.0f}M, "
        f"{_colors(obs[_MY_COLORS:_MY_COLORS + 10])}",
    ]
    for o in range(num_players - 1):
        opp = obs[_OPPONENTS + o * _OPPONENT_WIDTH:][:_OPPONENT_WIDTH]
        parts.append(f"opp+{o + 1}: {opp[1] * 3:.0f} sets, ${opp[2] * 25:.0f}M, {opp[5] * 7:.0f} cards, "
                     f"{_colors(opp[10:20])}")
    return "; ".join(parts)
