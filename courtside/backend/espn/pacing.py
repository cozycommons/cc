"""Randomized waits so ESPN polling never lands on a fixed beat."""

import random


def jittered(seconds: float, spread: float = 0.2) -> float:
    """Return `seconds` scaled by a random factor in [1 - spread, 1 + spread]."""
    return seconds * random.uniform(1 - spread, 1 + spread)
