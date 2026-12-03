"""Research-only title policies on the league-sim sw_healthy baseline."""
from __future__ import annotations

import numpy as np

from .league import League, STREAM_MARGIN, assign
from .rules import STARTING_SLOTS


class TitleLeague(League):
    def __init__(self, *args, variant: dict, **kwargs):
        super().__init__(*args, **kwargs)
        self.variant = variant
        self._round_opponents: dict[int, int | None] = {}
        self._clinched: dict[int, bool] = {}
        self.trigger_days = self.trigger_adds = 0
        self.trailing_days = self.leading_days = 0

    def _clinched_berth(self, period: int) -> bool:
        """Banked wins only. Count every rival who can still tie or pass us."""
        if period not in self._clinched:
            regular = [k for k, row in enumerate(self.t.periods) if row.kind == 'regular']
            wins = [0.0] * self.rules.teams
            for rnd, k in enumerate(regular[:period]):
                for a, b in self.draws.schedule[rnd]:
                    lhs = self.teams[a].period_points[k]
                    rhs = self.teams[b].period_points[k]
                    wins[a] += 1.0 if lhs > rhs else 0.5 if lhs == rhs else 0.0
                    wins[b] += 1.0 if rhs > lhs else 0.5 if lhs == rhs else 0.0
            remaining = len(regular) - period
            challengers = sum(w + remaining >= wins[0] for w in wins[1:])
            self._clinched[period] = challengers < self.rules.playoff_teams
        return self._clinched[period]

    def _win_probability(self, day: int, end: int, k_period: int, opponent: int) -> float:
        """Roll out the two current rosters using legal starts and only as-of values."""
        t = self.t
        draws = self.variant['draws']
        rng = np.random.default_rng([self._crc, day])
        banked = self.teams[0].period_points.get(k_period, 0.0)
        banked -= self.teams[opponent].period_points.get(k_period, 0.0)
        margin_mean = np.full(draws, banked)
        margin_var = np.zeros(draws)
        for k, sign in ((0, 1), (opponent, -1)):
            ix = np.array([t.index[p] for p in self.teams[k].roster])
            chance = np.where(t.out[day, ix], 0.05, np.clip(t.avail[day, ix], 0.0, 1.0))
            mean = t.ppg[day, ix]
            ranked = sorted(zip(self.teams[k].roster, mean * chance), key=lambda item: (-item[1], item[0]))
            starts = np.zeros(len(t.players), dtype=int)
            for d in range(day, end + 1):
                order = [p for p, value in ranked if value >= 0 and t.has_game[d, t.index[p]]]
                for p in assign(order, STARTING_SLOTS, self.positions).values():
                    starts[t.index[p]] += 1
            # Independent game appearances reduce to a binomial count per player.
            # Conditional on those counts, independent normal scores sum to one normal.
            played = rng.binomial(starts[ix, None], chance[:, None], (len(ix), draws))
            margin_mean += sign * (mean[:, None] * played).sum(axis=0)
            margin_var += (self.sd[ix, None] ** 2 * played).sum(axis=0)
        margin = margin_mean + rng.standard_normal(draws) * np.sqrt(margin_var)
        tie_wins = self._seeds().index(0) < self._seeds().index(opponent) if np.any(margin == 0) else False
        return float(np.mean((margin > 0) | ((margin == 0) & tie_wins)))

    def _stream(self, i, k, fa_order, margin=STREAM_MARGIN, **kwargs) -> None:
        if k != 0 or self.teams[k].adds_left <= 0:
            return super()._stream(i, k, fa_order, margin, **kwargs)

        variant = self.variant
        k_period = self.t.period_of[i]
        period = self.t.periods[k_period]
        kind = variant['kind']
        before = self.teams[k].adds
        if kind == 'clinch' and period.kind == 'regular' and self._clinched_berth(k_period):
            def semifinal(p: int) -> float:
                j = self.t.index[p]
                return float(self.t.ppg[i, j] * self.t.semifinal_games[i, j])

            fa_order = sorted(fa_order, key=lambda p: (-semifinal(p), p))
            kwargs['week_value'] = semifinal
        elif kind in ('aggression', 'odds') and period.kind == 'playoff':
            if k_period not in self._round_opponents:
                self._round_opponents[k_period] = self._opponent(k_period, k)
            opponent = self._round_opponents[k_period]
            if opponent is None:
                return super()._stream(i, k, fa_order, margin, **kwargs)
            if kind == 'aggression':
                margin = variant['min_gain']
                kwargs.update(scope=variant['rotating_spots'], per_day=variant['daily_cap'])
            else:
                if (self.t.days[period.end] - self.t.days[i]).days >= variant['late_days']:
                    return super()._stream(i, k, fa_order, margin, **kwargs)
                probability = self._win_probability(i, period.end, k_period, opponent)
                if probability <= variant['behind']:
                    z = variant['z']
                    self.trailing_days += 1
                elif probability >= variant['ahead']:
                    z = -variant['z']
                    self.leading_days += 1
                else:
                    return super()._stream(i, k, fa_order, margin, **kwargs)
                fa_order = sorted(fa_order, key=lambda p: (-self._week_z(i, p, z), p))
                kwargs['alternative_rank'] = True
        else:
            return super()._stream(i, k, fa_order, margin, **kwargs)

        self.trigger_days += 1
        super()._stream(i, k, fa_order, margin, **kwargs)
        self.trigger_adds += self.teams[k].adds - before
