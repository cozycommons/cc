"""deadweek-desk-v1: this matchup's expiring adds and what they would buy next week. Display only.

Adds are a per-matchup budget that does not carry over, and add-path prices an add only through the matchup's
last day (`after_matchup_gain` is never priced). On a decided or final matchup day an unused add buys nothing
this week; the desk shows the matchup's saved odds, the adds that will expire under today's plan, and the free
agents those adds would buy for next week's legal lineups (whatif.next_week). League-sim evidence:
research/league_sim/results-deadweek-v1.md. Nothing here reaches autopilot, a plan, a gate or publish.
"""
from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = 'deadweek-desk-v1'
PT = ZoneInfo('America/Los_Angeles')
DECIDED = (10.0, 90.0)   # saved headline chance, percent: protocol-deadweek-v1's 10% / 90%
LATE_DAYS = 4            # the protocol evaluated odds on the matchup's last four game days
GAIN = 5.0               # autopilot's minimum gain, here on next week's legal-lineup delta
DROPS = 3                # add-path's practical drops (bounds.drop_ids), lowest value first
CANDIDATES = 12          # free agents priced per drop, prefiltered by value x next week's games
ROWS = 8
# deadweek-v1 dev (league-sim 2020-25, 400 paired runs a season, look 4, reused; 2026 not opened).
EVIDENCE = ('deadweek-v1 sim, inconclusive: pivoting decided-day adds to next week +1.0 ± 1.3 pp weekly wins '
            'but −371 ± 121 points a season; last-day pivot −0.3 ± 1.3 pp. Autopilot unchanged.')
PER_DROP = 3
THIN_DAY_TEAMS = 6       # fewer teams than this on a next-week day: schedule likely partial


def odds(db, account_id, season):
    """Saved headline matchup odds per matchup and scoring date: (first capture, last capture) in percent."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='simulation_captures'").fetchone():
        return {}
    out: dict[int, dict[str, list[float]]] = {}
    for matchup, scoring, chance in db.execute(
            'SELECT matchup_id, scoring_date, chance FROM simulation_captures WHERE account_id=? AND season=? '
            'AND chance IS NOT NULL ORDER BY captured_at', (account_id, season)):
        out.setdefault(int(matchup), {}).setdefault(scoring, []).append(float(chance))
    return {m: {d: (v[0], v[-1]) for d, v in days.items()} for m, days in out.items()}


def matchup_weeks(days):
    """Pacific matchup weeks: the opener through its Sunday, then Monday-Sunday, as ESPN runs this league."""
    game_days = sorted(d for d, teams in days.items() if teams)
    if not game_days:
        return []
    weeks, current = [], None
    for d in game_days:
        day = date.fromisoformat(d)
        monday = day - timedelta(days=day.weekday())
        if monday != current:
            weeks.append([])
            current = monday
        weeks[-1].append(d)
    return weeks


def ledger(saved_odds, weeks, our_adds, today):
    """Each finished matchup: adds used against its cap (one per game day), and the first of its last four game
    days whose morning odds read decided, with the result. A decided call that flipped is shown, not hidden."""
    rows = []
    for k, week in enumerate(weeks, 1):
        if week[-1] >= today:
            break
        by_day = saved_odds.get(k, {})
        final = by_day.get(week[-1], (None, None))[1]
        won = None if final is None else final >= 50.0
        called = None
        for d in week[-LATE_DAYS:]:
            first = by_day.get(d, (None, None))[0]
            if first is not None and (first <= DECIDED[0] or first >= DECIDED[1]):
                called = {'date': d, 'chance': first, 'side': 'won' if first >= DECIDED[1] else 'lost'}
                break
        used = our_adds.get(k, 0)
        rows.append({'matchup': k, 'from': week[0], 'through': week[-1], 'cap': len(week), 'used': used,
                     'expired': max(0, len(week) - used), 'called': called, 'won': won,
                     'flipped': bool(called and won is not None and (called['side'] == 'won') != won)})
    return rows


def our_adds(events, weeks, our_team):
    """Our ADD and WAIVER ADD actions per matchup, by Pacific date (league_activity rows)."""
    week_of = {d: k for k, week in enumerate(weeks, 1) for d in week}
    starts = [(week[0], k) for k, week in enumerate(weeks, 1)]
    counts = Counter()
    for event in events:
        day = event['at'].astimezone(PT).date().isoformat()
        k = week_of.get(day) or next((k for start, k in reversed(starts) if start <= day), None)
        if k is None:
            continue
        counts[k] += sum(a['kind'] in {'ADD', 'WAIVER ADD'} and a.get('team_id') == our_team for a in event['actions'])
    return counts


def state(saved, saved_odds, weeks):
    """Today's matchup: game days still actionable, saved odds, adds left and the adds today's plan uses."""
    plan = saved.get('add_plan') or {}
    rules = saved.get('rules') or {}
    lock = plan.get('lock') or {}
    first = lock.get('earliest_effective_date') or datetime.now(PT).date().isoformat()
    k, week = next(((k, w) for k, w in enumerate(weeks, 1) if w[-1] >= first), (None, []))
    left = [d for d in week if d >= first]
    by_day = saved_odds.get(k, {}) if k else {}
    latest = by_day[max(by_day)][1] if by_day else None
    planned = [s for s in (plan.get('plan') or {}).get('steps') or () if s.get('effective_date', '') <= (week or [''])[-1]]
    remaining = rules.get('remaining_matchup')
    expiring = max(0, remaining - len(planned)) if isinstance(remaining, int) else None
    side = None
    if latest is not None and left and len(left) <= LATE_DAYS:
        side = 'won' if latest >= DECIDED[1] else 'lost' if latest <= DECIDED[0] else None
    trigger = 'decided' if side else 'last day' if left and len(left) == 1 else None
    return {'matchup': k, 'first_actionable': first, 'through': week[-1] if week else None,
            'game_days_left': len(left), 'chance': latest, 'side': side, 'trigger': trigger,
            'remaining_adds': remaining, 'planned_adds': len(planned), 'expiring_adds': expiring,
            'planned': [{'date': s['effective_date'], 'add': s['add']['name'], 'drop': s['drop']['name'],
                         'gain': s.get('gain')} for s in planned]}


def preload(ctx, live, *, limit=ROWS):
    """Free agents an expiring add could carry into next week, against autopilot's rotating spots, priced by
    whatif.next_week's legal-lineup delta (roster quality before that week's own streams). Display only."""
    from . import whatif
    from .autopilot import fraud_blocks
    later = ctx.get('later') or []
    if not later:
        raise whatif.Unavailable("next week's schedule is not cached")
    games = Counter(str(team) for slate in later for team in (slate.get('games') or {}))
    # Today's planner's practical drops (add_path bounds.drop_ids: autopilot's rotating spots after holds).
    planner = set(((ctx.get('plan') or {}).get('bounds') or {}).get('drop_ids') or ())
    drops = sorted((p for p in ctx['roster'] if p['id'] in planner and isinstance(p.get('value'), (int, float))
                    and p['id'] not in live.get('same_day', set())), key=lambda p: (p['value'], p['id']))[:DROPS]
    pool = [p for p in ctx['pool'] if p.get('team') and isinstance(p.get('value'), (int, float))
            and not fraud_blocks(p) and p['id'] not in live['denied']
            and not (p.get('injury') in whatif.OUT_STATUSES and not whatif._back(p))
            and not (p.get('status') == 'WAIVERS' and not whatif.clears(p))]
    pool.sort(key=lambda p: (-p['value'] * games[str(p['team'])], p['id']))
    rows = []
    for drop in drops:
        for p in pool[:CANDIDATES]:
            if whatif.legal(ctx, p, drop, later[0]['date']):
                continue
            priced = whatif.next_week(ctx, p, drop)
            rows.append({'add': p['name'], 'add_id': p['id'], 'drop': drop['name'], 'drop_id': drop['id'],
                         'delta': priced['delta'], 'starts_delta': priced['starts_delta'],
                         'games': games[str(p['team'])], 'drop_games': games[str(drop.get('team'))],
                         'value': p['value'], 'drop_value': drop['value'],
                         'clears': priced['delta'] >= GAIN,
                         'flags': whatif.flags(p, live) + (['our recent drop'] if p['id'] in live.get('recent_drops', ()) else [])})
    rows.sort(key=lambda r: (-r['delta'], r['add_id'], r['drop_id']))
    best, per_drop, adds = [], Counter(), set()
    for r in rows:   # distinct adds, at most PER_DROP per drop, best first
        if r['add_id'] in adds or per_drop[r['drop_id']] >= PER_DROP:
            continue
        best.append(r)
        adds.add(r['add_id'])
        per_drop[r['drop_id']] += 1
    # A day with only a handful of games is likely unreleased (NBA Cup knockout week): counts there are partial.
    thin = [slate['date'] for slate in later if len(slate.get('games') or {}) < THIN_DAY_TEAMS]
    return {'from': later[0]['date'], 'through': later[-1]['date'], 'drops': [d['name'] for d in drops], 'thin_days': thin,
            'rows': best[:limit], 'priced': len(rows)}


def report(store, saved, days, live, ctx, *, now=None):
    from . import streaming_study
    account_id, season = store.db.execute('SELECT id,season FROM accounts').fetchone()
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(PT).date().isoformat()
    weeks = matchup_weeks(days)
    saved_odds = odds(store.db, account_id, season)
    events = streaming_study.events(store.db, account_id, season) if store.db.execute(
        "SELECT 1 FROM sqlite_master WHERE name='league_activity'").fetchone() else []
    current = state(saved, saved_odds, weeks)
    try:
        carry = preload(ctx, live)
    except Exception as error:   # a missing next-week schedule leaves the rest of the desk readable
        carry = {'error': str(error), 'rows': []}
    history = ledger(saved_odds, weeks, our_adds(events, weeks, saved.get('our_team')), today)
    called = [r for r in history if r['called']]
    return {'version': VERSION, 'as_of': saved.get('as_of'), 'state': current, 'preload': carry,
            'ledger': history,
            'summary': {'matchups': len(history), 'expired': sum(r['expired'] for r in history),
                        'called': len(called), 'flipped': sum(r['flipped'] for r in called)},
            'evidence': EVIDENCE,
            'label': 'Unproven, display only. A row is a next-week legal-lineup delta, not a recommendation; '
                     'every add or drop still needs whatif and the owner. Saved odds have flipped from 90%.'}


def _bar(value, scale=4.0, width=12):
    n = max(0, min(width, round(abs(value) / scale)))
    return ('█' * n).ljust(width) if value >= 0 else ('░' * n).ljust(width)


def text(result):
    s, c = result['state'], result['preload']
    chance = f"{s['chance']:.0f}%" if s['chance'] is not None else '?'
    head = (f"{VERSION} · matchup {s['matchup']} through {s['through']} · win {chance} · "
            f"{s['game_days_left']} game day(s) actionable from {s['first_actionable']}")
    lines = [head,
             f"  adds left {s['remaining_adds']} · today's plan uses {s['planned_adds']} · "
             f"expiring {s['expiring_adds']}" + (f" · {s['trigger'].upper()}" + (f" ({s['side']})" if s['side'] else '')
                                                if s['trigger'] else ' · live week: this matchup still counts')]
    for p in s['planned']:
        lines.append(f"    plan {p['date']}: +{p['add']} −{p['drop']} ({p['gain']:+.1f} this matchup)")
    if c.get('error'):
        lines.append(f"  next week: {c['error']}")
    else:
        lines.append(f"  next week {c['from']}–{c['through']} · rotating spots {', '.join(c['drops']) or 'none'} · "
                     f"legal-lineup delta, before that week's streams")
        if c.get('thin_days'):
            lines.append(f"    schedule partial: few or no games cached on {', '.join(d[5:] for d in c['thin_days'])}; "
                         f"game counts and deltas may change")
        for r in c['rows']:
            mark = '' if r['clears'] else '  (under +5)'
            lines.append(f"    {r['delta']:+6.1f} {_bar(r['delta'])} +{r['add']:<22} {r['games']}g {r['value']:.1f}/g"
                         f"  −{r['drop']:<20} {r['drop_games']}g {r['drop_value']:.1f}/g  starts {r['starts_delta']:+d}"
                         + mark + (f"  [{', '.join(r['flags'])}]" if r['flags'] else ''))
    lines.append('  finished matchups: adds used/cap · first decided morning in the last 4 game days · result')
    for r in result['ledger']:
        called = r['called']
        call = f"{called['date'][5:]} {called['chance']:.0f}% {called['side']}" if called else 'never decided'
        result_ = '?' if r['won'] is None else 'won' if r['won'] else 'lost'
        lines.append(f"    {r['matchup']:>2} {r['from'][5:]}–{r['through'][5:]}  {'■' * r['used']}{'□' * r['expired']}"
                     f" {r['used']}/{r['cap']}  {call:<22} {result_}" + ('  FLIPPED' if r['flipped'] else ''))
    m = result['summary']
    lines.append(f"  {m['expired']} adds expired in {m['matchups']} matchups; {m['called']} decided calls, {m['flipped']} flipped")
    lines.append('  ' + result['evidence'])
    lines.append('  ' + result['label'])
    return '\n'.join(lines)
