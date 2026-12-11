"""One simulated league: snake draft, daily legal lineups, adds under the matchup budget, H2H.

Team 0 is the focal team; teams 1..11 are the market opponents. Decisions read `Tables` rows
for the current day (known before its games) and `Preseason`; outcomes (`fpts`, `played`) are
read only after every lineup for that day is set.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Iterable, Sequence

import zlib
from datetime import timedelta

import numpy as np

from .projections import Preseason, Tables
from .rules import POSITIONAL_SLOTS, STARTING_SLOTS, LeagueRules, eligible

DRAFT_STRATEGIES = ('best_ppg', 'best_total', 'vor', 'stars_scrubs', 'balanced_floor',
                    'young_upside', 'injury_discount', 'market')
POLICIES = ('none', 'stream', 'form_chaser', 'shrunk_picker')
# andre-policies-v1 (protocol-andre.json): habits read off one real manager, scored against 'stream'.
ANDRE_POLICIES = ('stream', 'stream_hold', 'riser', 'riser_stream', 'riser_stream_hold')
# swing-policies-v1 (protocol-swing.json): rank streams and starters by ceiling (ppg + Z x sd), always or when behind.
SWING_POLICIES = ('stream', 'ceiling_stream', 'swing_when_behind', 'swing_late_behind')
# drop-scope-v1 (protocol-dropscope.json): how wide a stream may reach for its drop.
DROPSCOPE_POLICIES = ('stream', 'stream_bottom3', 'stream_bottom4', 'stream_below_bar')
DROP_SCOPE = {'stream_bottom3': 3, 'stream_bottom4': 4, 'stream_below_bar': 'bar'}
# autopilot-knobs-v1 (protocol-autopilot-knobs.json): autopilot's shape, one swap a day, (rotating spots, min gain).
AUTOPILOT_POLICIES = {'auto2': (2, 15.0), 'auto3': (3, 15.0), 'auto4': (4, 15.0),
                      'auto2_gain10': (2, 10.0), 'auto2_gain5': (2, 5.0)}
# autopilot-knobs-v2 (protocol-autopilot-knobs-v2.json): combined knobs, (spots, min gain, swaps a day).
AUTOPILOT_V2 = {'auto2': (2, 15.0, 1), 'auto3_gain5': (3, 5.0, 1), 'auto4_gain5': (4, 5.0, 1),
                'auto3_gain5_cap2': (3, 5.0, 2), 'auto4_gain5_cap2': (4, 5.0, 2)}
# autopilot-longterm-v1 (protocol-autopilot-longterm.json): the promoted shape, ranking on week + w x rest-of-season.
LONGTERM_WEIGHTS = {'auto3_gain5_cap2': 0.0, 'lt_w02': 0.02, 'lt_w05': 0.05, 'lt_w10': 0.10}
# stream-worth-sim-v1 (protocol-stream-worth.json): the live shape with stream-worth-v1's guards, (healthy, two games).
STREAM_WORTH = {'sw_healthy': (True, False), 'sw_starts': (False, True), 'sw_live': (True, True)}
WORTH_DAYS, WORTH_SHARE, WORTH_GAMES = 15, 0.85, 2
# stream-since-v1 (protocol-stream-since.json): sw_healthy counted only on team games since his situation last changed.
# Values: (skip games before he joined his club, skip games the report listed him Out and add returners, returners
# only once his club has listed him: stream-since-v2).
STREAM_SINCE = {'sw_since': (True, True, False), 'sw_since2': (True, True, True)}
AUTOPILOT_SHAPES = {**{k: (*v, 1) for k, v in AUTOPILOT_POLICIES.items()}, **AUTOPILOT_V2,
                    **{k: (3, 5.0, 2) for k in (*LONGTERM_WEIGHTS, *STREAM_WORTH, *STREAM_SINCE)}}
# Hill-climb policies share the same controls: (recent-drop days, observed-v1).
HILL_CLIMB = {'shipped': (14, True), 'readd_off': (0, True), 'observed_off': (14, False),
              # luck-neutral-sim-v1: observed-v1.1 on FPTS and on luck-neutral FPTS (Tables.extra_ppg names).
              'shipped11': (14, 'v11'), 'neutral11': (14, 'neutral')}
CLIMB_ACTIVE_PLAY = 0.97
# planner-rules-v1 (protocol-planner-rules.json): keep-cost soft holds, (two-start rule, one hold value).
PLANNER_RULES = {'kc_now': (False, False), 'kc_two_starts': (True, False), 'kc_one_value': (False, True),
                 'kc_both': (True, True)}
PLANNER_GAIN, PLANNER_PER_DAY, PLANNER_MIN_GAMES = 5.0, 2, 2
KEEP_HORIZON_DAYS, LONG_PLAY = 7, 0.773   # keep-cost-v1's horizon; horizon-v1's long-run play rate
KEPT_DAYS = 21              # autopilot-longterm-v1: an in-season add held this long and still rostered is a kept find
AUTOPILOT_POOL = 0.8        # autopilot's 80% pool check: 0.8 x the add's value must still beat the drop's
OPPONENT = ('market', 'stream')
ORACLE = 'oracle'   # drafts on realized season totals: a planted ceiling, never a strategy

STREAM_SPOTS = 2            # bottom K roster spots by rest-of-season value are streamable
STREAM_MARGIN = 5.0         # FA week value must beat the dropped player's by 5 points
STREAM_PER_DAY = 2
WEEKLY_SWAPS = 3            # form chaser and shrunk picker: at most 3 swaps at a period's start
FORM_MARGIN = 5.0           # per-game form edge
SHRUNK_MARGIN = 30.0        # rest-of-season points edge
HEALTHY_AVAIL = 0.85        # injury-discount buyer's assumption for a lost-season player
LOST_SEASON = 0.55          # last season availability under this marks a lost season
YOUNG_AGE, YOUNG_BONUS = 25.0, 0.03
MARKET_SIGMA_COMMON, MARKET_SIGMA_MANAGER = 0.10, 0.05
HOLD_DAYS = 4               # stream_hold and riser: our own add stays at least 4 days
HOLD_STREAM_MARGIN = 10.0   # stream_hold's week edge
RISER_MIN_RECENT, RISER_JUMP = 26.0, 8.0     # last-2-game minutes, and their jump over the prior games
RISER_SCALE_CLIP = (0.5, 2.0)                # role value = ppg x clip(recent / season minutes)
RISER_MARGIN, RISER_SPOTS, RISER_PER_DAY = 3.0, 3, 1
CEILING_Z, LATE_DAY = 1.0, 3   # swing: one game-to-game SD of upside; late = 4th day of a period onward
BAR_FREE_AGENTS, BAR_MARGIN = 3, 0.05   # drop-scope below_bar: autopilot's hold-bar shape on rest-of-season value


def assign(order: Sequence[int], slots: Sequence[str], positions: dict[int, str]) -> dict[int, int]:
    """Slot index -> player. Kuhn augmenting paths in `order`: an earlier player is never
    unseated, so processing by descending value gives the best legal lineup."""
    owner: dict[int, int] = {}

    def place(p: int, seen: set[int]) -> bool:
        ok = eligible(positions.get(p))
        for s, name in enumerate(slots):
            if name in ok and s not in seen:
                seen.add(s)
                if s not in owner or place(owner[s], seen):
                    owner[s] = p
                    return True
        return False

    for p in order:
        place(p, set())
    return owner


@dataclass(frozen=True)
class Draws:
    """Every random number one replication needs, drawn before any pairing runs, so all
    pairings in a replication share draft slots, noise, schedule and claim order."""
    slot_of_team: tuple[int, ...]      # draft slot (0-based) for each team; team 0 is focal
    noise_common: np.ndarray           # market consensus error per pool player (log scale)
    noise_manager: np.ndarray          # [team, player] manager error
    schedule: tuple[tuple[tuple[int, int], ...], ...]   # weekly pairings, one round robin cycled
    claim_order: np.ndarray            # [day, team] order teams act in, first come first served


def make_draws(rng: np.random.Generator, n_players: int, n_days: int, rules: LeagueRules) -> Draws:
    T = rules.teams
    slots = tuple(int(x) for x in rng.permutation(T))
    labels = [int(x) for x in rng.permutation(T)]
    rounds = []
    ring = labels[1:]
    for _ in range(T - 1):   # circle method
        pairs = [(labels[0], ring[0])] + [(ring[k], ring[-k]) for k in range(1, T // 2)]
        rounds.append(tuple(pairs))
        ring = ring[1:] + ring[:1]
    schedule = tuple(rounds[w % len(rounds)] for w in range(rules.regular_weeks))
    return Draws(slots, rng.normal(0, MARKET_SIGMA_COMMON, n_players),
                 rng.normal(0, MARKET_SIGMA_MANAGER, (T, n_players)), schedule,
                 np.array([rng.permutation(T) for _ in range(n_days)]))


def draft_scores(strategy: str, team: int, pre: dict[int, Preseason], players: Sequence[int],
                 positions: dict[int, str], draws: Draws, realized: dict[int, float],
                 rules: LeagueRules) -> dict[int, float]:
    if strategy == 'best_ppg':
        return {p: pre[p].ppg for p in players}
    if strategy == 'best_total':
        return {p: pre[p].total for p in players}
    if strategy == 'vor':
        return _vor(pre, players, positions, rules)
    if strategy == 'stars_scrubs':   # convex in per-game value: one 50/g star over two 35/g
        return {p: pre[p].ppg ** 2 * pre[p].games for p in players}
    if strategy == 'balanced_floor':
        return {p: (pre[p].ppg - 0.5 * pre[p].sd) * pre[p].games for p in players}
    if strategy == 'young_upside':
        return {p: pre[p].total * (1 + YOUNG_BONUS * max(0.0, YOUNG_AGE - pre[p].age)) for p in players}
    if strategy == 'injury_discount':
        def score(x: Preseason) -> float:
            lost = not x.rookie and x.last_avail is not None and x.last_avail < LOST_SEASON
            return x.ppg * 82 * HEALTHY_AVAIL if lost else x.total
        return {p: score(pre[p]) for p in players}
    if strategy == 'market':
        return {p: pre[p].ppg * float(np.exp(draws.noise_common[k] + draws.noise_manager[team, k]))
                for k, p in enumerate(players)}
    if strategy == ORACLE:
        return {p: realized.get(p, 0.0) for p in players}
    raise ValueError(strategy)


def _group(position: str | None) -> str:
    return 'C' if position == 'C' else 'G' if position in ('PG', 'SG', 'G') else 'F'


def _vor(pre, players, positions, rules) -> dict[int, float]:
    """Total over replacement: replacement is the next player after 12 x (3 G or F, 1 C) plus
    one UTIL each, i.e. 48 guards, 48 forwards, 24 centers."""
    starters = {'G': 4, 'F': 4, 'C': 2}
    by_group: dict[str, list[float]] = {'G': [], 'F': [], 'C': []}
    for p in players:
        by_group[_group(positions.get(p))].append(pre[p].total)
    repl = {}
    for g, totals in by_group.items():
        totals.sort(reverse=True)
        k = rules.teams * starters[g]
        repl[g] = totals[k] if len(totals) > k else 0.0
    return {p: pre[p].total - repl[_group(positions.get(p))] for p in players}


def _feasible(roster: list[int], p: int, picks_after: int, positions, rules) -> bool:
    candidate = roster + [p]
    if sum(positions.get(x) == 'C' for x in candidate) > rules.max_centers:
        return False
    return len(POSITIONAL_SLOTS) - len(assign(candidate, POSITIONAL_SLOTS, positions)) <= picks_after


def snake_order(draws: Draws, rules: LeagueRules) -> list[int]:
    by_slot = sorted(range(rules.teams), key=lambda t: draws.slot_of_team[t])
    order = []
    for rnd in range(rules.roster):
        order.extend(by_slot if rnd % 2 == 0 else by_slot[::-1])
    return order


def draft(strategies: Sequence[str], pre, players, positions, draws, realized, rules) -> list[list[int]]:
    ranked = []
    for team, strategy in enumerate(strategies):
        scores = draft_scores(strategy, team, pre, players, positions, draws, realized, rules)
        ranked.append(sorted(players, key=lambda p: (-scores[p], p)))
    rosters: list[list[int]] = [[] for _ in strategies]
    taken: set[int] = set()
    for team in snake_order(draws, rules):
        picks_after = rules.roster - len(rosters[team]) - 1
        pick = next(p for p in ranked[team] if p not in taken
                    and _feasible(rosters[team], p, picks_after, positions, rules))
        rosters[team].append(pick)
        taken.add(pick)
    return rosters


@dataclass
class Team:
    draft: str
    policy: str
    roster: list[int]
    adds_left: int = 0
    adds: int = 0
    period_points: dict[int, float] = field(default_factory=dict)
    added: dict[int, int] = field(default_factory=dict)   # player -> day this team added him


@dataclass
class Result:
    regular_points: float
    weekly_wins: float
    weeks: int
    playoffs: bool
    title: bool
    adds: int
    log: list[tuple] = field(default_factory=list)
    late_behind: int = 0    # regular weeks the focal team trailed at LATE_DAY (behind rule)
    comebacks: int = 0      # ...and won anyway
    sniped: int = 0         # drop-scope-punish-v1: focal drops a rival took
    kept: int = 0           # autopilot-longterm-v1: in-season adds still rostered on the last day after KEPT_DAYS
    playoff_points: float = 0.0   # focal points over every playoff period, alive or not


class League:
    def __init__(self, tables: Tables, pre: dict[int, Preseason], positions: dict[int, str],
                 rules: LeagueRules, draws: Draws, pairing: tuple[str, str],
                 realized: dict[int, float] | None = None, record: bool = False, punish: list[dict] | None = None):
        self.t, self.pre, self.positions, self.rules, self.draws = tables, pre, positions, rules, draws
        # drop-scope-punish-v1: rival pickups of the focal team's drops, [{below, rate, lag_days}] by form tier.
        self.punish = punish
        self._snipes: dict[int, list[tuple[int, int]]] = {}
        self._crc = zlib.crc32(np.ascontiguousarray(draws.claim_order).tobytes())
        self.sniped = 0
        self.record = record
        self.log: list[tuple] = []
        strategies = [pairing[0]] + [OPPONENT[0]] * (rules.teams - 1)
        rosters = draft(strategies, pre, tables.players, positions, draws, realized or {}, rules)
        policies = [pairing[1]] + [OPPONENT[1]] * (rules.teams - 1)
        self.teams = [Team(s, pol, r) for s, pol, r in zip(strategies, policies, rosters)]
        self.rostered = {p for team in self.teams for p in team.roster}
        self.waiver_until: dict[int, int] = {}
        self.sd = np.array([pre[p].sd for p in tables.players], dtype=np.float64)
        self._zday: dict[tuple[int, int], float] = {}
        self._late: dict[int, bool] = {}
        self._focal_drops: dict[int, int] = {}
        self.recent_readds = 0
        if record:
            for k, team in enumerate(self.teams):
                self.log.append(('draft', k, tuple(team.roster)))

    # -- daily values, all known before the day's games --
    def _today(self, i: int, p: int) -> float:
        j = self.t.index[p]
        if not self.t.has_game[i, j]:
            return -1.0
        return float(self.t.ppg[i, j]) * (0.05 if self.t.out[i, j] else 1.0)

    def _week(self, i: int, p: int) -> float:
        j = self.t.index[p]
        return 0.0 if self.t.out[i, j] else float(self.t.ppg[i, j] * self.t.week_left[i, j])

    def _ros(self, i: int, p: int) -> float:
        j = self.t.index[p]
        return float(self.t.ppg[i, j] * self.t.season_left[i, j] * min(1.0, self.t.avail[i, j]))

    def _ceiling(self, i: int, p: int, z: float) -> float:
        """Per-game value at Z SDs of upside; Z = 0 is ppg exactly."""
        j = self.t.index[p]
        return float(self.t.ppg[i, j]) + z * float(self.sd[j]) if z else float(self.t.ppg[i, j])

    def _week_z(self, i: int, p: int, z: float) -> float:
        if not z:
            return self._week(i, p)
        j = self.t.index[p]
        return 0.0 if self.t.out[i, j] else self._ceiling(i, p, z) * float(self.t.week_left[i, j])

    def lineup(self, i: int, roster: Iterable[int], z: float = 0.0) -> dict[int, int]:
        def today(p: int) -> float:
            if not z:
                return self._today(i, p)
            j = self.t.index[p]
            return -1.0 if not self.t.has_game[i, j] else self._ceiling(i, p, z) * (0.05 if self.t.out[i, j] else 1.0)
        playing = sorted((p for p in roster if today(p) >= 0), key=lambda p: (-today(p), p))
        return assign(playing, STARTING_SLOTS, self.positions)

    # -- swing-policies-v1: who we face this period and whether we trail --
    def _seeds(self) -> list[int]:
        t, T = self.t, self.rules.teams
        wins, points = [0.0] * T, [0.0] * T
        regular = [k for k, p in enumerate(t.periods) if p.kind == 'regular']
        for w, k_period in enumerate(regular):
            for a, b in self.draws.schedule[w]:
                pa = self.teams[a].period_points.get(k_period, 0.0)
                pb = self.teams[b].period_points.get(k_period, 0.0)
                wins[a] += 1.0 if pa > pb else 0.5 if pa == pb else 0.0
                wins[b] += 1.0 if pb > pa else 0.5 if pa == pb else 0.0
            for k in range(T):
                points[k] += self.teams[k].period_points.get(k_period, 0.0)
        return sorted(range(T), key=lambda k: (-wins[k], -points[k], k))[:self.rules.playoff_teams]

    def _opponent(self, k_period: int, k: int) -> int | None:
        t = self.t
        regular = [x for x, p in enumerate(t.periods) if p.kind == 'regular']
        if t.periods[k_period].kind == 'regular':
            for a, b in self.draws.schedule[regular.index(k_period)]:
                if k in (a, b):
                    return b if a == k else a
            return None
        alive = self._seeds()   # read at a playoff period: every regular week is final
        for r in range(k_period - len(regular)):
            prior = len(regular) + r
            nxt = []
            for a, b in zip(alive[:len(alive) // 2], alive[::-1][:len(alive) // 2]):
                pa = self.teams[a].period_points.get(prior, 0.0)
                pb = self.teams[b].period_points.get(prior, 0.0)
                nxt.append(a if pa >= pb else b)
            alive = sorted(nxt, key=self._seeds().index)
        for a, b in zip(alive[:len(alive) // 2], alive[::-1][:len(alive) // 2]):
            if k in (a, b):
                return b if a == k else a
        return None

    def _behind(self, i: int, k: int) -> bool:
        """Points so far this period plus each roster's ppg x games left (out = 0), us minus them, below 0."""
        k_period = self.t.period_of[i]
        opp = self._opponent(k_period, k)
        if opp is None:
            return False
        us, them = self.teams[k], self.teams[opp]
        margin = us.period_points.get(k_period, 0.0) - them.period_points.get(k_period, 0.0)
        margin += sum(self._week(i, p) for p in us.roster) - sum(self._week(i, p) for p in them.roster)
        return margin < 0

    def _z(self, i: int, k: int) -> float:
        """Today's upside weight for team k, fixed at its first read of the day (before any move)."""
        key = (i, k)
        if key not in self._zday:
            policy = self.teams[k].policy
            start = self.t.periods[self.t.period_of[i]].start
            if policy == 'ceiling_stream':
                z = CEILING_Z
            elif policy == 'swing_when_behind':
                z = CEILING_Z if self._behind(i, k) else 0.0
            elif policy == 'swing_late_behind':
                z = CEILING_Z if i - start >= LATE_DAY and self._behind(i, k) else 0.0
            else:
                z = 0.0
            self._zday[key] = z
        return self._zday[key]

    def _available(self, i: int, p: int, team: Team, drop: int) -> bool:
        if p in self.rostered or self.waiver_until.get(p, -1) > i:
            return False
        if self.positions.get(p) == 'C':
            kept = [x for x in team.roster if x != drop]
            return sum(self.positions.get(x) == 'C' for x in kept) < self.rules.max_centers
        return True

    def _punish(self, i: int, drop: int) -> None:
        """Schedule a rival pickup of a focal drop. The draw depends only on (replication, player, day), so the
        same drop meets the same rival under every policy (common random numbers)."""
        j = self.t.index[drop]
        form = self.t.form[i, j]
        value = float(self.t.ppg[i, j] if np.isnan(form) else form)
        tier = next(x for x in self.punish if x['below'] is None or value < x['below'])
        rng = np.random.default_rng([self._crc, drop, i])
        if rng.random() < tier['rate']:
            rival = int(rng.integers(1, self.rules.teams))
            self._snipes.setdefault(i + int(tier['lag_days']), []).append((drop, rival))

    def _take(self, i: int) -> None:
        for p, rival in self._snipes.pop(i, []):
            if p in self.rostered:
                continue
            roster = self.teams[rival].roster
            out = min(roster, key=lambda x: (self._ros(i, x), x))
            roster[roster.index(out)] = p
            self.rostered.add(p)
            self.rostered.discard(out)
            self.waiver_until.pop(p, None)
            self.waiver_until[out] = i + 1 + self.rules.waiver_days
            self.sniped += 1
            if self.record:
                self.log.append(('snipe', i, rival, p, out))

    def _swap(self, i: int, k: int, add: int, drop: int) -> None:
        team = self.teams[k]
        if k == 0 and self.punish:
            self._punish(i, drop)
        if k == 0 and team.policy in HILL_CLIMB:
            previous = self._focal_drops.get(add)
            if previous is not None and (self.t.days[i] - self.t.days[previous]).days < 14:
                self.recent_readds += 1
            self._focal_drops[drop] = i
        assert team.adds_left > 0 and add not in self.rostered and drop in team.roster
        team.roster[team.roster.index(drop)] = add
        self.rostered.discard(drop)
        self.rostered.add(add)
        self.waiver_until[drop] = i + 1 + self.rules.waiver_days
        team.adds_left -= 1
        team.adds += 1
        team.added[add] = i
        if self.record:
            self.log.append(('swap', i, k, add, drop))

    # -- in-season policies --
    def _held(self, i: int, team: Team, p: int) -> bool:
        """Our own add inside his HOLD_DAYS (stream_hold and riser policies only)."""
        return team.policy in ('stream_hold', 'riser', 'riser_stream', 'riser_stream_hold') \
            and i - team.added.get(p, -HOLD_DAYS) < HOLD_DAYS

    def _bar(self, i: int) -> float:
        """drop-scope below_bar: (1 + BAR_MARGIN) x the mean rest-of-season value of the best free agents today."""
        free = sorted((self._ros(i, p) for p in self.t.players
                       if p not in self.rostered and self.waiver_until.get(p, -1) <= i), reverse=True)
        top = free[:BAR_FREE_AGENTS]
        return (1 + BAR_MARGIN) * sum(top) / len(top) if top else 0.0

    def _stream(self, i: int, k: int, fa_order: list[int], margin: float = STREAM_MARGIN,
                hold: bool = False, z: float = 0.0, scope: int | str = STREAM_SPOTS,
                per_day: int = STREAM_PER_DAY, pool_check: bool = False, ros_w: float = 0.0,
                accept: Callable[[int], bool] | None = None,
                week_value: Callable[[int], float] | None = None,
                drop_rank: Callable[[int], float] | None = None,
                drop_ok: Callable[[int], bool] | None = None,
                final_check: Callable[[int], bool] | None = None,
                alternative_rank: bool = False) -> None:
        team = self.teams[k]
        # autopilot-longterm-v1: with ros_w > 0 every comparison uses week + ros_w x rest-of-season value.
        value = week_value or ((lambda p: self._week(i, p) + ros_w * self._ros(i, p)) if ros_w
                               else (lambda p: self._week_z(i, p, z)))
        pool_value = value if ros_w or week_value else lambda p: self._week(i, p)
        if ros_w:
            fa_order = sorted(fa_order, key=lambda p: (-value(p), p))
        for _ in range(per_day):
            if team.adds_left <= 0:
                return
            owner = self.lineup(i, team.roster, z)
            open_slots = {STARTING_SLOTS[s] for s in range(len(STARTING_SLOTS)) if s not in owner}
            if not open_slots:
                return
            starters = set(owner.values())
            if scope == 'bar':
                bar = self._bar(i)
                spots = [p for p in team.roster if self._ros(i, p) < bar]
            else:
                spots = sorted(team.roster, key=lambda p: (drop_rank(p) if drop_rank else self._ros(i, p), p))[:scope]
            drops = [p for p in spots if p not in starters and not (hold and self._held(i, team, p))
                     and (drop_ok is None or drop_ok(p))]
            if not drops:
                return
            drop = min(drops, key=lambda p: (value(p), p))

            def clears_gain(p: int) -> bool:
                return value(p) >= value(drop) + margin and (
                    not pool_check or AUTOPILOT_POOL * pool_value(p) > pool_value(drop))

            add = next((p for p in fa_order if self._available(i, p, team, drop)
                        and eligible(self.positions.get(p)) & open_slots and (accept is None or accept(p))
                        and (not alternative_rank or clears_gain(p))), None)
            if add is None or not clears_gain(add):
                return
            if final_check is not None and not final_check(add):
                return
            self._swap(i, k, add, drop)

    def _hill_climb(self, i: int, k: int, recent_days: int, observed: bool | str) -> None:
        """Price focal add/drop decisions. Rivals and lineup forecasts keep the regular sim basis."""
        t, team = self.t, self.teams[k]
        if team.adds_left <= 0:
            return
        prices = np.maximum(0.0, t.ppg[i])
        if observed:
            table = t.observed_ppg if observed is True else (t.extra_ppg or {}).get(observed)
            assert table is not None
            prices = np.where(np.isnan(table[i]), prices, table[i])
        week = np.where(t.out[i], 0.0, prices * t.week_left[i])

        def ppg(p: int) -> float:
            return float(prices[t.index[p]])

        def week_value(p: int) -> float:
            return float(week[t.index[p]])

        # Active play is a common factor in the live bar and the candidate value. Compare
        # both on the same scale and preserve live's rounding at each step.
        def ros_value(p: int) -> float:
            return round(max(0.0, ppg(p)) * CLIMB_ACTIVE_PLAY, 2)

        bar_at_adds, bar = -1, None

        def allowed(p: int) -> bool:
            nonlocal bar_at_adds, bar
            dropped = self._focal_drops.get(p)
            if dropped is None:
                return True
            if t.period_of[i] == t.period_of[dropped]:
                return False
            if (t.days[i] - t.days[dropped]).days >= recent_days:
                return True
            if team.adds != bar_at_adds:
                top = sorted((ros_value(q) for q in t.players
                              if q not in self.rostered and self.waiver_until.get(q, -1) <= i
                              and not t.out[i, t.index[q]]), reverse=True)[:BAR_FREE_AGENTS]
                if len(top) == BAR_FREE_AGENTS:
                    replacement = round(sum(top) / BAR_FREE_AGENTS, 2)
                    bar = round(replacement * (1 + BAR_MARGIN), 2)
                else:
                    bar = None
                bar_at_adds = team.adds
            return bar is not None and ros_value(p) >= bar

        live = (p for p in t.players if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]])
        fa_order = sorted(live, key=lambda p: (-week_value(p), p))
        self._stream(i, k, fa_order, 5.0, scope=3, per_day=2, pool_check=True, accept=allowed,
                     week_value=week_value, drop_rank=ros_value, drop_ok=lambda p: team.added.get(p) != i,
                     final_check=self._worth(i, True, False))

    def _worth(self, i: int, healthy: bool, two_games: bool) -> Callable[[int], bool]:
        """stream-worth-v1's guards as a free-agent filter (protocol-stream-worth.json 'model')."""
        t = self.t
        cutoff = t.days[i] - timedelta(days=WORTH_DAYS)
        lo = next(x for x in range(i + 1) if x == i or t.days[x] >= cutoff)

        def ok(p: int) -> bool:
            j = t.index[p]
            if two_games and t.week_left[i, j] < WORTH_GAMES:
                return False
            if healthy:
                team = np.flatnonzero(t.has_game[lo:i, j])
                if not len(team) or not t.played[lo + team[-1], j]:
                    return False
                if t.played[lo:i, j][team].sum() < WORTH_SHARE * len(team):
                    return False
            return True
        return ok

    def _since(self, i: int, k: int, pool: Iterable[int]) -> None:
        """stream-since-v1's candidate in autopilot's live shape (protocol-stream-since.json 'model')."""
        t = self.t
        assert t.joined is not None and t.report_out is not None, 'stream-since-v1 needs since.joined/report_out'
        join, injury, listed = STREAM_SINCE[self.teams[k].policy]
        cutoff = t.days[i] - timedelta(days=WORTH_DAYS)
        lo = next(x for x in range(i + 1) if x == i or t.days[x] >= cutoff)

        def counted(j: int) -> tuple[np.ndarray, np.ndarray]:
            """Window team games (absolute day indexes) and the ones the rule counts."""
            team = lo + np.flatnonzero(t.has_game[lo:i, j])
            keep = np.ones(len(team), dtype=bool)
            if join:
                keep = team >= t.joined[i, j] if t.joined[i, j] < i else np.zeros(len(team), dtype=bool)
            if injury and not t.report_out[i, j]:
                keep &= ~t.report_out[team, j]
            return team, team[keep]

        def ok(p: int) -> bool:
            j = t.index[p]
            _, games = counted(j)
            if not len(games):
                return True
            return bool(t.played[games[-1], j]) and t.played[games, j].sum() >= WORTH_SHARE * len(games)

        def returner(p: int) -> bool:
            j = t.index[p]
            if not (t.has_game[i, j] and t.out[i, j]) or t.report_out[i, j] or (listed and t.joined[i, j] >= i):
                return False
            team, games = counted(j)
            missed = set(team[~t.played[team, j]].tolist())
            return not missed & set(games.tolist())

        back = {p for p in pool if returner(p)} if injury else set()
        live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]] + sorted(back)

        def week(p: int) -> float:
            j = t.index[p]
            return float(t.ppg[i, j] * t.week_left[i, j]) if p in back else self._week(i, p)

        spots, gain, per_day = AUTOPILOT_SHAPES[self.teams[k].policy]
        self._stream(i, k, sorted(live, key=lambda p: (-week(p), p)), gain, scope=spots, per_day=per_day,
                     pool_check=True, week_value=week, accept=ok)

    def _planner(self, i: int, k: int, fa_order: list[int], two_starts: bool, one_value: bool) -> None:
        """planner-rules-v1: keep-cost's soft holds, greedy by day (protocol 'model')."""
        t, team = self.t, self.teams[k]
        period = t.periods[t.period_of[i]]
        horizon = slice(period.end + 1, period.end + 1 + KEEP_HORIZON_DAYS)
        free = sorted((float(t.ppg[i, t.index[p]]) for p in t.players
                       if p not in self.rostered and self.waiver_until.get(p, -1) <= i), reverse=True)[:BAR_FREE_AGENTS]
        replacement = sum(free) / len(free) if free else 0.0
        bar = (1 + BAR_MARGIN) * replacement

        def ppg(p: int) -> float:
            return float(t.ppg[i, t.index[p]])

        def keep(p: int) -> float:
            j = t.index[p]
            v = ppg(p) if one_value and ppg(p) >= bar else ppg(p) * float(t.avail[i, j]) / LONG_PLAY
            return max(0.0, v - replacement) * float(t.has_game[horizon, j].sum())

        def games(p: int) -> int:
            return int(t.week_left[i, t.index[p]])

        for _ in range(PLANNER_PER_DAY):
            if team.adds_left <= 0:
                return
            owner = self.lineup(i, team.roster)
            open_slots = {STARTING_SLOTS[s] for s in range(len(STARTING_SLOTS)) if s not in owner}
            if not open_slots:
                return
            starters = set(owner.values())
            best = None
            for drop in sorted(p for p in team.roster if p not in starters):
                held = ppg(drop) >= bar
                add = next((p for p in fa_order if self._available(i, p, team, drop)
                            and eligible(self.positions.get(p)) & open_slots
                            and not (two_starts and games(p) < PLANNER_MIN_GAMES and (held or ppg(p) < bar))), None)
                if add is None:
                    continue
                score = self._week(i, add) - self._week(i, drop) - keep(drop) + keep(add)
                low = AUTOPILOT_POOL * (self._week(i, add) + keep(add)) - self._week(i, drop) - keep(drop)
                if score >= PLANNER_GAIN and low > 0 and (best is None or score > best[0]):
                    best = (score, add, drop)
            if best is None:
                return
            self._swap(i, k, best[1], best[2])

    def _role_value(self, i: int, p: int) -> float | None:
        """A minutes riser's per-game value, or None: ppg scaled to his new minutes."""
        t, j = self.t, self.t.index[p]
        recent, prior, season = t.min_recent[i, j], t.min_prior[i, j], t.min_season[i, j]
        if t.out[i, j] or np.isnan(recent) or np.isnan(prior) or np.isnan(season) or season <= 0:
            return None
        if recent < RISER_MIN_RECENT or recent - prior < RISER_JUMP:
            return None
        lo, hi = RISER_SCALE_CLIP
        return float(t.ppg[i, j]) * min(hi, max(lo, float(recent / season)))

    def _riser(self, i: int, k: int, risers: list[tuple[float, int]]) -> None:
        team = self.teams[k]
        for _ in range(RISER_PER_DAY):
            if team.adds_left <= 0:
                return
            starters = set(self.lineup(i, team.roster).values())
            spots = sorted(team.roster, key=lambda p: (self._ros(i, p), p))[:RISER_SPOTS]
            drops = [p for p in spots if p not in starters and not self._held(i, team, p)]
            if not drops:
                return
            drop = min(drops, key=lambda p: (self._ros(i, p), p))
            pick = next(((v, p) for v, p in risers if self._available(i, p, team, drop)), None)
            if pick is None or pick[0] < float(self.t.ppg[i, self.t.index[drop]]) + RISER_MARGIN:
                return
            self._swap(i, k, pick[1], drop)

    def _weekly(self, i: int, k: int, value: Callable[[int], float], margin: float,
                candidates: list[int]) -> None:
        team = self.teams[k]
        for _ in range(WEEKLY_SWAPS):
            if team.adds_left <= 0:
                return
            drop = min(team.roster, key=lambda p: (value(p), p))
            add = next((p for p in candidates if self._available(i, p, team, drop)), None)
            if add is None or value(add) < value(drop) + margin:
                return
            self._swap(i, k, add, drop)

    def run(self, observer: Callable[['League', int, list[dict[int, int]]], None] | None = None) -> Result:
        """`observer(league, i, lineups)` runs after day i's lineups lock and before its points
        are read (research/matchup_moments forecasts there); it must not read outcomes >= i."""
        t, rules = self.t, self.rules
        pool = t.players
        for i in range(len(t.days)):
            k_period = t.period_of[i]
            if k_period < 0:
                break
            period = t.periods[k_period]
            if i == period.start:
                budget = rules.adds_per_game_day * (period.end - period.start + 1)
                for team in self.teams:
                    team.adds_left = budget
            if self.punish:
                self._take(i)   # rivals act on drops from earlier days before anyone moves today
            fa_order = None
            risers = None
            for k in (int(x) for x in self.draws.claim_order[i]):
                team = self.teams[k]
                if team.policy.startswith('riser'):
                    if risers is None:
                        risers = sorted(((v, p) for p in pool if (v := self._role_value(i, p)) is not None),
                                        key=lambda x: (-x[0], x[1]))
                    self._riser(i, k, risers)
                if team.policy in SWING_POLICIES[1:]:
                    z = self._z(i, k)
                    if not z:
                        if fa_order is None:
                            live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]]
                            fa_order = sorted(live, key=lambda p: (-self._week(i, p), p))
                        self._stream(i, k, fa_order)
                    else:
                        live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]]
                        self._stream(i, k, sorted(live, key=lambda p: (-self._week_z(i, p, z), p)), z=z)
                if team.policy in STREAM_SINCE:
                    self._since(i, k, pool)
                elif team.policy in AUTOPILOT_SHAPES:
                    if fa_order is None:
                        live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]]
                        fa_order = sorted(live, key=lambda p: (-self._week(i, p), p))
                    spots, gain, per_day = AUTOPILOT_SHAPES[team.policy]
                    worth = STREAM_WORTH.get(team.policy)
                    self._stream(i, k, fa_order, gain, scope=spots, per_day=per_day, pool_check=True,
                                 ros_w=LONGTERM_WEIGHTS.get(team.policy, 0.0),
                                 accept=self._worth(i, *worth) if worth else None)
                if team.policy in HILL_CLIMB:
                    self._hill_climb(i, k, *HILL_CLIMB[team.policy])
                if team.policy in PLANNER_RULES:
                    if fa_order is None:
                        live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]]
                        fa_order = sorted(live, key=lambda p: (-self._week(i, p), p))
                    self._planner(i, k, fa_order, *PLANNER_RULES[team.policy])
                if team.policy in DROP_SCOPE:
                    if fa_order is None:
                        live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]]
                        fa_order = sorted(live, key=lambda p: (-self._week(i, p), p))
                    self._stream(i, k, fa_order, scope=DROP_SCOPE[team.policy])
                if team.policy in ('stream', 'stream_hold', 'riser_stream', 'riser_stream_hold'):
                    if fa_order is None:
                        live = [p for p in pool if t.has_game[i, t.index[p]] and not t.out[i, t.index[p]]]
                        fa_order = sorted(live, key=lambda p: (-self._week(i, p), p))
                    if team.policy in ('stream_hold', 'riser_stream_hold'):
                        self._stream(i, k, fa_order, HOLD_STREAM_MARGIN, hold=True)
                    else:   # subclasses (playoff-path) override the plain three-argument call
                        self._stream(i, k, fa_order)
                elif i == period.start and team.policy == 'form_chaser':
                    def form(p: int) -> float:
                        x = t.form[i, t.index[p]]
                        return 0.0 if np.isnan(x) else float(x)
                    cands = sorted((p for p in pool if not np.isnan(t.form[i, t.index[p]])),
                                   key=lambda p: (-form(p), p))
                    self._weekly(i, k, form, FORM_MARGIN, cands)
                elif i == period.start and team.policy == 'shrunk_picker':
                    cands = sorted(pool, key=lambda p: (-self._ros(i, p), p))
                    self._weekly(i, k, lambda p: self._ros(i, p), SHRUNK_MARGIN, cands)
            # Lineups lock before outcomes are read.
            if period.kind == 'regular' and i == period.start + LATE_DAY:
                self._late[k_period] = self._behind(i, 0)   # descriptive comebacks, every focal policy
            lineups = [self.lineup(i, team.roster, self._z(i, k)) if team.policy in SWING_POLICIES[1:]
                       else self.lineup(i, team.roster) for k, team in enumerate(self.teams)]
            if observer is not None:
                observer(self, i, lineups)
            for k, owner in enumerate(lineups):
                team = self.teams[k]
                if self.record:
                    self.log.append(('lineup', i, k, tuple(sorted(owner.items()))))
                pts = sum(float(t.fpts[i, t.index[p]]) for p in owner.values())
                team.period_points[k_period] = team.period_points.get(k_period, 0.0) + pts
        return self._standings()

    def _standings(self) -> Result:
        t, rules = self.t, self.rules
        T = rules.teams
        wins = [0.0] * T
        points = [0.0] * T
        regular = [k for k, p in enumerate(t.periods) if p.kind == 'regular']
        for w, k_period in enumerate(regular):
            for a, b in self.draws.schedule[w]:
                pa = self.teams[a].period_points.get(k_period, 0.0)
                pb = self.teams[b].period_points.get(k_period, 0.0)
                wins[a] += 1.0 if pa > pb else 0.5 if pa == pb else 0.0
                wins[b] += 1.0 if pb > pa else 0.5 if pa == pb else 0.0
            for k in range(T):
                points[k] += self.teams[k].period_points.get(k_period, 0.0)
        seeds = sorted(range(T), key=lambda k: (-wins[k], -points[k], k))[:rules.playoff_teams]
        playoff = [k for k, p in enumerate(t.periods) if p.kind == 'playoff']
        alive = seeds
        for k_period in playoff:   # 1 v 4, 2 v 3, then the final; the higher seed wins a tie
            nxt = []
            for a, b in zip(alive[:len(alive) // 2], alive[::-1][:len(alive) // 2]):
                pa = self.teams[a].period_points.get(k_period, 0.0)
                pb = self.teams[b].period_points.get(k_period, 0.0)
                nxt.append(a if pa >= pb else b)
            alive = sorted(nxt, key=seeds.index)
        late = [k for k in regular if self._late.get(k)]
        comebacks = 0
        for w, k_period in enumerate(regular):
            if k_period in late:
                opp = next((b if a == 0 else a for a, b in self.draws.schedule[w] if 0 in (a, b)), None)
                comebacks += opp is not None and self.teams[0].period_points.get(k_period, 0.0) > self.teams[opp].period_points.get(k_period, 0.0)
        last = len(t.days) - 1
        focal = self.teams[0]
        kept = sum(1 for p in focal.roster if p in focal.added and last - focal.added[p] >= KEPT_DAYS)
        return Result(points[0], wins[0], len(regular), 0 in seeds, alive == [0], focal.adds, self.log,
                      len(late), comebacks, self.sniped, kept, sum(focal.period_points.get(k, 0.0) for k in playoff))
