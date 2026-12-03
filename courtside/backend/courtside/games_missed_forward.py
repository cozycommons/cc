"""Forward test of games-missed-v2.1 against horizon-v1 (experiments ledger row (g)).

Evidence for the owner's promotion decision (row (h)); it promotes nothing and no
decision path reads it. Pre-registered 2026-11-12, before any window was gradable:

- Population: every games-missed-v2.1 daily freeze row (out-starter job), all
  frozen players, status-blind. Each prediction is graded per team game on the
  completed team opportunities `games_missed.current_outcomes` verifies with a tip
  strictly after the freeze's as-of time: played = 1, verified absence = 0,
  unknown spans excluded.
- Windows: 2w and 4w are tips in (as_of, as_of + 14/28 days]; ROS runs to the
  last date of the saved season schedule. A window is graded only once it has
  fully elapsed plus one settle day, so no window is scored on its early games.
- Baseline: horizon-v1 is not frozen beside the freezes. It is reconstructed from
  the same as-of inputs (freeze Pacific date, game ET date) with forecast_model's
  fixed constants: P = long + (next - long) * exp(-max(0, d-1)/14). It is the
  ACTIVE league curve applied to every frozen player, status-blind like v2.1.
- Model: per-player durability layered on that curve, the convention of
  `games_missed.relative_factor`: min(.99, horizon-v1 * share / long-run rate).
  The raw frozen share (a long-run rate, no horizon shape) is reported as a
  descriptive line only.
- Score: Brier per team game, pooled over freeze x game rows; log loss
  (probabilities clipped to [.01, .99]) and calibration bins are descriptive.
  Intervals: 95% percentile, 2,000 player-cluster bootstrap draws, seed 1112.
- Bar: v2.1 minus horizon-v1 Brier has a 95% upper bound below zero in BOTH 2w
  and 4w. Below MIN_PLAYERS players or MIN_FREEZE_DAYS freeze dates graded in
  either window the status is pending. The first look that meets the sample is
  the registered verdict; later looks are progress, stamped with their count.
"""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
import math
import random
from zoneinfo import ZoneInfo

from . import games_missed
from .forecast_model import ACTIVE_LONG_PLAY, ACTIVE_NEXT_PLAY, ACTIVE_DECAY_DAYS

VERSION = 'games-missed-forward-v1'
MODEL = games_missed.VERSION
WINDOWS = (('2w', 14), ('4w', 28), ('ROS', None))
BAR = ('2w', '4w')
# Sample: 28 graded freeze dates spans four weeks of freezes, so 4w windows reach about eight
# weeks of games (~27 team games a player, a third of a season) across distinct injury spells,
# not one cluster. 150 players keeps the player-cluster bootstrap away from a few stars; ~280 are
# frozen daily. Power is modest: the 2025 holdout needed 241 full player-seasons for an interval
# excluding zero, so a first-look pass means a large effect and a fail is not proof of none.
MIN_PLAYERS = 150
MIN_FREEZE_DAYS = 28
SETTLE_DAYS = 1
CAP = .99
CLIP = .01
DRAWS = 2000
SEED = 1112
BINS = (0, .6, .7, .8, .9, 1.0001)
PACIFIC = ZoneInfo('America/Los_Angeles')


def horizon_v1(day, as_of):
    """horizon-v1's ACTIVE curve with fixed constants; the env rollback does not change the baseline."""
    from datetime import date
    ahead = max(0, (date.fromisoformat(day) - date.fromisoformat(as_of)).days - 1)
    return ACTIVE_LONG_PLAY + (ACTIVE_NEXT_PLAY - ACTIVE_LONG_PLAY) * math.exp(-ahead / ACTIVE_DECAY_DAYS)


def predictions(share, game_day, freeze_day):
    """Both models' P(play) for one team game, from frozen inputs only."""
    base = horizon_v1(game_day, freeze_day)
    return dict(model=min(CAP, base * share / ACTIVE_LONG_PLAY), horizon=base, raw=share)


def season_end(db, season):
    """Last date on the saved season schedule, or None without one."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='season_schedules'").fetchone():
        return None
    row = db.execute('SELECT payload FROM season_schedules WHERE season=? AND payload IS NOT NULL',
                     (season,)).fetchone()
    days = (json.loads(row[0]).get('days') or {}) if row else {}
    return max(days) if days else None


def graded_rows(source, freezes, *, now=None):
    """One row per (freeze, player, window, team game) whose window has closed by `now`."""
    now = now or datetime.now(timezone.utc)
    if not freezes.execute("SELECT 1 FROM sqlite_master WHERE name='games_missed_freezes'").fetchone():
        return []
    cache, ends, rows = {}, {}, []
    for account, season, day, pid, asof, share in freezes.execute(
            'SELECT account,season,day,pid,asof,share FROM games_missed_freezes WHERE version=?', (MODEL,)):
        key = (account, season)
        if key not in cache:
            cache[key] = games_missed.current_outcomes(source, account, season, now=now)
            ends[key] = season_end(source, season)
        cutoff = datetime.fromisoformat(asof)
        games = cache[key].get(pid, {}).get('opportunities', [])
        for window, days in WINDOWS:
            if days is None:
                if ends[key] is None:
                    continue
                end = datetime.fromisoformat(ends[key]).replace(tzinfo=PACIFIC) + timedelta(days=1)
            else:
                end = cutoff + timedelta(days=days)
            if now < end + timedelta(days=SETTLE_DAYS):
                continue
            for g in games:
                if cutoff < g['tip'] <= end:
                    played = int(not g['dnp'] and g['minutes'] > 0)
                    rows.append(dict(window=window, pid=pid, day=day, game=g['day'], played=played,
                                     **predictions(share, g['day'], day)))
    return rows


def _brier(rows, key):
    return sum((r[key] - r['played']) ** 2 for r in rows) / len(rows)


def _log_loss(rows, key):
    def p(r):
        return min(1 - CLIP, max(CLIP, r[key]))
    return -sum(math.log(p(r) if r['played'] else 1 - p(r)) for r in rows) / len(rows)


def _gap_interval(rows):
    """Player-cluster bootstrap of pooled per-game Brier gap, model minus horizon."""
    by_player = defaultdict(lambda: [0., 0])
    for r in rows:
        cell = by_player[r['pid']]
        cell[0] += (r['model'] - r['played']) ** 2 - (r['horizon'] - r['played']) ** 2
        cell[1] += 1
    cells = list(by_player.values())
    rng = random.Random(SEED)
    draws = []
    for _ in range(DRAWS):
        sample = [cells[rng.randrange(len(cells))] for _ in cells]
        draws.append(sum(c[0] for c in sample) / sum(c[1] for c in sample))
    draws.sort()
    return [draws[int(.025 * DRAWS)], draws[int(.975 * DRAWS) - 1]]


def _calibration(rows, key):
    out = []
    for lo, hi in zip(BINS, BINS[1:]):
        hits = [r for r in rows if lo <= r[key] < hi]
        if hits:
            out.append(dict(bin=[lo, min(hi, 1.)], n=len(hits), predicted=sum(r[key] for r in hits) / len(hits),
                            realized=sum(r['played'] for r in hits) / len(hits)))
    return out


def scorecard(source, freezes, *, now=None):
    rows = graded_rows(source, freezes, now=now)
    windows = {}
    for window, _ in WINDOWS:
        hits = [r for r in rows if r['window'] == window]
        players, days = len({r['pid'] for r in hits}), len({r['day'] for r in hits})
        entry = dict(games=len(hits), players=players, freeze_days=days,
                     enough=players >= MIN_PLAYERS and days >= MIN_FREEZE_DAYS)
        if hits:
            entry.update(
                brier={k: _brier(hits, k) for k in ('model', 'horizon', 'raw')},
                log_loss={k: _log_loss(hits, k) for k in ('model', 'horizon', 'raw')},
                gap=_brier(hits, 'model') - _brier(hits, 'horizon'), interval=_gap_interval(hits),
                calibration={k: _calibration(hits, k) for k in ('model', 'horizon')})
        windows[window] = entry
    if not all(windows[w]['enough'] for w in BAR):
        status = 'pending'
    else:
        status = 'passing' if all(windows[w]['interval'][1] < 0 for w in BAR) else 'failing'
    total = freezes.execute('SELECT count(*), count(DISTINCT day) FROM games_missed_freezes WHERE version=?',
                            (MODEL,)).fetchone() if freezes.execute(
        "SELECT 1 FROM sqlite_master WHERE name='games_missed_freezes'").fetchone() else (0, 0)
    return dict(version=VERSION, model=MODEL, baseline='horizon-v1 (reconstructed from freeze date and game date)',
                status=status, label='evidence only; promotes nothing, the owner decides',
                bar=f'{MODEL} − horizon-v1 Brier per team game, 95% player-cluster upper bound < 0 in both 2w and 4w',
                min_players=MIN_PLAYERS, min_freeze_days=MIN_FREEZE_DAYS,
                frozen=dict(rows=total[0], days=total[1]), n_graded=len(rows),
                players=len({r['pid'] for r in rows}), windows=windows)


def text(card):
    lines = [f"{card['version']} · {card['model']} vs {card['baseline']} · {card['status'].upper()} · {card['label']}",
             f"Bar: {card['bar']}; needs ≥{card['min_players']} players and ≥{card['min_freeze_days']} freeze dates graded in each.",
             f"Frozen: {card['frozen']['rows']} rows over {card['frozen']['days']} days · graded: {card['n_graded']} player-games, {card['players']} players"]
    for window, w in card['windows'].items():
        head = f"{window:>3}: {w['games']} games · {w['players']} players · {w['freeze_days']} freeze dates"
        if not w['games']:
            lines.append(head + ' · no closed window yet')
            continue
        b, ll, (lo, hi) = w['brier'], w['log_loss'], w['interval']
        lines.append(f"{head} · Brier v2.1 {b['model']:.4f} vs horizon {b['horizon']:.4f} · gap {w['gap']:+.4f} "
                     f"[{lo:+.4f}, {hi:+.4f}] · log loss {ll['model']:.4f} vs {ll['horizon']:.4f} · raw share Brier {b['raw']:.4f} (descriptive)")
    return '\n'.join(lines)


def read_only(path=None):
    import os
    import sqlite3
    from pathlib import Path
    path = Path(path) if path else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    with sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=10) as db:
        db.execute('PRAGMA query_only=ON')
        return scorecard(db, db)
