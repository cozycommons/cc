"""Private League display assembled from the season and matchup captures."""
import json
from math import isfinite
from statistics import mean


def point(value):
    return value if isinstance(value, (int, float)) and isfinite(value) else None


def records(teams):
    rows = []
    for team in teams:
        record = team['record']
        wins, losses, ties = (record.get(k, 0) for k in ('wins', 'losses', 'ties'))
        rows.append({'id': team['id'], 'name': team['name'], 'record': [wins, losses, ties],
                     'win_pct': (wins + ties / 2) / max(1, wins + losses + ties),
                     'pf': point(record.get('pointsFor')), 'pa': point(record.get('pointsAgainst'))})
    return sorted(rows, key=lambda r: (-r['win_pct'], -(r['pf'] or 0), r['id']))


def capture(payload, our_team, as_of):
    """Standings from the ESPN league read Radar already makes."""
    teams = payload.get('teams') or []
    schedule = (payload.get('settings') or {}).get('scheduleSettings') or {}
    rules = {'regular': schedule.get('matchupPeriodCount'), 'playoffs': schedule.get('playoffTeamCount'),
             'round_length': schedule.get('playoffMatchupPeriodLength')}
    if not teams or not all(type(value) is int and value > 0 for value in rules.values()):
        return None
    rows = []
    for team in teams:
        overall = (team.get('record') or {}).get('overall') or {}
        if not all(type(overall.get(key)) is int for key in ('wins', 'losses')):
            return None
        rows.append({'id': team['id'], 'name': team.get('name') or f"Team {team['id']}", 'record': overall})
    return {**rules, 'teams': records(rows), 'our_team_id': our_team, 'as_of': as_of}


def weekly_scores(evidence, team_ids, ours, opponents, completed):
    scores = {}
    for tid in team_ids:
        for row in evidence.get(str(tid), ()):
            week, score = row['matchup_id'], point(row.get('actual'))
            if 1 <= week <= completed and score is not None:
                scores.setdefault(week, {})[tid] = score
    weeks = []
    for week, totals in sorted(scores.items()):
        if len(totals) != len(team_ids) or len(team_ids) < 2 or ours not in totals:
            continue
        rivals = opponents.get(week, set())
        against = totals.get(next(iter(rivals))) if len(rivals) == 1 else None
        own = totals[ours]
        others = [v for tid, v in totals.items() if tid != ours]
        wins, ties = sum(own > v for v in others), sum(own == v for v in others)
        weeks.append({'week': week, 'pf': own, 'pa': against, 'average': round(mean(totals.values()), 1),
                      'all_play': [wins, len(others) - wins - ties, ties]})
    return weeks


def report(store, season):
    account = store.db.execute('SELECT id, season FROM accounts').fetchall()
    if len(account) != 1 or account[0][1] != season.get('season'):
        return None
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='season_replays'").fetchone():
        return None
    aid, year = account[0]
    row = store.db.execute(
        "SELECT json_extract(payload,'$.teams'), json_extract(payload,'$.rules'), captured_at "
        "FROM season_replays WHERE account_id=? AND season=? ORDER BY captured_at DESC LIMIT 1",
        (aid, year)).fetchone()
    if not row:
        return None
    teams, rules = map(json.loads, row[:2])
    ours = season.get('our_team_id')
    completed = min(season['matchup_id'] - 1, rules['regular'])
    opponents = {}
    # Score captures identify the pairing. Completed totals themselves come from season evidence.
    for week, home, away in store.db.execute(
        'SELECT DISTINCT matchup_id, home_id, away_id FROM simulation_league_captures '
        'WHERE account_id=? AND season=? AND matchup_id<=? AND (home_id=? OR away_id=?)',
        (aid, year, completed, ours, ours)):
        opponents.setdefault(week, set()).add(away if home == ours else home)
    return {'teams': records(teams), 'as_of': row[2], 'regular': rules['regular'], 'playoffs': rules['playoffs'],
            'round_length': rules['length'], 'our_team_id': ours,
            'weeks': weekly_scores(season.get('form_evidence') or {}, [t['id'] for t in teams], ours,
                                   opponents, completed)}
