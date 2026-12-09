"""crowded-days-v1: the scoreboard for the lineup's start values (owner, 2026-11-14: "We want to optimal
based on our projections not espn"). Private, read-only, display only; no decision path reads it.

A crowded day has more of our players with a game (not OUT) than starting slots, so the lineup had to
pick who sits. For each one it sets the starters ESPN credited (`lineup_days`) against
(a) the best legal lineup by our pre-tip expected points, mean × P(play) from the last saved matchup
    capture while that day was still pregame (`simulation_replays` inputs; each row names that capture's
    `forecast_version`, matchup v2.2 or v2), and
(b) the hindsight-best legal lineup by actual points.
Both comparisons ignore locks and mid-day roster changes, so (b) is a ceiling no lineup job reaches.
A day without a pregame capture, or with a contender the capture did not price, is listed unknown.
"""
import json

from espn.lineup import STARTING_SLOT_IDS, plan_lineup

from .forecast_model import MATCHUP_V2

VERSION = 'crowded-days-v1'


def best(rows, counts, value):
    """Starter ids of the best legal lineup when each contender is worth value(row).

    The planner's greedy matching (highest value first, augmenting paths) is optimal here: legal
    starter sets form a transversal matroid. Pro team ids are the player ids, all playing.
    """
    entries = [{'playerId': r['id'], 'lineupSlotId': 12, 'playerPoolEntry': {'player': {
        'id': r['id'], 'fullName': str(r['id']), 'proTeamId': r['id'], 'eligibleSlots': r.get('eligible', []),
        'injuryStatus': 'ACTIVE', 'stats': []}}} for r in rows]
    plan = plan_lineup({'roster': {'entries': entries}}, {'settings': {'rosterSettings': {'lineupSlotCounts': counts}}},
                       1, {r['id'] for r in rows}, values={r['id']: (value(r), VERSION) for r in rows})
    return {p['player_id'] for p in plan['players'] if p['to_slot'] in STARTING_SLOT_IDS}


def pregame_inputs(db, aid, day):
    """(captured_at, {player id: input} for our side on `day`, forecast_version) from the last capture
    taken while that day was pregame."""
    found = None
    for captured, raw in db.execute('SELECT captured_at,payload FROM simulation_replays WHERE account_id=? '
                                    'ORDER BY captured_at', (aid,)):
        replay = json.loads(raw)
        entry = next((d for d in replay.get('days', []) if d.get('date') == day), None)
        if entry and entry.get('pregame', entry.get('state') == 'projected'):
            found = (captured, replay)
    if not found:
        return None, {}, None
    captured, replay = found
    return (captured, {i['id']: i for i in replay.get('inputs', []) if i.get('date') == day and i.get('side') == 0},
            replay.get('forecast_version', MATCHUP_V2))


def report(db):
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'version': VERSION, 'days': [], 'error': 'Requires exactly one account'}
    aid, season = accounts[0]
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not {'lineup_days', 'simulation_replays', 'runs', 'preferences'} <= tables:
        return {'version': VERSION, 'days': [], 'error': 'Saved lineups or captures unavailable'}
    radar = json.loads((db.execute('SELECT payload FROM preferences WHERE key=?',
                                   (f'radar:{aid}:{season}',)).fetchone() or ['{}'])[0])
    team = radar.get('our_team')
    default_counts = ((radar.get('league_settings') or {}).get('rosterSettings') or {}).get('lineupSlotCounts', {})
    names = {p['id']: p.get('name') for p in radar.get('roster_review', [])}
    runs = [json.loads(r[0]) for r in db.execute('SELECT payload FROM runs WHERE account_id=? ORDER BY seq', (aid,))]
    days, totals = [], {'days': 0, 'chosen_expected': 0.0, 'best_expected': 0.0, 'chosen_actual': 0.0,
                        'best_by_ours_actual': 0.0, 'hindsight_actual': 0.0}
    for day, raw in db.execute('SELECT date,payload FROM lineup_days WHERE account_id=? AND season=? ORDER BY date',
                               (aid, season)):
        rows = json.loads(raw).get(str(team))
        if rows is None:
            continue
        plans = [r['plan'] for r in runs if r.get('plan') and (r.get('date') or (r['plan'].get('requested') or {})
                                                                  .get('date')) == day]
        counts = next((p.get('slot_counts') for p in reversed(plans) if p.get('slot_counts')), None) or default_counts
        slots = sum(n for s, n in counts.items() if int(s) in STARTING_SLOT_IDS)
        observed_out = {p['player_id'] for p in (plans[-1]['players'] if plans else []) if p.get('out')}
        names.update({p['player_id']: p['name'] for plan in plans for p in plan['players']})
        captured, inputs, forecast_version = pregame_inputs(db, aid, day)
        out = {r['id'] for r in rows if r['id'] in observed_out or inputs.get(r['id'], {}).get('p_play') == 0}
        contenders = [r for r in rows if r.get('game') and r['id'] not in out]
        if len(contenders) <= slots:
            continue
        chosen = {r['id'] for r in contenders if r['slot'] in STARTING_SLOT_IDS}
        row = {'date': day, 'contenders': len(contenders), 'slots': slots, 'captured_at': captured,
               'forecast_version': forecast_version,
               'chosen': sorted(names.get(i, str(i)) for i in chosen)}
        actual = {r['id']: r.get('points') for r in contenders}
        unpriced = [r['id'] for r in contenders if not isinstance(inputs.get(r['id'], {}).get('mean'), (int, float))]
        if not captured or unpriced or any(v is None for v in actual.values()):
            row['status'] = 'unknown'
            row['reason'] = ('no pregame capture' if not captured else 'unpriced: ' + ', '.join(
                names.get(i, str(i)) for i in unpriced) if unpriced else 'missing actual points')
            days.append(row)
            continue
        ev = {i: inputs[i]['mean'] * inputs[i]['p_play'] for i in actual}
        ours = best(contenders, counts, lambda r: ev[r['id']])
        hindsight = best(contenders, counts, lambda r: actual[r['id']])
        row.update(status='graded', best_by_ours=sorted(names.get(i, str(i)) for i in ours),
                   chosen_expected=round(sum(ev[i] for i in chosen), 1),
                   best_expected=round(sum(ev[i] for i in ours), 1),
                   chosen_actual=round(sum(actual[i] for i in chosen), 1),
                   best_by_ours_actual=round(sum(actual[i] for i in ours), 1),
                   hindsight_actual=round(sum(actual[i] for i in hindsight), 1),
                   benched=[{'name': names.get(r['id'], str(r['id'])), 'expected': round(ev[r['id']], 1),
                             'actual': actual[r['id']]} for r in contenders if r['id'] not in chosen])
        totals['days'] += 1
        for key in ('chosen_expected', 'best_expected', 'chosen_actual', 'best_by_ours_actual', 'hindsight_actual'):
            totals[key] = round(totals[key] + row[key], 1)
        days.append(row)
    return {'version': VERSION, 'season': season, 'days': days, 'totals': totals,
            'basis': 'Credited starters vs best legal lineup by the pregame matchup capture\'s mean × P(play) (each '
                     'day names its forecast_version) and by actual '
                     'points; locks and mid-day roster changes ignored, so hindsight is a ceiling.'}
