"""News-watch claims in the learning loop (owner, 2026-11-22: "yes to all three"; signal_gate.py).

news-limit: news watch's stated `minutes_limit` (a restriction for his next games, extracted by the model). While
promoted it caps autopilot's minutes-trend predicted minutes for a player whose classification under LIMIT_FRESH
names one. Rows: minutes-trend pregame freezes of such players where the limit sits under the prediction:
|actual - minutes_pred| against |actual - limit| on the game he played.

news-returns: news watch's expected return date against ESPN's from the same frozen entry. While promoted the week
planner uses the news date in place of ESPN's on a player ESPN lists out (`card['injury_report']['return_date']`).
Rows: settled news scores whose player came back (first_back), days off from each date (capped at
RETURN_CAP_DAYS): ESPN's error minus the news error.

Token-free reads of saved tables by SQL. No other forecast, lineup, gate or publish path reads them.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
import json

LIMIT_FRESH = timedelta(days=3)
RETURN_FRESH = timedelta(hours=36)
RETURN_CAP_DAYS = 21
OUT_CLASSES = ('out_short', 'out_extended')


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _classifications(db, until):
    """{player id: [(classified_at, payload)]} oldest first, known by until."""
    from .pundits import utc
    out = {}
    if 'news_classifications' not in _tables(db):
        return out
    for pid, stamp, raw in db.execute('SELECT player_id, classified_at, payload FROM news_classifications '
                                      'WHERE classified_at<=? ORDER BY seq', (until.isoformat(),)):
        out.setdefault(pid, []).append((utc(stamp), json.loads(raw)))
    return out


def _limit_at(history, at):
    """The minutes limit of his newest classification at or before at, under LIMIT_FRESH old; else None."""
    known = [(stamp, row) for stamp, row in history or () if stamp <= at]
    if not known or at - known[-1][0] > LIMIT_FRESH:
        return None
    limit = known[-1][1].get('minutes_limit')
    return limit if isinstance(limit, int) and not isinstance(limit, bool) and 0 < limit <= 48 else None


def limit_rows(db, lines, since, now):
    from .pundits import utc
    if 'minutes_trend_forecasts' not in _tables(db):
        return []
    news = _classifications(db, now)
    out = []
    for pid, event, captured, raw in db.execute('SELECT player_id, event_id, captured_at, payload FROM '
                                                'minutes_trend_forecasts WHERE captured_at>=? AND captured_at<=?',
                                                (since.isoformat(), now.isoformat())):
        limit = _limit_at(news.get(pid), utc(captured))
        f = json.loads(raw)
        pred = f.get('minutes_pred')
        if limit is None or pred is None or limit >= pred:
            continue
        game = next((g for g in lines.get(pid, []) if g['event_id'] == event and g['observed'] <= now), None)
        if not game or game['dnp'] or game['minutes'] <= 0:
            continue
        out.append({'pid': pid, 'day': f.get('day'), 'gain': abs(game['minutes'] - pred) - abs(game['minutes'] - limit)})
    return out


def limits(db, now):
    """What autopilot's minutes read applies while news-limit is enabled: {player id: minutes cap}."""
    from . import signal_gate
    if not signal_gate.enabled(db, 'news-limit'):
        return {}
    return {pid: limit for pid, history in _classifications(db, now).items()
            if (limit := _limit_at(history, now)) is not None}


def return_rows(db, lines, since, now):
    from .pundits import utc
    if not {'news_scores', 'news_classifications'} <= _tables(db):
        return []
    out = []
    for pid, stamp, raw, scored in db.execute(
            'SELECT c.player_id, c.classified_at, c.payload, s.payload FROM news_scores s JOIN news_classifications c '
            'ON c.seq = s.classification_seq WHERE c.classified_at>=? AND c.classified_at<=?',
            (since.isoformat(), now.isoformat())):
        row, score = json.loads(raw), json.loads(scored)
        back = score.get('first_back')
        news = row.get('expected_return')
        espn = ((row.get('espn') or {}).get('feed') or {}).get('return_date')
        if score.get('status') != 'scored' or not back or not news or not espn:
            continue
        first = date.fromisoformat(back)
        miss = lambda d: min(RETURN_CAP_DAYS, abs((first - date.fromisoformat(d[:10])).days))  # noqa: E731
        out.append({'pid': pid, 'day': utc(stamp).date().isoformat(), 'gain': miss(espn) - miss(news)})
    return out


def returns(db, now):
    """What the week planner applies while news-returns is enabled: {player id: news return date}."""
    from . import signal_gate
    from .pundits import utc
    if not signal_gate.enabled(db, 'news-returns'):
        return {}
    out = {}
    for pid, history in _classifications(db, now).items():
        stamp, row = history[-1]
        if now - stamp <= RETURN_FRESH and row.get('status_class') in OUT_CLASSES and row.get('expected_return') \
                and row.get('return_basis') != 'none':
            out[pid] = row['expected_return'][:10]
    return out


def apply_returns(cards, dates):
    """Cards with ESPN's return date replaced by the news date, for players ESPN lists with a report."""
    out = []
    for card in cards:
        back = dates.get(card['id'])
        report = card.get('injury_report')
        if back and report and report.get('return_date') != back:
            card = {**card, 'injury_report': {**report, 'return_date': back, 'espn_return_date': report.get('return_date'),
                                              'return_source': 'news'}}
        out.append(card)
    return out


from .signal_gate import Spec  # noqa: E402  (signal_gate imports this module lazily, so no cycle)

LIMIT_SPEC = Spec(name='news-limit', label='News minutes limits', unit='min',
                  target="caps autopilot's minutes forecast at a reported minutes restriction",
                  rows=limit_rows, min_rows=30, min_players=10, min_days=5, trip_days=21, trip_rows=15)
RETURN_SPEC = Spec(name='news-returns', label='News return dates', unit='days',
                   target="uses the news return date in place of ESPN's in the week planner",
                   rows=return_rows, min_rows=25, min_players=15, min_days=5, trip_days=30, trip_rows=12)
