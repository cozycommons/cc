"""vacated-v1: whose absence can explain a minutes gain. Unproven, display only."""
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import date, datetime, timedelta, timezone
from statistics import mean
import json
import re

VERSION = 'vacated-v1'
RECENT, PRIOR = 5, 10
GAIN, REGULAR = 4.0, 15.0
FRESH = timedelta(hours=36)
GROUP = {'PG': 0, 'SG': 0, 'G': 0, 'SF': 1, 'PF': 1, 'F': 1, 'C': 2}
OVERLAP = (1.0, .5, .15)


@dataclass(frozen=True)
class Box:
    name: str
    minutes: float


@dataclass(frozen=True)
class Game:
    day: date
    players: Mapping[int, Box]


@dataclass(frozen=True)
class Absence:
    name: str
    out: bool
    return_date: date | None = None
    basis: str = 'ESPN'


@dataclass(frozen=True)
class Source:
    id: int
    name: str
    share: float
    overlap: float
    kind: str
    return_date: date | None
    games: int
    basis: str


@dataclass(frozen=True)
class End:
    date: date | None
    basis: str


@dataclass(frozen=True)
class Attribution:
    gain: float | None
    sources: tuple[Source, ...] = ()
    rotation_share: float = 0.0
    ends: End = End(None, 'unknown')
    state: str = 'unknown'
    confidence: float = 0.0
    standing: tuple[Source, ...] = ()
    baseline: float | None = None
    recent_minutes: float | None = None


def groups(position: str) -> frozenset[int]:
    return frozenset(GROUP[p] for p in re.split(r'[^A-Z]+', position.upper()) if p in GROUP)


def overlap(first: frozenset[int], second: frozenset[int]) -> float:
    return max((OVERLAP[abs(a - b)] for a in first for b in second), default=0.0)


def majority_end(sources: Sequence[Source], dates: Mapping[int, End]) -> End:
    """Use the date that restores strictly more than half of the original borrowed share."""
    half = sum(s.share for s in sources) / 2
    ends = [(dates[s.id], s.share) for s in sources if s.id in dates and dates[s.id].date]
    restored = 0.0
    for end, share in sorted(ends, key=lambda item: (item[0].date, item[0].basis != 'played')):
        restored += share
        if restored > half + 1e-9:
            return end
    return End(None, 'next game' if sources and all(s.kind == 'spot' for s in sources) else 'unknown')


def _return(games: Sequence[Game], mate: int, since: date) -> date | None:
    return next((g.day for g in games if g.day > since and mate in g.players), None)


def attribute(pid: int, lines: Sequence[tuple[date, float]], team_games: Sequence[Game],
              positions: Mapping[int, frozenset[int]], feed: Mapping[int, Absence],
              priors: Mapping[int, float], as_of: date) -> Attribution:
    """Chronological played lines and complete final team boxes. Includes games on as_of."""
    recent = [(d, m) for d, m in lines if d <= as_of][-RECENT-PRIOR:]
    if not recent or (as_of - recent[-1][0]).days > 15:
        return Attribution(None)
    # Leave a measured comparison for thin rows without a last-season prior.
    high_size = RECENT if len(recent) > RECENT or pid in priors else max(1, len(recent) - 2)
    high, base = recent[-high_size:], recent[:-high_size]
    baseline = mean(m for _, m in base) if base else priors.get(pid)
    if baseline is None:
        return Attribution(None)
    current = mean(m for _, m in high)
    gain = current - baseline
    measures = {'baseline': round(baseline, 2), 'recent_minutes': round(current, 2)}
    games = [g for g in team_games if g.day <= as_of]
    boxes = {g.day: g.players for g in games}
    if any(pid not in boxes.get(d, {}) for d, _ in recent):
        return Attribution(round(gain, 1), **measures)
    own = positions.get(pid, frozenset())
    if not own:
        return Attribution(round(gain, 1), **measures)

    high_days = [d for d, _ in high]
    base_days = [d for d, _ in base]
    played = defaultdict(list)
    for g in games:
        for mate, row in g.players.items():
            played[mate].append((g.day, row))
    standing, regulars = [], {}
    for mate in sorted((played.keys() | feed.keys()) - {pid}):
        before = [row for d, row in played[mate] if d <= high_days[0]][-5:]
        report = feed.get(mate)
        match = overlap(own, positions.get(mate, frozenset()))
        if not played[mate] and report and report.out and match == 1 and priors.get(mate, 0) >= REGULAR:
            standing.append(Source(mate, report.name, 0, match, 'standing', report.return_date, 0, report.basis))
        if before and mean(row.minutes for row in before) >= REGULAR:
            regulars[mate] = (mean(row.minutes for row in before), match)

    # A single high-minute game with widespread new absences is a temporary spot.
    # Count players who actually played one of the team's prior two games.
    excess = {d: max(0.0, m - baseline) for d, m in high}
    peak = max(excess, key=excess.get)
    prior_games = [g for g in games if g.day < peak][-2:]
    sat = [mate for mate in regulars if mate not in boxes[peak] and any(mate in g.players for g in prior_games)]
    if excess[peak] >= 2 * GAIN and excess[peak] > sum(excess.values()) / 2 and len(sat) >= 3:
        weights = {m: regulars[m][0] * regulars[m][1] for m in sat if regulars[m][1]}
        total = sum(weights.values())
        sources = tuple(Source(m, played[m][-1][1].name, w / total, regulars[m][1], 'spot',
                               _return(games, m, peak), 1, 'next game')
                        for m, w in sorted(weights.items(), key=lambda pair: (-pair[1], pair[0])))
        return Attribution(round(gain, 1), sources, 0, End(None, 'next game'), 'spot', .5,
                           tuple(standing), **measures)

    if gain < GAIN:
        return Attribution(round(gain, 1), standing=tuple(standing), **measures)

    evidence = []
    amount = {}
    dates = {}
    for mate, (minutes, match) in regulars.items():
        missed = [d for d in high_days if mate not in boxes[d]]
        if not missed or minutes * match < GAIN:
            continue
        # A miss can explain a change only relative to games with a known teammate.
        # A spell already spanning three baseline games is part of the established role.
        first_play = played[mate][0][0]
        comparable = [d for d in base_days if d >= first_play]
        if not comparable or (len(comparable) >= 3 and
                              all(mate not in boxes[d] for d in comparable[-3:]) and missed[0] == high_days[0]):
            continue
        base_missed = sum(mate not in boxes[d] for d in comparable) / len(comparable)
        lift = len(missed) / len(high_days) - base_missed
        with_mate = [m for d, m in high if mate in boxes[d]]
        if lift <= 0 or (with_mate and mean(with_mate) >= mean(m for d, m in high if d in missed)):
            continue
        capacity = min(minutes * match, mean(excess[d] for d in missed)) * lift
        if capacity <= 0:
            continue
        back = _return(games, mate, missed[-1])
        report = feed.get(mate)
        if back:
            dates[mate] = End(back, 'played')
        # Count the complete current spell, which can extend beyond the subject's games.
        last_play = max(d for d, _ in played[mate] if d < missed[-1])
        spell = sum(last_play < g.day and (not back or g.day < back) for g in games)
        kind = 'spot' if spell <= 2 and (back or not report or not report.out) else 'undated'
        if not back and report and report.out and report.return_date and report.return_date >= as_of:
            dates[mate] = End(report.return_date, report.basis)
            kind = 'injury'
        evidence.append(Source(mate, played[mate][-1][1].name, 0, match, kind,
                               dates.get(mate, End(None, '')).date, len(missed),
                               dates[mate].basis if mate in dates else 'next game' if kind == 'spot' else 'unknown'))
        amount[mate] = capacity

    # Cap the total explained minutes. A game at the new level with all sources playing
    # supplies direct evidence of a lasting change, even if there were also some borrowed minutes.
    clean = [m for d, m in high if all(s.id in boxes[d] for s in evidence)]
    retained = max(0.0, min(gain, mean(clean) - baseline)) if clean else 0.0
    total = sum(amount.values())
    explained = min(total, gain - retained)
    sources = tuple(Source(s.id, s.name, amount[s.id] / total * explained / gain,
                           s.overlap, s.kind, s.return_date, s.games, s.basis)
                    for s in sorted(evidence, key=lambda s: (-amount[s.id], s.id)) if explained > 0)
    end = majority_end(sources, dates)
    if not sources:
        state, end = 'rotation', End(None, 'rotation')
    elif retained >= .75 * gain:
        state, end = 'rotation', End(None, 'rotation')
    elif end.basis == 'played':
        state = 'ended'
    elif all(s.kind == 'spot' for s in sources):
        state = 'spot'
    else:
        state = 'borrowed'
    confidence = min(1.0, (len(base) + len(high)) / (PRIOR + RECENT))
    if sources:
        confidence *= max(s.share for s in sources) / sum(s.share for s in sources)
    return Attribution(round(gain, 1), sources, round(1 - explained / gain, 3), end, state,
                       round(confidence, 3), tuple(standing), **measures)


def line(row: Attribution) -> str | None:
    body = None
    if row.state != 'unknown':
        parts = []
        for s in row.sources[:2]:
            back = f' · back {s.return_date:%m-%d}' if s.return_date and (s.basis == 'played' or s.kind == 'spot') else ''
            parts.append(f'{s.name} ({s.games} game{"s" if s.games != 1 else ""}{back})')
        detail = ', '.join(parts)
        outcome = {'rotation': 'rotation change', 'spot': 'spot minutes',
                   'ended': 'role ended', 'borrowed': 'return unknown'}[row.state]
        if row.state == 'borrowed' and row.ends.date:
            outcome = f'role may end {row.ends.date:%m-%d} ({row.ends.basis})'
        body = f'{row.gain:+.1f} min · ' + (f'{detail} · ' if detail else '') + outcome
    standing = ', '.join(f'{s.name} back {s.return_date:%m-%d}' if s.return_date else f'{s.name} out'
                         for s in row.standing)
    return ' · '.join(p for p in (body, f'standing opening: {standing}' if standing else None) if p) or None


class Live:
    """Team boxes and dated reports already saved by the collector."""
    def __init__(self, db, season: int, now: datetime, *, stats_file=None):
        from nbastats import garbage
        from . import fraud_watch, minutes_trend, news_signals, role
        from .position_absences import POSITIONS, depth_rows

        self.day = date.fromisoformat(minutes_trend.et_day(now))
        self.teams = {}
        self.games = defaultdict(list)
        self.positions = {}
        self.lines = defaultdict(lambda: defaultdict(list))
        self.priors = {pid: r['minutes'] for pid, r in role.prior_minutes().items()}
        schedule = garbage.schedule(stats_file)
        # Include earlier teams to price standing openings after a trade.
        start = date(season - 1, 10, 1).isoformat()
        events = {e: g for e, g in schedule.items() if g.get('start') and g['start'][:10] >= start
                  and fraud_watch.utc(g['start']) < now}
        boxes = garbage.games(events, stats_file, known_by=now.isoformat())
        self.missing = defaultdict(set)
        for event, g in sorted(events.items(), key=lambda item: item[1]['start']):
            day = date.fromisoformat(minutes_trend.et_day(fraud_watch.utc(g['start'])))
            for team in {str(g['home_id']), str(g['away_id'])}:
                players = {}
                for pid, r in boxes.get(event, {}).items():
                    if str(r['team_id']) != team:
                        continue
                    if pos := groups(r.get('position') or ''):
                        self.positions[pid] = pos
                    if r['box_minutes']:
                        players[pid] = Box(r['name'] or str(pid), r['box_minutes'])
                        self.teams[pid] = team
                        self.lines[team][pid].append((day, r['box_minutes']))
                if players:
                    self.games[team].append(Game(day, players))
                elif day < self.day:
                    self.missing[team].add(day)

        # Depth chart fills positions only when the box has never supplied one.
        depth = defaultdict(set)
        for _, raw in depth_rows(db, season, now):
            chart = json.loads(raw)
            for pos in POSITIONS:
                for r in chart.get(pos, ()):
                    depth[r['id']].add(GROUP[pos])
        for pid, pos in depth.items():
            self.positions.setdefault(pid, frozenset(pos))

        self.feed = defaultdict(dict)
        news = news_signals.returns(db, now)
        for pid, r in fraud_watch.latest_feed(db, now).items():
            team = str(r.get('team'))
            back = news.get(pid) or r.get('return_date')
            returned = date.fromisoformat(back) if back else None
            if returned and returned < self.day:
                returned = None
            self.feed[team][pid] = Absence(r.get('name') or str(pid), r.get('status') == 'Out',
                                           returned, 'news' if pid in news else 'ESPN')
            # Keep a moved player off his old team's candidate list.
            if pid in self.teams and not self.lines.get(team, {}).get(pid):
                other = self.lines[self.teams[pid]][pid][-5:]
                self.priors[pid] = mean(m for _, m in other)

    def evaluate(self, pid: int) -> Attribution:
        team = self.teams.get(pid)
        if team is None:
            return Attribution(None)
        lines = self.lines[team][pid]
        window_start = lines[-RECENT-PRIOR:][0][0]
        if any(d >= window_start for d in self.missing[team]):
            return Attribution(None)
        # A played line since the report can end an attribution. Players who
        # subsequently logged on another club were absent here due to a move.
        games = [Game(g.day, {p: r for p, r in g.players.items() if self.teams[p] == team})
                 for g in self.games[team]]
        return attribute(pid, lines, games, self.positions, self.feed[team], self.priors, self.day)


def freeze(store, now=None, *, stats_file=None):
    """Save the first evaluation of each ET day, before fraud watch's run."""
    from .role import _account

    now = now or datetime.now(timezone.utc)
    db = store.db
    account = _account(db)
    if not account:
        return {'status': 'unavailable'}
    from .minutes_trend import et_day

    day = et_day(now)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS vacated_runs (
            day TEXT PRIMARY KEY, captured_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS vacated_runs_no_update BEFORE UPDATE ON vacated_runs
            BEGIN SELECT RAISE(ABORT, 'append only'); END;
        CREATE TRIGGER IF NOT EXISTS vacated_runs_no_delete BEFORE DELETE ON vacated_runs
            BEGIN SELECT RAISE(ABORT, 'append only'); END;
    """)
    if db.execute('SELECT 1 FROM vacated_runs WHERE day=?', (day,)).fetchone():
        return {'status': 'already frozen'}
    live = Live(db, account[1], now, stats_file=stats_file)
    players = {pid: row for pid in live.teams if (row := live.evaluate(pid)).gain is not None}
    if not players:
        return {'status': 'unavailable'}
    payload = json.dumps({'version': VERSION, 'players': {pid: {**asdict(row), 'line': line(row)}
                                                          for pid, row in players.items()}},
                         default=date.isoformat)
    with db:
        saved = db.execute('INSERT OR IGNORE INTO vacated_runs VALUES (?, ?, ?)',
                           (day, now.isoformat(), payload)).rowcount
    return {'status': 'frozen' if saved else 'already frozen', 'players': len(players)}


def display(db, now: datetime) -> dict[int, str]:
    """Player-sheet text from the latest daily capture."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='vacated_runs'").fetchone():
        return {}
    row = db.execute('SELECT payload FROM vacated_runs WHERE captured_at BETWEEN ? AND ? ORDER BY day DESC LIMIT 1',
                     ((now - FRESH).isoformat(), now.isoformat())).fetchone()
    return {int(pid): r['line'] for pid, r in json.loads(row[0])['players'].items() if r['line']} if row else {}
