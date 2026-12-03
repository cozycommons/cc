"""form-rank-v1: prospective real-pool ranking comparison. Display only, promotes nothing."""
import json
import math
import statistics
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from . import free_agent_form, saved_evidence

VERSION = 'form-rank-v1'
TABLE = 'form_rank_freezes'
PACIFIC = ZoneInfo('America/Los_Angeles')
JUDGE = '2026-12-18'
MIN_DAYS = 28
BAR = 2.0


def init(db):
    db.execute(f'''CREATE TABLE IF NOT EXISTS {TABLE} (
        account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
        scoring_date TEXT NOT NULL, matchup_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(account_id,season,captured_at))''')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f'''CREATE TRIGGER IF NOT EXISTS {TABLE}_no_{action.lower()}
            BEFORE {action} ON {TABLE} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def rankings(saved, days, played, at):
    """Common eligible pool; exact five played games, raw heat5, no fitted or play-rate term."""
    start = at.astimezone(PACIFIC).date() + timedelta(days=1)
    dates = [(start + timedelta(days=i)).isoformat() for i in range(7)]
    if any(d not in days for d in dates):
        return {'status': 'blocked', 'reason': 'Next seven complete calendar days not cached.'}
    basis = saved.get('basis_values') or {}
    if basis.get('source') != 'autopilot':
        return {'status': 'blocked', 'reason': 'Corrected pickup values unavailable.'}
    rows, excluded = [], []
    for card in saved.get('available') or []:
        if card.get('status') != 'FREEAGENT' or card.get('injury') != 'ACTIVE':
            continue
        team = str(card.get('team'))
        opportunities = [d for d in dates if team in {str(t) for t in days[d]}]
        if not opportunities:
            continue
        history = [(t, f) for t, f in played.get(card['id'], []) if t < at]
        form = free_agent_form.value(history, at)
        value = basis.get('values', {}).get(str(card['id']))
        reason = 'Five played games and one in the last 15 days required.' if len(history) < 5 or form['value'] is None else None
        if not isinstance(value, (int, float)) or not math.isfinite(value):
            reason = 'Corrected pickup price unavailable (filtered or no price).'
        if reason:
            excluded.append({'id': card['id'], 'name': card['name'], 'reason': reason})
            continue
        rows.append({'id': card['id'], 'name': card['name'], 'team': card['team'],
                     'baseline': value, 'heat5': form['last5'], 'price_label': card.get('price_label'),
                     'game_dates': opportunities})
    if len(rows) < 3:
        return {'status': 'blocked', 'reason': 'Fewer than three common eligible priced players.', 'excluded': excluded}
    return {'status': 'ok', 'start': dates[0], 'end': dates[-1], 'pool_n': len(rows), 'excluded': excluded,
            'baseline': sorted(rows, key=lambda p: (-p['baseline'], p['id']))[:3],
            'heat5': sorted(rows, key=lambda p: (-p['heat5'], p['id']))[:3]}


def capture(store, now=None):
    from .analytics_context import cached_schedule
    now = now or datetime.now(timezone.utc)
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'status': 'skipped', 'reason': 'One connected account required.'}
    aid, season = accounts[0]
    init(store.db)
    day = now.astimezone(PACIFIC).date().isoformat()
    if store.db.execute(f'SELECT 1 FROM {TABLE} WHERE account_id=? AND season=? AND scoring_date=?', (aid, season, day)).fetchone():
        return {'status': 'current', 'day': day}
    saved = store.get_preference(f'radar:{aid}:{season}', {})
    if not saved.get('as_of'):
        return {'status': 'skipped', 'reason': 'No Radar snapshot.'}
    at = datetime.fromisoformat(saved['as_of'])
    if at > now or now - at > timedelta(hours=6) or at.astimezone(PACIFIC).date().isoformat() != day:
        return {'status': 'skipped', 'reason': 'No fresh Radar snapshot from this Pacific day.'}
    result = rankings(saved, cached_schedule(store, season).get('days') or {},
                      free_agent_form.games(store.db, aid, season, at), at)
    if result['status'] != 'ok':
        return result
    result.update(version=VERSION, frozen_at=now.isoformat(), as_of=at.isoformat(), unproven=True)
    saved_evidence.append(store.db, TABLE, {'id': aid, 'season': season}, now.isoformat(), day, 0, result)
    return {'status': 'saved', 'day': day, 'pool_n': result['pool_n']}


def score_freeze(freeze, lines, points, scoring, now, adds, team_games):
    """Seven complete future Pacific dates; missed verified team games contribute zero."""
    result = {'frozen_at': freeze['frozen_at'], 'complete': False,
              'baseline': freeze['baseline'], 'heat5': freeze['heat5']}
    # Wait one settle day beyond the target window, then require observed team-game evidence.
    if now.astimezone(PACIFIC).date() <= date.fromisoformat(freeze['end']) + timedelta(days=1):
        result['reason'] = 'Seven-day window plus settle day still open.'
        return result
    arms = {}
    for arm in ('baseline', 'heat5'):
        rows = []
        for pick in freeze[arm]:
            dates = set(pick['game_dates'])
            verified = {g['tip'].astimezone(PACIFIC).date().isoformat() for g in team_games.get(pick['team'], [])
                        if g['observed'] <= now}
            if not dates <= verified:
                result['reason'] = 'Saved team-game outcome coverage incomplete.'
                return result
            games = [g for g in lines.get(pick['id'], []) if g['tip'].astimezone(PACIFIC).date().isoformat() in dates
                     and g['observed'] <= now and not g['dnp']]
            values = [points(g['stats'], scoring) for g in games]
            if any(v is None for v in values):
                result['reason'] = 'Unreadable player box score.'
                return result
            takes = [{'team_id': a['team_id'], 'at': a['at'].isoformat()} for a in adds
                     if a['id'] == pick['id'] and datetime.fromisoformat(freeze['frozen_at']) <= a['at']
                     and a['at'].astimezone(PACIFIC).date().isoformat() <= freeze['end']]
            rows.append({**pick, 'realized': sum(values) / len(dates), 'team_games': len(dates), 'rival_adds': takes})
        arms[arm] = rows
    result.update(arms, complete=True,
                  difference=statistics.mean(p['realized'] for p in arms['heat5']) - statistics.mean(p['realized'] for p in arms['baseline']))
    return result


def report(db, aid, season, now, lines, points, scoring, adds, team_games):
    exists = db.execute('SELECT 1 FROM sqlite_master WHERE name=?', (TABLE,)).fetchone()
    freezes = [json.loads(r[0]) for r in db.execute(f'SELECT payload FROM {TABLE} WHERE account_id=? AND season=? ORDER BY captured_at',
                                                  (aid, season))] if exists else []
    # No outcome look before the fixed judge date and minimum number of mature days.
    mature = [f for f in freezes if now.astimezone(PACIFIC).date() > date.fromisoformat(f['end']) + timedelta(days=1)]
    opened = now.astimezone(PACIFIC).date().isoformat() >= JUDGE and len(mature) >= MIN_DAYS
    rows = [score_freeze(f, lines, points, scoring, now, adds, team_games) for f in freezes] if opened else []
    scored = [r for r in rows if r['complete']]
    ready = opened and len(scored) >= MIN_DAYS
    return {'version': VERSION, 'unproven': True, 'judge_date': JUDGE, 'minimum_scored_days': MIN_DAYS, 'bar': BAR,
            'frozen_days': len(freezes), 'mature_days': len(mature), 'scored_days': len(scored) if opened else None,
            'status': 'scored' if ready else 'pending',
            'mean_difference': statistics.mean(r['difference'] for r in scored) if ready else None,
            'total_difference': sum(r['difference'] for r in scored) if ready else None,
            'meets_bar': statistics.mean(r['difference'] for r in scored) >= BAR if ready else None,
            'days': rows if ready else [], 'latest': freezes[-1] if freezes else None}


def text(result):
    lines = [f"{VERSION} · unproven · {result['frozen_days']} frozen days · judge {JUDGE} · minimum {MIN_DAYS} scored days · bar +{BAR}/team game/pick"]
    if result['latest']:
        for arm in ('baseline', 'heat5'):
            lines.append(arm + ': ' + ', '.join(f"{p['name']} ({p[arm]:.2f})" for p in result['latest'][arm]))
    if result['status'] == 'scored':
        lines.append(f"Paired mean {result['mean_difference']:+.2f} across {result['scored_days']} days; bar {'met' if result['meets_bar'] else 'not met'}; promotes nothing.")
        for row in result['days']:
            if row['complete']:
                lines.append(f"  {row['frozen_at'][:10]} {row['difference']:+.2f}/team game/pick")
                for arm in ('baseline', 'heat5'):
                    lines.append('    ' + arm + ': ' + ', '.join(f"{p['name']} {p['realized']:.2f} ({len(p['rival_adds'])} rival adds)" for p in row[arm]))
    else:
        lines.append('Pending; outcomes withheld until judge date and 28 scored days. Overlapping weeks are not independent.')
    return '\n'.join(lines)
