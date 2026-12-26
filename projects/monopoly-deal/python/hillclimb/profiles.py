"""Bot weights as flat dicts: per-table bases, strategy archetypes, bounds and search moves.

The numbers mirror `ApexProfile` in `src/apex.rs`. `normalize` applies the same limits as
`ApexProfile::with_vec`, so a file on disk always says what the bot will actually use.
"""

from __future__ import annotations

from typing import Callable, Dict, List, NamedTuple, Optional, Tuple

Profile = Dict[str, float]

CLASSIC, NO_MERCY = "classic", "no_mercy"

HOLDS = (
    "hold_money", "hold_property", "hold_deal_breaker", "hold_steal", "hold_draw",
    "hold_color_rent", "hold_wild_rent", "hold_charge", "hold_booster",
)
BANK = (
    "bank_limit_0", "bank_slope_0", "bank_limit_1", "bank_slope_1",
    "bank_limit_2", "bank_slope_2", "bank_tail",
)
SITUATIONAL_NEUTRAL: Profile = {
    "behind_empty_bonus": 0.0,
    "behind_opp_mult": 1.0,
    "behind_bank_scale": 1.0,
    "behind_exposure_scale": 1.0,
    "behind_jsn_delta": 0.0,
    "behind_hand_scale": 1.0,
    "ahead_jsn_hold": 0.0,
    "ahead_bank_scale": 1.0,
    "ahead_exposure_scale": 1.0,
    "early_prop_scale": 1.0,
    "early_bank_scale": 1.0,
}
STRUCTURAL_NEUTRAL: Profile = {"fixes": 0, "bank_shield": 0.0, "feed_penalty": 0.0, "turn_urgency": 0.0}

FIX_BITS = {
    1: "jsn_no_counter", 2: "burst_not_rainbow", 4: "discard_whole_hand", 8: "no_prune",
    16: "tough_luck", 32: "draw5_theft", 64: "counter_costs_jsn", 128: "pay_flip_win",
    256: "go_again", 512: "burst_no_shrink", 1024: "reshuffle_theft",
    2048: "squash_baseline", 4096: "hand_aware_pay", 8192: "tough_luck_leader",
    16384: "k_seat_leader_threat",
}
NO_MERCY_FIXES = {16, 256, 8192}
MULTIPLAYER_FIXES = {2048}


class Format(NamedTuple):
    ruleset: str
    players: int

    @property
    def key(self) -> str:
        return f"{self.ruleset}{self.players}"


FORMATS = [Format(r, p) for p in (2, 3, 4) for r in (CLASSIC, NO_MERCY)]


def parse_formats(text: str) -> List[Format]:
    known = {f.key: f for f in FORMATS}
    if text == "all":
        return list(FORMATS)
    names = [name.strip().replace(":", "") for name in text.split(",") if name.strip()]
    unknown = [name for name in names if name not in known]
    if unknown or not names:
        raise ValueError(f"unknown formats {unknown}, choose from {', '.join(known)}")
    return [known[name] for name in dict.fromkeys(names)]


def fix_bits(fmt: Format) -> Dict[int, str]:
    skipped = set() if fmt.ruleset == NO_MERCY else set(NO_MERCY_FIXES)
    if fmt.players == 2:
        skipped |= MULTIPLAYER_FIXES
    return {b: n for b, n in FIX_BITS.items() if b not in skipped}


# Bases -----------------------------------------------------------------------------------------


def _curve(limit0, slope0, limit1, slope1, limit2, slope2, tail) -> Profile:
    return dict(zip(BANK, (limit0, slope0, limit1, slope1, limit2, slope2, tail)))


def untuned(fmt: Format) -> Profile:
    """`ApexProfile::untuned`."""
    p: Profile = {
        **_curve(4, 1.7, 14, 1.2, 26, 0.55, 0.15),
        "jsn_hold": 8, "jsn_reserve": 0,
        "debt_held": 0, "debt_held_leader": 0, "debt_owed": 0,
        "second_set_exposure": 1, "duo_bonus": 4, "leader_focus": 0.72,
        "second_set_bonus": 18, "burst_bonus": 20,
        "opp_table_weight": 0.85, "opp_two_sets_alarm": 14, "hand_value_scale": 1,
        **{name: 1 for name in HOLDS},
        "empty_hand_bonus": 0, "near_empty": 0,
        **STRUCTURAL_NEUTRAL, **SITUATIONAL_NEUTRAL,
        "rollout_turns": 3, "override_margin": 0.03, "override_z": 1.5, "trust_planner": True,
    }
    if fmt == (CLASSIC, 2):
        return p
    p.update(rollout_turns=4, trust_planner=False)
    if fmt.ruleset == CLASSIC:
        p.update(_curve(4, 1.7, 16, 1.2, 26, 0.5, 0.15))
        p.update(jsn_hold=9.5, jsn_reserve=2, leader_focus=0.76, override_margin=0.015, override_z=0.8)
    elif fmt.players == 2:
        p.update(_curve(3, 1.7, 6, 1.1, 9, 0.45, 0.05))
        p.update(jsn_hold=11, jsn_reserve=5, debt_held=13, debt_held_leader=13, debt_owed=13,
                 override_margin=0.012, override_z=0.5)
    elif fmt.players == 3:
        p.update(_curve(4, 1.7, 11, 1.15, 14, 0.4, 0.1))
        p.update(jsn_hold=12.5, jsn_reserve=8, debt_held=7, debt_held_leader=11, debt_owed=13.5,
                 second_set_exposure=1.25, leader_focus=0.76, override_margin=0.012, override_z=0.6)
    else:
        p.update(_curve(4, 1.7, 14, 1.25, 18, 0.6, 0.1))
        p.update(jsn_hold=14, jsn_reserve=12, debt_held=5, debt_held_leader=11, debt_owed=14,
                 second_set_exposure=1.35, leader_focus=0.76, override_margin=0.012, override_z=0.6)
    return p


def _holds(*values) -> Profile:
    return dict(zip(HOLDS, values))


def for_table(fmt: Format) -> Profile:
    """`ApexProfile::for_table`: the weights the shipped bot uses."""
    tuned: Dict[str, Profile] = {
        "classic2": {"empty_hand_bonus": 8, "near_empty": 0.5,
                     **_holds(0.65, 1.4, 1, 1, 1, 0.65, 1, 1, 1)},
        "classic3": {"second_set_exposure": 1.5, "hand_value_scale": 1.5, "empty_hand_bonus": 8,
                     **_holds(1, 1.5, 1, 1.5, 1.5, 1.5, 1, 1, 1)},
        "classic4": {"second_set_bonus": 11.7, "opp_table_weight": 0.5525, "hand_value_scale": 1.5,
                     "empty_hand_bonus": 32, **_holds(1, 1.5, 1, 1.5, 1, 1.5, 1, 1, 0.65)},
        "no_mercy2": {"second_set_bonus": 11.7, "empty_hand_bonus": 16, "near_empty": 0.65,
                      **_holds(0.65, 1, 1, 1, 1, 1, 1, 0.65, 1)},
        "no_mercy3": {"second_set_exposure": 1.5, "hand_value_scale": 1.5, "empty_hand_bonus": 40,
                      "near_empty": 0.7, **_holds(1, 1.5, 1, 2.25, 1.5, 1.5, 1, 1, 1)},
        "no_mercy4": {"opp_table_weight": 0.5525, "empty_hand_bonus": 8,
                      **_holds(0.65, 1, 1, 2.25, 1, 1, 1.5, 1, 1)},
    }
    return {**untuned(fmt), **tuned[fmt.key]}


# Bounds and steps ------------------------------------------------------------------------------

LEVELS = ("coarse", "medium", "fine")
STEPS_MUL = (1.5, 1.25, 1.1)


class Param(NamedTuple):
    lo: float
    hi: float
    steps: Tuple[float, float, float] = STEPS_MUL
    add: bool = False
    # Values to try when the weight is off, where a step from zero says little.
    kicks: Tuple[float, ...] = ()


BASE_PARAMS: Dict[str, Param] = {
    "bank_limit_0": Param(1, 12),
    "bank_slope_0": Param(0.1, 4.5),
    "bank_limit_1": Param(2, 28),
    "bank_slope_1": Param(0.05, 4.5),
    "bank_limit_2": Param(3, 42),
    "bank_slope_2": Param(0.02, 4.5),
    "bank_tail": Param(0, 4.5, kicks=(0.1,)),
    "jsn_hold": Param(2, 30),
    "jsn_reserve": Param(0, 28, (6, 3, 1.5), add=True),
    "debt_held": Param(0, 30, (5, 2.5, 1), add=True),
    "debt_held_leader": Param(0, 32, (5, 2.5, 1), add=True),
    "debt_owed": Param(0, 32, (5, 2.5, 1), add=True),
    "second_set_exposure": Param(0.2, 3),
    "duo_bonus": Param(-2, 16, (4, 2, 1), add=True),
    "leader_focus": Param(0, 1, (0.2, 0.1, 0.05), add=True),
    "second_set_bonus": Param(4, 40),
    "burst_bonus": Param(0, 45, kicks=(10, 20)),
    "opp_table_weight": Param(0.3, 1.6),
    "opp_two_sets_alarm": Param(0, 40, kicks=(7, 14)),
    "hand_value_scale": Param(0.4, 1.8),
    **{name: Param(0, 4, kicks=(0.4, 0.8)) for name in HOLDS},
    "empty_hand_bonus": Param(0, 40, (12, 6, 3), add=True, kicks=(8, 16, 32)),
    "near_empty": Param(0, 0.95, (0.2, 0.1, 0.05), add=True, kicks=(0.4, 0.65, 0.8)),
}
STRUCTURAL_PARAMS: Dict[str, Param] = {
    "bank_shield": Param(0, 3, (0.5, 0.25, 0.1), add=True, kicks=(0.4, 1.0)),
    "feed_penalty": Param(0, 12, (3, 1.5, 0.75), add=True, kicks=(3, 6)),
    "turn_urgency": Param(0, 1, (0.2, 0.1, 0.05), add=True, kicks=(0.15, 0.4)),
}
SITUATIONAL_PARAMS: Dict[str, Param] = {
    "behind_empty_bonus": Param(-40, 60, (12, 6, 3), add=True, kicks=(-16, 12, 28)),
    "behind_opp_mult": Param(0.4, 2.5),
    "behind_bank_scale": Param(0, 2.5, (2.0, 1.4, 1.15), kicks=(0.3,)),
    "behind_exposure_scale": Param(0, 3, (2.0, 1.4, 1.15), kicks=(0.3,)),
    "behind_jsn_delta": Param(-12, 12, (5, 2.5, 1.25), add=True),
    "behind_hand_scale": Param(0.4, 2),
    "ahead_jsn_hold": Param(0, 20, (6, 3, 1.5), add=True, kicks=(5, 10)),
    "ahead_bank_scale": Param(0.2, 3),
    "ahead_exposure_scale": Param(0.2, 3),
    "early_prop_scale": Param(0.4, 2.5),
    "early_bank_scale": Param(0.2, 2.5),
}
PARAMS: Dict[str, Param] = {**BASE_PARAMS, **STRUCTURAL_PARAMS, **SITUATIONAL_PARAMS}

UNCONSTRAINED, PLAY_DOWN, WAIT_AMBUSH = "unconstrained", "play_down", "wait_ambush"
LINEAGES = (UNCONSTRAINED, PLAY_DOWN, WAIT_AMBUSH)

# The last two limits stop a situational multiplier from undoing the style. `early_prop_scale`
# multiplies `hold_property`, so a high value means laying less in the opening.
LINEAGE_LIMITS: Dict[str, Dict[str, Tuple[Optional[float], Optional[float]]]] = {
    UNCONSTRAINED: {},
    PLAY_DOWN: {
        "hand_value_scale": (None, 1.05),
        "hold_property": (None, 1.15),
        "second_set_exposure": (None, 1.2),
        "behind_hand_scale": (None, 1.15),
        "early_prop_scale": (None, 1.15),
    },
    WAIT_AMBUSH: {
        "hand_value_scale": (1.25, None),
        "hold_property": (1.25, None),
        "behind_hand_scale": (0.8, None),
        "early_prop_scale": (0.8, None),
    },
}


def normalize(profile: Profile, lineage: str = UNCONSTRAINED) -> Profile:
    p = dict(profile)
    for name, spec in PARAMS.items():
        low, high = LINEAGE_LIMITS[lineage].get(name, (None, None))
        lo = spec.lo if low is None else max(spec.lo, low)
        hi = spec.hi if high is None else min(spec.hi, high)
        p[name] = min(max(p.get(name, SITUATIONAL_NEUTRAL.get(name, 0.0)), lo), hi)
    p["bank_limit_1"] = max(p["bank_limit_1"], p["bank_limit_0"] + 1)
    p["bank_limit_2"] = max(p["bank_limit_2"], p["bank_limit_1"] + 1)
    p["bank_slope_1"] = min(p["bank_slope_1"], p["bank_slope_0"])
    p["bank_slope_2"] = min(p["bank_slope_2"], p["bank_slope_1"])
    p["bank_tail"] = min(p["bank_tail"], p["bank_slope_2"])
    for name in PARAMS:
        p[name] = round(p[name], 5)
    p["fixes"] = int(p.get("fixes", 0))
    return p


def changes(base: Profile, new: Profile) -> Profile:
    return {k: v for k, v in new.items() if v != base.get(k)}


# Archetypes ------------------------------------------------------------------------------------


def _bank_shape(fmt: Format, limits: float, slopes: float) -> Profile:
    base = untuned(fmt)
    return {k: base[k] * (limits if "limit" in k else slopes) for k in BANK}


def _debts(fmt: Format, held: float, leader: float, owed: float) -> Profile:
    if fmt.ruleset == CLASSIC:
        return {}
    return {"debt_held": held, "debt_held_leader": leader, "debt_owed": owed}


def play_down(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Lay sets early and empty the hand. Starts from the best such bot found so far."""
    if fmt.key in ("classic2", "no_mercy2", "no_mercy4"):
        seed = for_table(fmt)
    elif fmt.key == "no_mercy3":
        seed = {**untuned(fmt), "empty_hand_bonus": 28, "near_empty": 0.7, "hold_steal": 2.25}
    else:
        seed = {**untuned(fmt), "empty_hand_bonus": 16, "near_empty": 0.4}
    return normalize(seed, PLAY_DOWN)


def wait_ambush(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Keep sets hidden in hand and finish in one burst."""
    if fmt.key in ("classic3", "classic4", "no_mercy3"):
        seed = for_table(fmt)
    else:
        seed = {**untuned(fmt), "second_set_exposure": 1.5, "hand_value_scale": 1.5, "empty_hand_bonus": 8,
                "hold_property": 1.5, "hold_steal": 1.5, "hold_draw": 1.5, "hold_color_rent": 1.5}
        if fmt.key == "no_mercy4":
            seed.update(empty_hand_bonus=14, hold_steal=2.25)
    return normalize(seed, WAIT_AMBUSH)


def cyclone(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Empty the hand every turn to draw five."""
    return normalize({
        **untuned(fmt), **_bank_shape(fmt, 0.55, 0.45), **_debts(fmt, 18, 24, 22),
        "jsn_hold": 5.5, "jsn_reserve": 0, "second_set_exposure": 0.45, "duo_bonus": 10,
        "leader_focus": 0.65, "second_set_bonus": 28, "burst_bonus": 10, "opp_table_weight": 0.75,
        "opp_two_sets_alarm": 18, "hand_value_scale": 0.55,
        **_holds(0.35, 0.55, 1.6, 1.4, 0.5, 0.5, 0.6, 0.45, 0.4),
        "empty_hand_bonus": 40, "near_empty": 0.72,
    })


def banker_fortress(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Build a deep bank before exposing sets."""
    return normalize({
        **untuned(fmt), **_bank_shape(fmt, 1.4, 1.7), **_debts(fmt, 4, 12, 16),
        "jsn_hold": 16, "jsn_reserve": 8, "second_set_exposure": 2.4, "duo_bonus": 5.5,
        "leader_focus": 0.75, "second_set_bonus": 9, "burst_bonus": 36, "opp_table_weight": 0.5,
        "opp_two_sets_alarm": 20, "hand_value_scale": 1.65, "bank_shield": 0.6,
        **_holds(0.3, 2.1, 2.2, 2.6, 0.85, 0.7, 0.8, 0.45, 0.4),
        "empty_hand_bonus": 0, "near_empty": 0,
    })


def shark_disruptor(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Tear down the leader with steals, rent and debt."""
    return normalize({
        **untuned(fmt), **_bank_shape(fmt, 0.7, 0.9), **_debts(fmt, 3, 26, 18),
        "jsn_hold": 18, "jsn_reserve": 16, "second_set_exposure": 2.2, "duo_bonus": 4,
        "leader_focus": 0.95, "second_set_bonus": 8, "burst_bonus": 30, "opp_table_weight": 1.35,
        "opp_two_sets_alarm": 32, "hand_value_scale": 1.25,
        **_holds(0.65, 1.75, 0.55, 0.45, 0.9, 0.75, 0.5, 0.45, 0.6),
        "empty_hand_bonus": 24, "near_empty": 0.35,
    })


def jsn_turtle(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Hoard Just Say No and never show a second set unprotected."""
    return normalize({
        **untuned(fmt), "jsn_hold": 26, "jsn_reserve": 22, "second_set_exposure": 2.8,
        "second_set_bonus": 8, "burst_bonus": 36, "hand_value_scale": 1.4, "hold_property": 1.8,
        "hold_deal_breaker": 1.5, "empty_hand_bonus": 0, "near_empty": 0, "ahead_jsn_hold": 8,
    })


def duo_sprinter(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Race with two-card sets."""
    return normalize({
        **untuned(fmt), "duo_bonus": 14, "second_set_bonus": 30, "burst_bonus": 28,
        "second_set_exposure": 0.6, "opp_table_weight": 0.6, "hand_value_scale": 0.85,
        "hold_property": 0.7, "empty_hand_bonus": 20, "near_empty": 0.6, "early_prop_scale": 0.6,
    })


def salvage_desperado(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Play normally until behind, then dump the hand, ignore the bank and hit the leader."""
    return normalize({
        **(base or for_table(fmt)), "behind_empty_bonus": 32, "behind_opp_mult": 1.7,
        "behind_bank_scale": 0.15, "behind_exposure_scale": 0.3, "behind_jsn_delta": -4,
        "behind_hand_scale": 0.6,
    })


def salvage_sniper(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Play normally until behind, then keep the combo and Just Say No for one swing at the leader."""
    return normalize({
        **(base or for_table(fmt)), "behind_empty_bonus": -40, "behind_opp_mult": 1.7,
        "behind_bank_scale": 0.8, "behind_exposure_scale": 1.5, "behind_jsn_delta": 7,
        "behind_hand_scale": 1.5,
    })


def ahead_fortress(fmt: Format, base: Optional[Profile] = None) -> Profile:
    """Play normally until two sets are down, then build a bank and guard with Just Say No."""
    return normalize({
        **(base or for_table(fmt)), "ahead_jsn_hold": 12, "ahead_bank_scale": 1.8, "ahead_exposure_scale": 1.6,
    })


ARCHETYPES: Dict[str, Callable[..., Profile]] = {
    f.__name__: f
    for f in (
        play_down, wait_ambush, cyclone, banker_fortress, shark_disruptor, jsn_turtle,
        duo_sprinter, salvage_desperado, salvage_sniper, ahead_fortress,
    )
}


def ideas(fmt: Format, base: Profile) -> Dict[str, Profile]:
    """Single ideas for the first stage, each as the fields it changes in `base`."""
    out: Dict[str, Profile] = {}
    bits = fix_bits(fmt)
    for bit, name in bits.items():
        out[f"fix_{name}"] = {"fixes": bit}
    out["fix_all"] = {"fixes": sum(b for b in bits if b != 512)}
    for name, spec in STRUCTURAL_PARAMS.items():
        if name == "turn_urgency" and fmt.players == 2:
            continue
        for value in spec.kicks:
            out[f"{name}={value:g}"] = {name: value}
    for name, build in ARCHETYPES.items():
        out[name] = changes(base, build(fmt, base))
    return {name: diff for name, diff in out.items() if changes(base, {**base, **diff})}


def with_idea(cur: Profile, diff: Profile) -> Profile:
    new = {**cur, **diff}
    if "fixes" in diff:
        new["fixes"] = int(cur["fixes"]) | int(diff["fixes"])
    return normalize(new)


# Moves -----------------------------------------------------------------------------------------

# Joint moves: fields, then one step direction per field for each candidate.
BLOCKS: Dict[str, Tuple[Tuple[str, ...], Tuple[Tuple[int, ...], ...]]] = {
    "block:empty_hand": (
        ("empty_hand_bonus", "near_empty"),
        ((1, 1), (1, -1), (-1, 1), (-1, -1)),
    ),
    "block:hold_or_lay": (
        ("hand_value_scale", "hold_property", "second_set_exposure"),
        ((1, 1, 1), (-1, -1, -1), (1, -1, 1), (-1, 1, -1)),
    ),
    "block:bank_curve": (
        ("bank_slope_0", "bank_slope_1", "bank_limit_1"),
        ((1, 1, 1), (-1, -1, -1), (1, -1, -1), (-1, 1, 1)),
    ),
    "block:jsn": (
        ("jsn_hold", "jsn_reserve"),
        ((1, 1), (-1, -1), (1, -1), (-1, 1)),
    ),
    "block:attack": (
        ("opp_table_weight", "leader_focus", "opp_two_sets_alarm"),
        ((1, 1, 1), (-1, -1, -1), (1, -1, 0), (-1, 1, 1)),
    ),
    "block:finish": (
        ("second_set_bonus", "burst_bonus", "second_set_exposure"),
        ((1, 0, -1), (-1, 1, 1), (1, 1, 0), (-1, -1, 0)),
    ),
    "block:bombs": (
        ("hold_deal_breaker", "hold_steal", "hold_color_rent"),
        ((1, 1, 1), (-1, -1, -1), (1, 1, -1), (-1, -1, 1)),
    ),
    "block:behind": (
        ("behind_empty_bonus", "behind_opp_mult", "behind_bank_scale", "behind_exposure_scale", "behind_hand_scale"),
        ((1, 1, -1, -1, -1), (0, 1, -1, 1, 1), (0, 1, 0, 0, 0), (1, 0, -1, -1, 0), (-1, -1, 1, 1, 1)),
    ),
    "block:behind_guard": (
        ("behind_jsn_delta", "behind_hand_scale", "behind_opp_mult"),
        ((1, 1, 1), (-1, -1, 1), (1, 0, 0), (-1, 0, 0)),
    ),
    "block:ahead": (
        ("ahead_jsn_hold", "ahead_bank_scale", "ahead_exposure_scale"),
        ((1, 1, 1), (1, 0, 0), (0, 1, 1), (0, -1, -1)),
    ),
    "block:early": (
        ("early_prop_scale", "early_bank_scale"),
        ((1, -1), (-1, 1), (1, 1), (-1, -1)),
    ),
}
SITUATIONAL_BLOCKS = ("block:behind", "block:behind_guard", "block:ahead", "block:early")


def _shift(name: str, value: float, direction: int, level: int) -> float:
    if direction == 0:
        return value
    spec = PARAMS[name]
    if value == 0 and spec.kicks and spec.lo >= 0:
        return spec.kicks[len(spec.kicks) // 2] if direction > 0 else 0.0
    step = spec.steps[level]
    if spec.add:
        return value + direction * step
    return value * step if direction > 0 else value / step


def climb_moves(fmt: Format, level: int) -> List[str]:
    """Moves for one pass over everything. The same list for every lineage."""
    names = [n for n in BASE_PARAMS if fmt.ruleset == NO_MERCY or not n.startswith("debt_")]
    names += [n for n in STRUCTURAL_PARAMS if n != "turn_urgency" or fmt.players > 2]
    if level == 0:
        names += [f"fix:{bit}" for bit in fix_bits(fmt)]
    return list(BLOCKS) + names


def salvage_moves(fmt: Format, level: int) -> List[str]:
    return list(SITUATIONAL_BLOCKS) + list(SITUATIONAL_PARAMS)


def max_candidates(move: str) -> int:
    if move.startswith("fix:"):
        return 1
    if move.startswith("block:"):
        return len(BLOCKS[move][1])
    return max(2, len(PARAMS[move].kicks))


def candidates(move: str, cur: Profile, lineage: str, level: int) -> List[Profile]:
    """Profiles one move away from `cur`, inside the lineage limits, without repeats."""
    raw: List[Profile] = []
    if move.startswith("fix:"):
        raw.append({**cur, "fixes": int(cur["fixes"]) ^ int(move[4:])})
    elif move.startswith("block:"):
        fields, directions = BLOCKS[move]
        for signs in directions:
            raw.append({**cur, **{f: _shift(f, cur[f], d, level) for f, d in zip(fields, signs)}})
    elif cur[move] == 0 and PARAMS[move].kicks:
        raw += [{**cur, move: v} for v in PARAMS[move].kicks]
    else:
        raw += [{**cur, move: _shift(move, cur[move], d, level)} for d in (-1, 1)]
    if move == "near_empty" and cur["empty_hand_bonus"] == 0 and cur["behind_empty_bonus"] <= 0:
        return []
    out: List[Profile] = []
    for p in (normalize(x, lineage) for x in raw):
        if p != cur and p not in out:
            out.append(p)
    return out
