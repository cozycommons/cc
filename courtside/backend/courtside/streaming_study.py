"""streaming-study-v1: every manager's adds against what each add replaced. Read-only, display only.

For each add in Radar's league activity, the added player's fantasy points while on that roster
(until the team dropped or traded him, or now) are set against the dropped player's points over the
same span: what keeping him would have produced. Rostered production, not credited starts: other
teams' benches and lineups are not reconstructed. The box store keeps every player line of every
stored game, so a player with no line in a span did not play (an injured stash counts zero games). A drop is "forced" when ESPN's saved injury feed
had the dropped player OUT, on IR or suspended at the time, or, before the feed was archived
(2026-11-03), when he played no game in the next seven days (inferred). Players without box lines
this season are flagged; only a line whose points cannot be scored makes a span unknown. No forecast, lineup, autopilot or trade path imports this.
"""
import json
import random
import statistics
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = 'streaming-study-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
OUT = {'OUT', 'INJURY_RESERVE', 'SUSPENSION'}
QUICK = timedelta(days=3)
SIGNAL_GAMES = 3                  # Team games before the add that show what a manager could see.
WEEK = timedelta(days=7)
SHUFFLES = 10000
READD = timedelta(days=14)        # mistakes-v1: a re-add of a player the same team dropped this recently
WANTED = timedelta(days=7)        # ...and a drop another team picked up this soon


def events(db, account_id, season):
    """League activity oldest first: [{at, actions}] with only roster moves."""
    rows = []
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? '
                           'ORDER BY occurred_at,event_id', (account_id, season)):
        e = json.loads(raw)
        moves = [a for a in e.get('actions', []) if a.get('kind') in {'ADD', 'WAIVER ADD', 'DROP', 'TRADE'}]
        if moves:
            rows.append({'at': datetime.fromtimestamp(e['date'] / 1000, timezone.utc), 'actions': moves})
    return rows


def _span(games, scoring, start, end, now, points):
    games = games or []
    played = [g for g in games if start < g['tip'] < end and g['observed'] <= now and not g['dnp'] and g['minutes'] > 0]
    scored = [points(g['stats'], scoring) for g in played]
    if any(s is None for s in scored):
        return None
    return {'points': round(sum(scored), 1), 'games': len(played)}


def adds(activity, lines, scoring, now, feed_at, points, feed_since):
    """One row per add, paired with that event's drop by the same team when the counts match."""
    rows = []
    for i, e in enumerate(activity):
        for team in sorted({a['team_id'] for a in e['actions']}):
            added = [a for a in e['actions'] if a['team_id'] == team and a['kind'] in {'ADD', 'WAIVER ADD'}]
            dropped = [a for a in e['actions'] if a['team_id'] == team and a['kind'] == 'DROP']
            pairs = zip(added, dropped) if len(added) == len(dropped) else ((a, None) for a in added)
            for add, drop in pairs:
                end = next((later['at'] for later in activity[i + 1:] for a in later['actions']
                            if a['team_id'] == team and a['player_id'] == add['player_id']
                            and a['kind'] in {'DROP', 'TRADE'}), now)
                row = {'team_id': team, 'at': e['at'].isoformat(), 'kind': add['kind'],
                       'add': add.get('player'), 'add_id': add['player_id'],
                       'drop': drop.get('player') if drop else None, 'drop_id': drop['player_id'] if drop else None,
                       'held_days': round((end - e['at']).total_seconds() / 86400, 1), 'still_held': end == now,
                       'no_box_line': (add['player_id'] not in lines) + bool(drop and drop['player_id'] not in lines),
                       'added': _span(lines.get(add['player_id']), scoring, e['at'], end, now, points),
                       'replaced': None, 'forced': None}
                if drop:
                    row['replaced'] = _span(lines.get(drop['player_id']), scoring, e['at'], end, now, points)
                    row['forced'] = _forced(drop['player_id'], e['at'], lines, now, feed_at, feed_since)
                rows.append(row)
    return rows


def mistakes(activity, rows, our_team):
    """mistakes-v1 (owner 2026-11-16, after Draymond Green): three patterns in every team's adds, ours against the
    league. A re-add (the team dropped him within 14 days), quick churn (dropped within 3 days of the add) and a
    wanted drop (another team added the dropped player within 7 days). Net is the study's own: points added minus
    the dropped player's points over the same span. Descriptive: a pattern is a flag, not proof of a mistake."""
    drops, adds_by = [], []
    for e in activity:
        for a in e['actions']:
            if a['kind'] == 'DROP':
                drops.append((e['at'], a['team_id'], a['player_id']))
            elif a['kind'] in {'ADD', 'WAIVER ADD'}:
                adds_by.append((e['at'], a['team_id'], a['player_id']))

    def tags(r):
        at = datetime.fromisoformat(r['at'])
        out = []
        if any(t == r['team_id'] and p == r['add_id'] and at - READD <= d < at for d, t, p in drops):
            out.append('readd')
        if not r['still_held'] and r['held_days'] < QUICK.days:
            out.append('quick_churn')
        if r['drop_id'] and any(t != r['team_id'] and p == r['drop_id'] and at < d <= at + WANTED for d, t, p in adds_by):
            out.append('wanted_drop')
        return out
    table = {}
    for name in ('readd', 'quick_churn', 'wanted_drop', 'none'):
        def pick(team_filter):
            got = [r for r in rows if team_filter(r) and r['added'] and r['replaced']
                   and ((name in tags(r)) if name != 'none' else not tags(r))]
            nets = [r['added']['points'] - r['replaced']['points'] for r in got]
            return {'adds': len(got), 'net_per_add': round(statistics.mean(nets), 1) if nets else None,
                    'names': [f"{r['at'][5:10]} +{r['add']} −{r['drop']}" for r in got] if team_filter is ours else None}
        ours = lambda r: r['team_id'] == our_team
        table[name] = {'ours': pick(ours), 'league': pick(lambda r: r['team_id'] != our_team)}
    return {'version': 'mistakes-v1', 'table': table,
            'basis': 'paired adds only (an add with its drop); re-add 14 days, quick churn under 3 days held, '
                     'wanted drop = another team added him within 7 days; an add can carry several tags'}


def mistakes_text(result):
    labels = {'readd': 're-add (we dropped him ≤14 d before)', 'quick_churn': 'quick churn (dropped within 3 d)',
              'wanted_drop': 'drop a rival added within 7 d', 'none': 'none of these'}
    lines = [f"{result['version']} · ours vs the other 11 teams · net = points added minus the dropped player's, same span",
             f"{'pattern':<40} {'our adds':>8} {'our net/add':>11} {'league adds':>11} {'league net/add':>14}"]
    fmt = lambda v: f"{v:+.1f}" if isinstance(v, (int, float)) else '—'
    for name, row in result['table'].items():
        lines.append(f"{labels[name]:<40} {row['ours']['adds']:>8} {fmt(row['ours']['net_per_add']):>11} "
                     f"{row['league']['adds']:>11} {fmt(row['league']['net_per_add']):>14}")
    for name, row in result['table'].items():
        if name != 'none' and row['ours']['names']:
            lines.append(f"  {labels[name]}: " + '; '.join(row['ours']['names']))
    lines.append(result['basis'])
    return '\n'.join(lines)


OVERNIGHT_END = 2                 # waivers-v1: ESPN processes claims about 00:25-01:10 Pacific
TIERS = ((None, 15.0, 'under 15/g'), (15.0, 25.0, '15–25/g'), (25.0, None, '25+/g'))


def waivers(activity, rows, lines, scoring, now, points, our_team):
    """waivers-v1 (owner 2026-11-17: "we spam waiver all the time is that the move?"). Two descriptive tables.
    Adds: waiver claims against free-agent adds, ours and the league's, with the study's net per paired add.
    Drops: what happened to every dropped player within 7 days, by his points per game over the 14 days
    before the drop: claimed off waivers by another team, cleared and picked up as a free agent, or nobody
    added him. A drop under 7 days old that nobody has added yet is pending and left out. The rate
    'claimed' is how often waiting for a player to clear would have lost him."""
    table = {}
    for kind, label in (('WAIVER ADD', 'waiver claim'), ('ADD', 'free agent')):
        def pick(mine):
            got = [r for r in rows if r['kind'] == kind and (r['team_id'] == our_team) == mine]
            nets = [r['added']['points'] - r['replaced']['points'] for r in got if r['added'] and r['replaced']]
            closed = [r['held_days'] for r in got if not r['still_held']]
            return {'adds': len(got), 'net_per_add': round(statistics.mean(nets), 1) if nets else None,
                    'still_held': sum(r['still_held'] for r in got),
                    'median_days_before_drop': statistics.median(closed) if closed else None,
                    'names': [f"{r['at'][5:10]} {r['add']} " + ('still held' if r['still_held'] else f"held {r['held_days']:.0f} d")
                              for r in got] if mine else None}
        table[label] = {'ours': pick(True), 'league': pick(False)}
    fates = {t[2]: {'claimed': 0, 'cleared': 0, 'nobody': 0, 'by_us': 0, 'cleared_overnight': 0, 'rival': 0,
                    'rival_days': []} for t in TIERS}
    for i, e in enumerate(activity):
        for drop in (a for a in e['actions'] if a['kind'] == 'DROP'):
            later = next(((a['kind'], a['team_id'], x['at']) for x in activity[i + 1:] if x['at'] <= e['at'] + WANTED
                          for a in x['actions'] if a['player_id'] == drop['player_id'] and a['kind'] in {'ADD', 'WAIVER ADD'}), None)
            if later is None and e['at'] + WANTED > now:
                continue
            before = _span(lines.get(drop['player_id']), scoring, e['at'] - timedelta(days=14), e['at'], now, points)
            if not before or not before['games']:
                continue
            ppg = before['points'] / before['games']
            tier = next(t[2] for t in TIERS if (t[0] is None or ppg >= t[0]) and (t[1] is None or ppg < t[1]))
            fate = 'nobody' if later is None else 'claimed' if later[0] == 'WAIVER ADD' else 'cleared'
            fates[tier][fate] += 1
            fates[tier]['by_us'] += bool(later and later[0] == 'WAIVER ADD' and later[1] == our_team)
            # A free-agent add between midnight and 2 AM Pacific: someone grabbed him as waivers processed.
            fates[tier]['cleared_overnight'] += bool(later and later[0] == 'ADD' and later[2].astimezone(PACIFIC).hour < OVERNIGHT_END)
            # Rival pickup (drop-scope-punish-v1's calibration): the first add within 7 days is another team's.
            if later and later[1] != drop['team_id']:
                fates[tier]['rival'] += 1
                fates[tier]['rival_days'].append(round((later[2] - e['at']).total_seconds() / 86400, 2))
    for f in fates.values():
        f['rival_median_days'] = statistics.median(f['rival_days']) if f['rival_days'] else None
    return {'version': 'waivers-v1', 'adds': table, 'drops': fates,
            'basis': "drops by the dropped player's points per game in the 14 days before; claimed = a waiver add "
                     'within 7 days, cleared = a free-agent add within 7 days; rival = the first add within 7 days is by another team, rival days its median delay (at 0-2 AM = added between midnight and 2 AM Pacific, as waivers processed); drops with no game in those 14 days are left out'}


def waivers_text(result):
    fmt = lambda v: f"{v:+.1f}" if isinstance(v, (int, float)) else '—'
    days = lambda v: f"{v:.0f} d" if isinstance(v, (int, float)) else '—'
    lines = [f"{result['version']} · adds by kind · net = points added minus the dropped player's, same span · "
             'held = median days before a later drop, still = still on the roster',
             f"{'kind':<14} {'our adds':>8} {'net/add':>8} {'still':>5} {'held':>5}   "
             f"{'league adds':>11} {'net/add':>8} {'still':>5} {'held':>5}"]
    for label, row in result['adds'].items():
        o, g = row['ours'], row['league']
        lines.append(f"{label:<14} {o['adds']:>8} {fmt(o['net_per_add']):>8} {o['still_held']:>5} {days(o['median_days_before_drop']):>5}   "
                     f"{g['adds']:>11} {fmt(g['net_per_add']):>8} {g['still_held']:>5} {days(g['median_days_before_drop']):>5}")
    claims = result['adds']['waiver claim']['ours']['names']
    if claims:
        lines.append('  our claims: ' + '; '.join(claims))
    lines += ['', 'every dropped player within 7 days, by form before the drop',
              f"{'form':<12} {'drops':>5} {'claimed':>8} {'by us':>6} {'cleared':>8} {'at 0-2 AM':>9} {'nobody':>7} {'claimed %':>9} "
              f"{'rival %':>7} {'rival days':>10}"]
    for tier, f in result['drops'].items():
        n = f['claimed'] + f['cleared'] + f['nobody']
        pct = f"{100 * f['claimed'] / n:.0f}%" if n else '—'
        rival = f"{100 * f['rival'] / n:.0f}%" if n else '—'
        lag = f"{f['rival_median_days']:.1f}" if f['rival_median_days'] is not None else '—'
        lines.append(f"{tier:<12} {n:>5} {f['claimed']:>8} {f['by_us']:>6} {f['cleared']:>8} {f['cleared_overnight']:>9} {f['nobody']:>7} {pct:>9} "
                     f"{rival:>7} {lag:>10}")
    lines.append(result['basis'])
    return '\n'.join(lines)


def _forced(pid, at, lines, now, feed_at, feed_since):
    if feed_since and at >= feed_since:
        report = feed_at(at).get(pid) or {}
        # The saved feed spells statuses 'Out' and 'Day-To-Day'.
        return {'forced': str(report.get('status')).upper() in OUT, 'basis': 'feed', 'status': report.get('status') or 'ACTIVE'}
    games = lines.get(pid)
    if games is None or at + timedelta(days=7) > now:
        return {'forced': None, 'basis': 'unknown'}
    played = any(at < g['tip'] < at + timedelta(days=7) and not g['dnp'] and g['minutes'] > 0 for g in games)
    return {'forced': not played, 'basis': 'inferred: no game in the next 7 days'}


def signals(rows, lines, scoring, now, points):
    """Per add: the last three games before it (a DNP counts as 0 minutes and 0 points) and the points
    it scored in the next seven days, held or not. Only adds whose week has finished."""
    out = []
    for r in rows:
        at = datetime.fromisoformat(r['at'])
        if at + WEEK > now:
            continue
        games = lines.get(r['add_id']) or []
        before = [g for g in games if g['tip'] < at and g['observed'] <= at][-SIGNAL_GAMES:]
        week = _span(games, scoring, at, at + WEEK, now, points)
        scored = [0.0 if g['dnp'] or not g['minutes'] else points(g['stats'], scoring) for g in before]
        if len(before) < SIGNAL_GAMES or week is None or None in scored:
            continue
        out.append({'team_id': r['team_id'], 'add': r['add'], 'at': r['at'],
                    'minutes_before': round(statistics.fmean(g['minutes'] or 0 for g in before), 1),
                    'points_before': round(statistics.fmean(scored), 1), 'week_points': week['points']})
    return out


def _ranks(values):
    order = sorted(range(len(values)), key=values.__getitem__)
    ranks = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        for k in range(i, j + 1):
            ranks[order[k]] = (i + j) / 2
        i = j + 1
    return ranks


def foresight(signal_rows):
    """Which pre-add signal predicted the week after: minutes (a role) or points (a streak). Rank correlation."""
    if len(signal_rows) < 10:
        return None
    week = _ranks([r['week_points'] for r in signal_rows])
    return {'adds': len(signal_rows),
            **{name: round(statistics.correlation(_ranks([r[name] for r in signal_rows]), week), 2)
               for name in ('minutes_before', 'points_before')}}


def luck(rows, shuffles=SHUFFLES, seed=0, outliers=True):
    """Permutation test: deal every paired add's net to teams at random, keeping each team's add count.
    With outliers, also per team: each net's league percentile, the median, and the test rerun without
    that team's best add (one big return or consistently good)."""
    paired = [(r['team_id'], r['added']['points'] - r['replaced']['points']) for r in rows if r['added'] and r['replaced']]
    if len(paired) < 10:
        return None
    sizes = {}
    for tid, _ in paired:
        sizes[tid] = sizes.get(tid, 0) + 1
    observed = {tid: statistics.fmean(n for t, n in paired if t == tid) for tid in sizes}
    top = max(observed, key=observed.get)
    nets = [n for _, n in paired]
    rng = random.Random(seed)
    as_good = dict.fromkeys(sizes, 0)
    any_team = 0
    for _ in range(shuffles):
        rng.shuffle(nets)
        i, best = 0, float('-inf')
        for tid, k in sizes.items():
            mean = statistics.fmean(nets[i:i + k])
            as_good[tid] += mean >= observed[tid]
            best = max(best, mean)
            i += k
        any_team += best >= observed[top]
    result = {'paired': len(paired), 'shuffles': shuffles, 'top': top, 'top_net_per_add': round(observed[top], 1),
              'p_any_team': round(any_team / shuffles, 3),
              'p_team': {tid: round(n / shuffles, 3) for tid, n in as_good.items()}}
    if outliers:
        everyone = sorted(n for _, n in paired)
        result['teams'] = {}
        for tid in sizes:
            mine = sorted((n for t, n in paired if t == tid), reverse=True)
            row = {'nets': [{'net': round(n, 1), 'percentile': round(sum(x < n for x in everyone) / len(everyone), 2)}
                            for n in mine],
                   'median': round(statistics.median(mine), 1), 'league_median': round(statistics.median(everyone), 1),
                   'best_share': round(mine[0] / sum(mine), 2) if sum(mine) > 0 else None}
            if len(mine) > 1:
                best = next(r for r in rows if r['team_id'] == tid and r['added'] and r['replaced']
                            and r['added']['points'] - r['replaced']['points'] == mine[0])
                rest = luck([r for r in rows if r is not best], shuffles, seed, outliers=False)
                row['without_best'] = {'net_per_add': round(statistics.fmean(mine[1:]), 1), 'p_team': rest['p_team'][tid]} \
                    if rest else None
            result['teams'][tid] = row
    return result


def summarize(rows, teams, weeks):
    """Per team: volume, forced share, production added vs replaced over the same spans."""
    out = []
    for tid, name in teams.items():
        mine = [r for r in rows if r['team_id'] == tid]
        paired = [r for r in mine if r['added'] and r['replaced']]
        forced = [r for r in mine if r['forced'] and r['forced']['forced']]
        known = [r for r in mine if r['forced'] and r['forced']['forced'] is not None]
        closed = [r['held_days'] for r in mine if not r['still_held']]
        added_games = sum(r['added']['games'] for r in mine if r['added'])
        added_points = sum(r['added']['points'] for r in mine if r['added'])
        out.append({
            'team_id': tid, 'name': name, 'adds': len(mine), 'adds_per_week': round(len(mine) / weeks, 1) if weeks else None,
            'forced': len(forced), 'forced_known': len(known),
            'discretionary': len(known) - len(forced),
            'added_games': added_games, 'added_points': round(added_points, 1),
            'points_per_added_game': round(added_points / added_games, 1) if added_games else None,
            'paired': len(paired),
            'net_vs_replaced': round(sum(r['added']['points'] - r['replaced']['points'] for r in paired), 1),
            'net_per_paired_add': round(sum(r['added']['points'] - r['replaced']['points'] for r in paired) / len(paired), 1)
            if paired else None,
            'games_gained': sum(r['added']['games'] - r['replaced']['games'] for r in paired),
            'unknown_production': sum(1 for r in mine if r['added'] is None or (r['drop_id'] and r['replaced'] is None)),
            'no_box_line': sum(r['no_box_line'] for r in mine),
            'median_hold_days': statistics.median(closed) if closed else None,
            'quick_churn': sum(1 for r in mine if not r['still_held'] and r['held_days'] < QUICK.days),
            'still_held': sum(r['still_held'] for r in mine)})
    return out


def report(activity, lines, scoring, teams, now, feed_at, points, feed_since, start=None):
    """start: the season's first game day; preseason pickups are roster building, not streams."""
    if not scoring:
        return {'version': VERSION, 'status': 'blocked', 'blocked_reason': 'league scoring not saved yet'}
    if not activity:
        return {'version': VERSION, 'status': 'blocked', 'blocked_reason': 'no archived league activity'}
    first = start or activity[0]['at']
    weeks = (now - first).total_seconds() / (7 * 86400)
    rows = [r for r in adds(activity, lines, scoring, now, feed_at, points, feed_since)
            if datetime.fromisoformat(r['at']) >= first]
    table = summarize(rows, teams, weeks)
    signal_rows = signals(rows, lines, scoring, now, points)
    median = {k: statistics.median([t[k] for t in table if t[k] is not None])
              for k in ('adds', 'forced', 'added_games', 'points_per_added_game', 'net_per_paired_add', 'games_gained', 'quick_churn')
              if any(t[k] is not None for t in table)}
    return {'version': VERSION, 'status': 'ok', 'since': first.isoformat(), 'weeks': round(weeks, 1),
            'teams': table, 'league_median': median, 'adds': rows, 'activity': activity,
            'luck': luck(rows), 'signals': signal_rows, 'foresight': foresight(signal_rows),
            'basis': ['Rostered production while held, not credited starts; benches are not reconstructed.',
                      "Net compares the added player's points with the dropped player's over the same span.",
                      'Forced: saved injury feed at the drop (from 2026-11-03), else no game in the next 7 days (inferred).',
                      'A player with no box line in a span did not play: every stored game keeps every player line.',
                      'About five weeks of one league: descriptive, not a skill estimate.']}


def text(result, focus=()):
    if result['status'] != 'ok':
        return f"streaming blocked: {result['blocked_reason']}"
    lines = [f"{VERSION} · since {result['since'][:10]} · {result['weeks']} weeks · rostered production, not credited starts",
             f"{'team':<30} {'adds':>4} {'forced':>7} {'games+':>6} {'pts/g':>6} {'net/add':>8} {'net':>7} {'churn':>5} {'hold':>5} {'nobox':>5}"]
    order = sorted(result['teams'], key=lambda t: (t['team_id'] not in focus, -t['adds']))
    for t in order:
        mark = '▸' if t['team_id'] in focus else ' '
        f = f"{t['forced']}/{t['forced_known']}"
        net = f"{t['net_per_paired_add']:+.1f}" if t['net_per_paired_add'] is not None else '–'
        ppg = f"{t['points_per_added_game']:.1f}" if t['points_per_added_game'] is not None else '–'
        hold = f"{t['median_hold_days']:.0f}d" if t['median_hold_days'] is not None else '–'
        lines.append(f"{mark}{t['name'][:29]:<29} {t['adds']:>4} {f:>7} {t['games_gained']:>+6} {ppg:>6} {net:>8} "
                     f"{t['net_vs_replaced']:>+7.1f} {t['quick_churn']:>5} {hold:>5} {t['no_box_line']:>5}")
    m = result['league_median']
    lines.append(f" {'league median':<29} {m.get('adds', 0):>4} {m.get('forced', 0):>7} {m.get('games_gained', 0):>+6} "
                 f"{m.get('points_per_added_game') or 0:>6.1f} {m.get('net_per_paired_add') or 0:>+8.1f}")
    lines.append('forced = drops of an OUT/IR player (known of total) · games+ = games the adds played minus games the '
                 'dropped players played over the same spans · net = points added minus points replaced · churn = '
                 'dropped within 3 days · hold = median days held · nobox = players with no box line all season (counted as zero games)')
    names = {t['team_id']: t['name'] for t in result['teams']}
    if result.get('luck'):
        k = result['luck']
        lines.append(f"\nLuck check · each of {k['paired']} paired adds' net dealt to teams at random, {k['shuffles']} times:")
        lines.append(f"  {names.get(k['top'], k['top'])} ({k['top_net_per_add']:+.1f}/add): this team does as well "
                     f"{k['p_team'][k['top']]:.1%} of the time; the league's best team does {k['p_any_team']:.1%}")
        for tid in focus:
            if tid in k['p_team'] and tid != k['top']:
                lines.append(f"  {names.get(tid, tid)}: does at least as well {k['p_team'][tid]:.1%} of the time")
        for tid in dict.fromkeys([k['top'], *focus]):
            x = (k.get('teams') or {}).get(tid)
            if not x:
                continue
            nets = '  '.join(f"{n['net']:+.0f} p{100 * n['percentile']:.0f}" for n in x['nets'])
            lines.append(f"  {names.get(tid, tid)} each add, best first (league percentile): {nets}")
            share = f", best add {x['best_share']:.0%} of the net" if x['best_share'] is not None else ''
            lines.append(f"    median {x['median']:+.1f} vs league median {x['league_median']:+.1f}{share}")
            if x.get('without_best'):
                w = x['without_best']
                lines.append(f"    without the best add: {w['net_per_add']:+.1f}/add, a random deal does as well {w['p_team']:.1%} of the time")
    if result.get('foresight'):
        f = result['foresight']
        lines.append(f"Visible before the add? {f['adds']} adds with a finished week · rank correlation with the week's points:")
        for name, label in (('minutes_before', 'minutes, last 3 games (role)'), ('points_before', 'points, last 3 games (streak)')):
            lines.append(f"  {label:<31} {f[name]:+.2f} {'█' * round(20 * max(f[name], 0))}")
    for t in order:
        if t['team_id'] not in focus:
            continue
        lines.append(f"\n{t['name']}:")
        for r in [r for r in result['adds'] if r['team_id'] == t['team_id']]:
            a = r['added'] or {}
            p = r['replaced'] or {}
            why = '' if not r['forced'] else ('forced' if r['forced']['forced'] else
                                               'unknown' if r['forced']['forced'] is None else 'chosen')
            net = f"{a['points'] - p['points']:+6.1f}" if a and p else '     ?'
            lines.append(f"  {r['at'][5:10]} +{(r['add'] or '?')[:20]:<20} {a.get('points', '?'):>6} ({a.get('games', '?')}g)"
                         f"  −{(r['drop'] or '–')[:20]:<20} {p.get('points', '–'):>6} ({p.get('games', '–')}g)"
                         f"  {net}  {r['held_days']:>4}d{'+' if r['still_held'] else ' '} {why}")
        mine = [x for x in result.get('signals') or [] if x['team_id'] == t['team_id']]
        if mine:
            everyone = sorted(x['minutes_before'] for x in result['signals'])
            lines.append(f"  before each add (last 3 games) → its next 7 days; minutes percentile among {len(everyone)} league adds:")
            for x in mine:
                pct = sum(m < x['minutes_before'] for m in everyone) / len(everyone)
                lines.append(f"    {x['at'][5:10]} {x['add'][:20]:<20} {x['minutes_before']:>5} min {x['points_before']:>5} pts/g"
                             f"  → {x['week_points']:>6} pts   minutes p{100 * pct:.0f}")
    lines += result['basis']
    return '\n'.join(lines)
