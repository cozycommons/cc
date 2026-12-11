"""odds-why-v1: explain any change in matchup odds between two saved captures. Read-only, display only.

The label names the forecast that produced the latest capture's headline (its `forecast_version`:
matchup v2.2 or v2), never a fixed version.

The swing log (swings.py) records only jumps of 5+ points between consecutive captures, so slow drift
goes unexplained. This reuses swings.classify on any pair of saved replays, at any size. swings.py sits in
autopilot's import closure and is not edited; its 5-point gate is passed by handing classify a before
copy whose chance is offset, and the real chances are restored on the result.
"""
import json
from datetime import datetime
from zoneinfo import ZoneInfo

from . import swings
from .forecast_model import MATCHUP_V2

VERSION = 'odds-why-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')


def explain(before, after, events=()):
    """Attribute the odds change between two scenario-v2 replays to scoring, news, moves and clock."""
    real = before['days'][-1]['chance']
    gate = dict(before, days=[*before['days'][:-1], {**before['days'][-1], 'chance': after['days'][-1]['chance'] - 100}])
    row = swings.classify(gate, after, events)
    if row is None:
        return None
    row.update(chance_before=real, chance_delta_pp=row['chance'] - real)
    for cause in row['causes']:
        if cause['change'] != 'Remaining projection ended':
            continue
        result = next((p for day in after['days'] if day['date'] == cause['date']
                       for p in day.get('results', [[], []])[cause['side']]
                       if p['id'] == cause['player_id']), {})
        if result.get('finished') and result.get('actual') is not None and result.get('pregame_expected') is not None:
            cause.update(actual=result['actual'], pregame_expected=result['pregame_expected'])
    row['causes'].sort(key=lambda c: -abs(c['points']))
    row['expected'] = {'before': _expected(before), 'after': _expected(after)}
    return row


def forecast_name(version):
    """'matchup-v2.2' -> 'Matchup v2.2'; a capture saved before versions were recorded was matchup v2."""
    return (version or MATCHUP_V2).replace('matchup-', 'Matchup ')


def _expected(replay):
    """Final expected totals [ours, theirs] as the capture saved them."""
    last = replay['days'][-1]
    return [last.get('ours'), last.get('theirs')]


def _replays(db, account_id, season, matchup_id):
    return db.execute('''SELECT captured_at FROM simulation_replays WHERE account_id=? AND season=? AND matchup_id=?
        ORDER BY captured_at''', (account_id, season, matchup_id)).fetchall()


def _load(db, account_id, season, matchup_id, stamp):
    return json.loads(db.execute('''SELECT payload FROM simulation_replays WHERE account_id=? AND season=?
        AND matchup_id=? AND captured_at=?''', (account_id, season, matchup_id, stamp)).fetchone()[0])


def report(db, account_id, season, now, since=None):
    """Latest capture against the previous one and against the first capture since `since` (default: today, Pacific)."""
    matchup = db.execute('''SELECT MAX(matchup_id) FROM simulation_replays WHERE account_id=? AND season=?''',
                         (account_id, season)).fetchone()[0]
    if matchup is None:
        return {'version': VERSION, 'status': 'blocked', 'blocked_reason': 'no saved matchup captures'}
    stamps = [s for s, in _replays(db, account_id, season, matchup)]
    if since is None:
        local = now.astimezone(PACIFIC)
        since = datetime(local.year, local.month, local.day, tzinfo=PACIFIC)
    window = [s for s in stamps if swings._time(s) >= since]
    if len(stamps) < 2:
        return {'version': VERSION, 'status': 'blocked', 'blocked_reason': 'fewer than two captures'}
    latest = _load(db, account_id, season, matchup, stamps[-1])
    pairs = {'last_capture': stamps[-2]}
    if window and window[0] != stamps[-1]:
        pairs['since'] = window[0]
    result = {'version': VERSION, 'status': 'ok', 'matchup_id': matchup, 'captured_at': stamps[-1],
              'chance': latest['days'][-1]['chance'], 'scores': latest['scores'],
              'final': all(d.get('state') == 'final' for d in latest['days']),
              'forecast_version': latest.get('forecast_version', MATCHUP_V2),
              'label': f"{forecast_name(latest.get('forecast_version'))} odds; uncalibrated. "
                       'Points explain expected totals, not additive odds.',
              'trail': [{'captured_at': s, 'chance': c} for s, c in _trail(db, account_id, season, matchup, window)]}
    for name, stamp in pairs.items():
        before = _load(db, account_id, season, matchup, stamp)
        events = swings.evidence(db, account_id, season, stamp, stamps[-1])
        result[name] = explain(before, latest, events)
    return result


def _trail(db, account_id, season, matchup, stamps):
    if not stamps:
        return []
    return db.execute('''SELECT captured_at, chance FROM simulation_captures WHERE account_id=? AND season=?
        AND matchup_id=? AND captured_at>=? ORDER BY captured_at''', (account_id, season, matchup, stamps[0])).fetchall()


def _pt(value):
    return f'{value:+.1f}'


def _section(title, row):
    if row is None:
        return [f'{title}: not comparable (different teams or forecast version)']
    lines = [f"{title}: {row['chance_before']}% → {row['chance']}% ({row['chance_delta_pp']:+d} pts), "
             f"from {row['previous_at'][:16]}"]
    if not any(c['points'] for c in row['causes']) and not row['chance_delta_pp']:
        return lines
    exp = row['expected']
    if None not in exp['before'] + exp['after']:
        lines.append(f"  expected total  us {exp['before'][0]:.0f} → {exp['after'][0]:.0f} ({_pt(exp['after'][0]-exp['before'][0])})"
                     f"   them {exp['before'][1]:.0f} → {exp['after'][1]:.0f} ({_pt(exp['after'][1]-exp['before'][1])})")
    for kind, (ours, theirs) in row['contributions'].items():
        if ours or theirs:
            lines.append(f'  {kind:<24} us {_pt(ours):>7}   them {_pt(theirs):>7}')
    for c in row['causes'][:10]:
        who = 'us  ' if c['side'] == 0 else 'them'
        name = c.get('name', '')
        status = f" ({c['status_before']} → {c['status_after']})" if c.get('status_before') != c.get('status_after') else ''
        if c['change'] == 'Remaining projection ended' and c.get('actual') is not None and c.get('pregame_expected') is not None:
            lines.append(f"    {who} {name:<24} {c.get('date', ''):<10} ended  {c['actual']:.1f} vs {c['pregame_expected']:.1f} projected")
            continue
        lines.append(f"    {who} {_pt(c['points']):>7}  {c['kind']:<8} {name:<24} {c.get('date', ''):<10} {c['change']}{status}")
    if len(row['causes']) > 10:
        lines.append(f"    … {len(row['causes']) - 10} smaller causes (--json)")
    value = row.get('decision_value') or {}
    if 'chance_delta_pp' in value:
        lines.append(f"  roster moves alone: {value['chance_delta_pp']:+.1f} pts of odds (re-simulated, uncalibrated)")
    return lines


def shown(chance, final):
    """Like the app's winPercentages: a week is never 100% or 0% until every game is final."""
    if not final and chance >= 99.5:
        return '>99%'
    if not final and chance <= 0.5:
        return '<1%'
    return f'{chance:.0f}%'


def text(result):
    if result['status'] != 'ok':
        return f"odds blocked: {result['blocked_reason']}"
    lines = [f"{forecast_name(result.get('forecast_version'))}, week {result['matchup_id']}: {shown(result['chance'], result.get('final', False))} now{'' if result.get('final') else ' (games still to finish)'}, score {result['scores'][0]:.0f}–{result['scores'][1]:.0f}"]
    if result['trail']:
        top = max(t['chance'] for t in result['trail']) or 1
        # Captures run every five minutes; show each change, not each capture.
        changes = [t for i, t in enumerate(result['trail']) if i == 0 or t['chance'] != result['trail'][i-1]['chance']]
        lines.append('Since start of window (Pacific), each change:')
        for t in changes:
            local = swings._time(t['captured_at']).astimezone(PACIFIC).strftime('%H:%M')
            lines.append(f"  {local}  {'█' * round(20 * t['chance'] / top):<20} {t['chance']:.0f}%")
    lines += _section('Since last capture', result.get('last_capture'))
    if result.get('since'):
        lines += _section('Since start of window', result['since'])
    lines.append(result['label'])
    return '\n'.join(lines)
