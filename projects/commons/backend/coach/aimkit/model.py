"""The normalized inputs the aim engine reads. Each game's adapter converts into these.

Units are fixed so the engine never converts: seconds on one clock per match, metres in
the game's own world axes, degrees. Yaw is atan2(dy, dx) in those axes, pitch is up
positive. An adapter that can't fill an optional field leaves it None and the metrics
that need it are skipped.
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import NamedTuple

Vec = tuple[float, float, float]


class Shot(NamedTuple):
    id: int  # unique in the match; Hit.shot refers to it
    t: float
    player: str
    weapon: str
    weapon_class: str  # rifle, smg, pistol, sniper, shotgun, mg, other
    origin: Vec  # the shooter's eye
    yaw: float  # where the bullet went before random spread, recoil included
    pitch: float
    speed: float = 0.0  # horizontal, m/s
    view_yaw: float | None = None  # the player's own aim with no recoil, when the game records it
    view_pitch: float | None = None


class Sample(NamedTuple):
    t: float
    player: str
    head: Vec  # where a bullet aimed at this player's head should go


class Hit(NamedTuple):
    t: float
    shooter: str
    victim: str
    part: str  # head, body, leg
    damage: float = 0.0
    shot: int | None = None  # Shot.id when the adapter could tell which bullet it was


class Kill(NamedTuple):
    t: float
    killer: str
    victim: str


@dataclass
class Match:
    id: str
    map: str
    teams: dict[str, str]  # player -> team
    shots: list[Shot]
    samples: dict[str, Sequence[Sample]]  # player -> samples in time order
    hits: list[Hit] = field(default_factory=list)
    kills: list[Kill] = field(default_factory=list)
    tiers: dict[str, int] = field(default_factory=dict)  # player -> rank number, higher is better; optional
