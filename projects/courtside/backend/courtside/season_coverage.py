"""Offline historical box coverage patch. No fit, evaluation or live consumers.

Original fantasy responses and public summaries are immutable separate sources.
A coverage report is not permission to evaluate the held-out season.
"""
import collections
from decimal import Decimal, InvalidOperation
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import time

from .season_backtest import private_dir, private_write, stamp

SOURCE = 'espn_public_final_summary'
URL = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event='
# Exact box labels, independent of retrieval-time athlete metadata.
LABELS = {0: 'PTS', 1: 'BLK', 2: 'STL', 3: 'AST', 4: 'OREB', 5: 'DREB', 6: 'REB', 11: 'TO'}
PAIRS = {'FG': (13, 14), 'FT': (15, 16), '3PT': (17, 18)}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def number(value):
    if isinstance(value, bool):
        raise ValueError('Boolean statistic')
    result = Decimal(str(value))
    if not result.is_finite():
        raise ValueError('Nonfinite statistic')
    return result


def minutes(value):
    parts = str(value).split(':')
    if len(parts) == 1:
        return number(parts[0])
    if len(parts) == 2 and 0 <= number(parts[1]) < 60:
        return number(parts[0]) + number(parts[1]) / 60
    raise ValueError('Invalid minute representation')


def read_pool(path, season):
    raw = Path(path).read_bytes()
    artifact = json.loads(raw, parse_float=Decimal)
    if (season not in (2024, 2025, 2026) or artifact.get('season') != season
            or artifact.get('grade') != 'after_the_fact' or not artifact.get('retrieved_at')):
        raise ValueError('Unverified retrospective source')
    pool, boxes, conflicts = set(), collections.defaultdict(dict), []
    for p in artifact['players']:
        pid = int(p['id'])
        pool.add(pid)
        for b in p.get('stats', []):
            if (b.get('seasonId'), b.get('statSourceId'), b.get('statSplitTypeId')) != (season, 0, 5):
                continue
            stats = b.get('stats') or {}
            # Empty, missing and explicit GP=0 blocks establish nothing here.
            if not stats or number(stats.get('42', 0)) <= 0:
                continue
            key = str(b['externalId']), int(b['proTeamId'])
            row = {'player': pid, 'period': b['scoringPeriodId'], 'game': key[0], 'team': key[1],
                   'minutes': minutes(stats['28']), 'stats': {str(k): number(v) for k, v in stats.items()}}
            if pid in boxes[key]:
                conflicts.append({'kind': 'duplicate_retained_row', 'game': key[0], 'team': key[1], 'player': pid})
            else:
                boxes[key][pid] = row
    return {'season': season, 'pool': pool, 'boxes': dict(boxes), 'conflicts': conflicts,
            'source': {'path': str(path), 'sha256': sha(raw), 'retrieved_at': artifact['retrieved_at'],
                       'grade': 'after_the_fact', 'source': artifact.get('source')}}


def complete(rows):
    return len(rows) >= 5 and sum(r['minutes'] for r in rows.values()) >= 235


def affected(data):
    return sorted({game for (game, _), rows in data['boxes'].items() if not complete(rows)})


def parse_summary(payload, game, teams, *, unresolved=None):
    """Parse explicit box rows; zero-minute rows only corroborate retained GP>0."""
    unresolved = [] if unresolved is None else unresolved
    header = payload.get('header', {})
    comps = header.get('competitions', [])
    if (str(header.get('id')) != game or len(comps) != 1 or str(comps[0].get('id')) != game
            or comps[0].get('status', {}).get('type', {}).get('completed') is not True):
        raise ValueError('Game identity or final status mismatch')
    entries = payload.get('boxscore', {}).get('players', [])
    if len(entries) != 2 or {int(t['team']['id']) for t in entries} != set(teams):
        raise ValueError('Summary team identities mismatch')
    result = {}
    seen = set()
    for team in entries:
        tid, rows = int(team['team']['id']), {}
        for group in team.get('statistics', []):
            labels = group.get('labels', [])
            if len(labels) != len(set(labels)):
                raise ValueError('Duplicate stat label')
            for athlete in group.get('athletes', []):
                if athlete.get('didNotPlay') is True:
                    continue
                values = athlete.get('stats', [])
                pid = int(athlete['athlete']['id'])
                if len(values) != len(labels) or 'MIN' not in labels or not values:
                    unresolved.append({'game': game, 'team': tid, 'player': pid, 'kind': 'unknown_minutes'})
                    continue
                raw = dict(zip(labels, values))
                try:
                    mins = minutes(raw['MIN'])
                except (ValueError, InvalidOperation):
                    unresolved.append({'game': game, 'team': tid, 'player': pid, 'kind': 'unknown_minutes'})
                    continue
                if mins < 0:
                    raise ValueError('Negative played minutes')
                pid = int(athlete['athlete']['id'])
                if pid in seen:
                    raise ValueError('Duplicate summary athlete')
                seen.add(pid)
                stats = {'28': mins, '42': Decimal(1)}
                for sid, label in LABELS.items():
                    if label in raw:
                        try:
                            stats[str(sid)] = number(raw[label])
                        except (ValueError, InvalidOperation):
                            pass  # Missing/unreadable scoring stays unknown.
                for label, ids in PAIRS.items():
                    try:
                        values = [number(v) for v in raw[label].split('-')]
                        if len(values) == 2:
                            stats.update(zip(map(str, ids), values))
                    except (KeyError, AttributeError, ValueError, InvalidOperation):
                        pass
                rows[pid] = {'player': pid, 'game': game, 'team': tid, 'minutes': mins, 'stats': stats}
        result[tid] = rows
    return result


def outside_git(path):
    ancestor = Path(path).resolve()
    while not ancestor.exists():
        ancestor = ancestor.parent
    probe = subprocess.run(['git', '-C', str(ancestor), 'rev-parse', '--is-inside-work-tree'], capture_output=True, text=True)
    if probe.returncode == 0 and probe.stdout.strip() == 'true':
        raise ValueError('Coverage output must stay outside git')


def fetch_summary_once(directory, data, game, *, sleep=time.sleep, transport=None):
    """One public GET for an originally affected 2025/2026 game, never a retry.

    Not wired to any CLI, job or collector. The caller must have acquisition
    approval, including the two-game pilot gate before remaining-game reads.
    A durable claim survives failure, interruption and concurrent callers.
    """
    game = str(game)
    if data['season'] not in (2025, 2026) or game not in affected(data) or not game.isdigit():
        raise ValueError('Outside approved summary scope')
    outside_git(directory)
    directory = private_dir(directory)
    stem = f'{data["season"]}-{game}'
    path = directory / f'summary-{stem}.json'
    if path.is_file():
        cached_summary(directory, data, game)  # Never accept unverified cache silently.
        return path, 'cached'
    claim = {'season': data['season'], 'game': game, 'url': URL + game, 'at': stamp(),
             'source_sha256': data['source']['sha256'], 'retry_allowed': False}
    try:
        private_write(directory / f'claim-{stem}.json', claim)
    except FileExistsError:
        return None, 'already_attempted'
    dfd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)
    try:
        from espn.pacing import jittered
        sleep(jittered(40, .5))
        if transport is None:
            import urllib.request
            from espn.reads import public_bytes
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args, **kwargs):
                    return None
            raw = public_bytes(URL + game, timeout=30,
                               opener=urllib.request.build_opener(NoRedirect()).open)
        else:
            raw = transport(URL + game)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        private_write(directory / f'provenance-{stem}.json',
                      {**claim, 'retrieved_at': stamp(), 'summary_sha256': sha(raw), 'grade': 'after_the_fact'})
        return path, 'fetched'
    except Exception as error:
        private_write(directory / f'failure-{stem}.json', {'error_type': type(error).__name__, 'at': stamp()})
        return None, 'failed'


def cached_summary(directory, data, game):
    """Only a retained, claimed response for an originally affected game is allowed."""
    if data['season'] not in (2025, 2026) or game not in affected(data):
        raise ValueError('Outside approved summary scope')
    stem = f'{data["season"]}-{game}'
    path = Path(directory) / f'summary-{stem}.json'
    if not path.is_file():
        return None
    raw = path.read_bytes()
    meta = json.loads((Path(directory) / f'provenance-{stem}.json').read_bytes())
    claim = json.loads((Path(directory) / f'claim-{stem}.json').read_bytes())
    if (meta.get('summary_sha256') != sha(raw) or meta.get('source_sha256') != data['source']['sha256']
            or meta.get('season') != data['season'] or str(meta.get('game')) != game
            or meta.get('grade') != 'after_the_fact' or not meta.get('retrieved_at')
            or meta.get('url') != URL + game or claim.get('retry_allowed') is not False
            or any(claim.get(k) != meta.get(k) for k in ('season', 'game', 'url', 'source_sha256', 'at'))):
        raise ValueError('Summary provenance mismatch')
    return raw, {'source': SOURCE, 'sha256': sha(raw), 'path': str(path), 'game': game,
                 'retrieved_at': meta['retrieved_at'], 'grade': 'after_the_fact', 'url': URL + game}


def coverage_report(data, directory, scoring):
    """Import into an isolated report overlay; never overwrite a retained row.

    Every overlap and stat comparison is retained. One conflict quarantines the
    whole game. Scoring eligibility requires every current rule on every summary
    row AND exact equality on every overlapping retained played athlete.
    """
    rules = {str(r['stat_id']): number(r['points']) for r in scoring}
    if not rules or len(rules) != len(scoring):
        raise ValueError('Explicit unique scoring rules required')
    boxes = {key: dict(rows) for key, rows in data['boxes'].items()}
    conflicts, overlaps, additions, sources, missing = list(data['conflicts']), [], [], [], []
    scoring_checks, unresolved = [], []
    for game in affected(data):
        cached = cached_summary(directory, data, game)
        if cached is None:
            missing.append(game)
            continue
        raw, source = cached
        sources.append(source)
        if any(r['game'] == game for r in data['conflicts']):
            continue
        teams = {t for g, t in boxes if g == game}
        try:
            summary = parse_summary(json.loads(raw, parse_float=Decimal), game, teams, unresolved=unresolved)
        except (ValueError, KeyError, TypeError, InvalidOperation):
            conflicts.append({'kind': 'invalid_summary', 'game': game})
            continue
        game_conflicts, pending = [], []
        for team, rows in summary.items():
            retained = boxes[game, team]
            if not complete(rows):
                game_conflicts.append({'kind': 'summary_incomplete', 'game': game, 'team': team,
                                       'players': len(rows), 'minutes': str(sum(r['minutes'] for r in rows.values()))})
            periods = {r['period'] for r in retained.values()}
            if len(periods) != 1:
                game_conflicts.append({'kind': 'period_conflict', 'game': game, 'team': team})
                continue
            for pid, row in retained.items():
                other = rows.get(pid)
                mismatch = other is None or row['minutes'] != other['minutes']
                differences = [sid for sid in rules if other is None or sid not in other['stats']
                               or sid not in row['stats'] or row['stats'][sid] != other['stats'][sid]]
                overlaps.append({'game': game, 'team': team, 'player': pid,
                                 'summary_present': other is not None,
                                 'minutes_match': not mismatch, 'scoring_mismatch_stat_ids': differences,
                                 'scoring_differences': {sid: {'retained': str(row['stats'].get(sid)),
                                     'summary': str(other['stats'].get(sid)) if other else None} for sid in differences}})
                if mismatch:
                    game_conflicts.append({'kind': 'played_minutes_conflict', 'game': game, 'team': team, 'player': pid,
                                           'retained_minutes': str(row['minutes']),
                                           'summary_minutes': str(other['minutes']) if other else None})
                # Stat disagreements are preserved; neither source wins silently.
                unequal = [sid for sid in rules if other is not None and sid in other['stats']
                           and sid in row['stats'] and row['stats'][sid] != other['stats'][sid]]
                if unequal:
                    game_conflicts.append({'kind': 'scoring_conflict', 'game': game, 'team': team,
                                           'player': pid, 'stat_ids': unequal})
            for pid, row in rows.items():
                scoring_checks.append({'game': game, 'team': team, 'player': pid,
                                       'missing_stat_ids': sorted(set(rules) - row['stats'].keys())})
                if pid in retained:
                    continue
                if pid in data['pool']:
                    game_conflicts.append({'kind': 'pool_player_missing_daily', 'game': game, 'team': team, 'player': pid})
                    continue
                if row['minutes'] == 0:
                    continue  # No GP is inferred for a new zero-minute summary athlete.
                pending.append({**row, 'period': next(iter(periods)), 'source': source,
                                'retained_source_sha256': data['source']['sha256']})
        conflicts.extend(game_conflicts)
        if game_conflicts:
            continue
        for row in pending:
            boxes[game, row['team']][row['player']] = row
            additions.append(row)
    by_player_day = collections.defaultdict(list)
    for row in additions:
        by_player_day[row['player'], row['period']].append(row)
    quarantined = set()
    for (pid, period), candidates in by_player_day.items():
        if len(candidates) > 1:
            games = sorted({r['game'] for r in candidates})
            quarantined.update(games)
            conflicts.append({'kind': 'conflicting_summary_player_day', 'player': pid,
                              'period': period, 'games': games})
    if quarantined:
        for row in additions:
            if row['game'] in quarantined:
                del boxes[row['game'], row['team']][row['player']]
        additions = [r for r in additions if r['game'] not in quarantined]
    # The all-stat mapping gate applies globally, including to earlier rows when
    # a later cached game exposes a missing mapping or overlap disagreement.
    mapping_pass = (bool(scoring_checks) and not any(r['missing_stat_ids'] for r in scoring_checks)
                    and not any(r['scoring_mismatch_stat_ids'] for r in overlaps))
    imported = []
    for row in additions:
        eligible = mapping_pass and all(sid in row['stats'] for sid in rules)
        points = float(sum(row['stats'][sid] * weight for sid, weight in rules.items())) if eligible else None
        eligible = eligible and math.isfinite(points)
        imported.append({**row, 'minutes': str(row['minutes']),
                         'stats': {sid: str(value) for sid, value in row['stats'].items()},
                         'points': points if eligible else None,
                         'scoring_basis': 'current rules; prior-season rules unverified',
                         'scoring_eligible': eligible, 'completeness_only': not eligible})
    retained_missing = sum(not all(sid in r['stats'] for sid in rules)
                           for rows in data['boxes'].values() for r in rows.values())
    eligible_missing = sum(r['scoring_eligible'] and
                           (r['points'] is None or not all(sid in r['stats'] for sid in rules)) for r in imported)
    t3_pass = retained_missing == 0 and eligible_missing == 0 and bool(boxes)
    mapping_reasons = []
    if not sources:
        mapping_reasons.append('No supplemental summary sources; no supplemental scoring needed.')
    else:
        if not scoring_checks:
            mapping_reasons.append('No summary played rows could be verified.')
        if any(r['missing_stat_ids'] for r in scoring_checks):
            mapping_reasons.append('At least one summary row lacks a current scoring stat.')
        if any(r['scoring_mismatch_stat_ids'] for r in overlaps):
            mapping_reasons.append('At least one retained overlap lacks exact current-stat verification.')
        if mapping_pass:
            mapping_reasons.append('Every current scoring stat is present and exact on every retained overlap.')
    before, after = sum(complete(r) for r in data['boxes'].values()), sum(complete(r) for r in boxes.values())
    count = len(boxes)
    return {'season': data['season'], 'retained_source': data['source'], 'summary_sources': sources,
            'T2': {'threshold': '>=5 played rows AND >=235 minutes; season >=99%', 'boxes': count,
                   'before_complete': before, 'before_incomplete': count - before,
                   'complete': after, 'incomplete': count - after,
                   'status': 'pass' if count and Decimal(after) / count >= Decimal('.99') else 'insufficient'},
            'T3': {'status': 'pass' if t3_pass else 'insufficient',
                   'excluded_retained_scoring_rows': retained_missing,
                   'excluded_eligible_import_scoring_rows': eligible_missing,
                   'basis': 'Exact current-rule stats for raw and scoring-eligible imported rows; completeness-only excluded.'},
            'supplemental_scoring': {'status': 'pass' if not sources or mapping_pass else 'insufficient',
                   'reasons': mapping_reasons,
                   'basis': 'Every current scoring stat present; exact overlap equality; no tolerance.',
                   'stat_ids': sorted(rules), 'summary_row_checks': scoring_checks,
                   'completeness_only_rows': sum(r['completeness_only'] for r in imported)},
            'unresolved_summary_rows': unresolved,
            'missing_games': missing, 'overlaps': overlaps, 'conflicts': conflicts, 'imported_rows': imported,
            'preseason_gate': 'unverified_stop', 'promotion_eligible': False,
            'use': 'Private coverage overlay only; no fit/evaluation or live consumer.'}


def report(*, summaries, out, root=None):
    """Offline CLI path: cached scoring read-only, private exclusive output only."""
    from .learned_backfill import cached_scoring
    root = Path(root or os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
    output = Path(out)
    outside_git(output)
    if output.exists():
        raise FileExistsError('Coverage output already exists')
    with sqlite3.connect(f'file:{root / "courtside.sqlite3"}?mode=ro', uri=True) as db:
        db.execute('PRAGMA query_only=ON')
        scoring = cached_scoring(db)
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    output.mkdir(mode=0o700)
    results = {}
    for year in (2024, 2025, 2026):
        folder = 'learned-parameters-2026-11-01' if year == 2026 else 'season-v2-inputs'
        data = read_pool(root / 'research' / folder / f'espn-{year}-player-response.json', year)
        result = coverage_report(data, summaries, scoring)
        private_write(output / f'coverage-{year}.json', result)
        results[str(year)] = {k: result[k] for k in ('T2', 'T3', 'supplemental_scoring')}
        results[str(year)]['conflicts'] = len(result['conflicts'])
        results[str(year)]['imported_rows'] = len(result['imported_rows'])
    private_write(output / 'manifest.json', {'created_at': stamp(), 'preseason_gate': 'unverified_stop',
                                           'promotion_eligible': False, 'fits_or_evaluations': 0,
                                           'scoring': scoring, 'seasons': results})
    return {'output': str(output), 'preseason_gate': 'unverified_stop', 'fit_or_evaluation': 'not_run'}
