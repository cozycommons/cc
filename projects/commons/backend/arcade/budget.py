from __future__ import annotations

import time


class Budget:
    """Tokens that refill at a steady rate, up to a burst."""

    def __init__(self, per_second: float, burst: float):
        self.per_second = per_second
        self.burst = burst
        self.tokens = burst
        self.filled_at = time.monotonic()

    def fill(self, now: float | None = None) -> float:
        now = time.monotonic() if now is None else now
        self.tokens = min(self.burst, self.tokens + max(0.0, now - self.filled_at) * self.per_second)
        self.filled_at = now
        return self.tokens

    def take(self, now: float | None = None) -> bool:
        if self.fill(now) < 1.0:
            return False
        self.tokens -= 1.0
        return True
