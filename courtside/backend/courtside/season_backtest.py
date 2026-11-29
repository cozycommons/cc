"""Private actuals-only research. No forecast consumers or writable source database.

The preseason gate failed. A retrospective diagnostic is never promotion evidence.
Empty blocks, projections and retrieval-time player fields are not observations.
"""
import bisect
import collections
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import random
import sqlite3
import statistics
import subprocess
import time
from datetime import date, datetime, timedelta, timezone
from statistics import NormalDist
from zoneinfo import ZoneInfo

LABEL = 'actuals-only held-out diagnostic (after_the_fact); not preseason validation'
SCORING_LABEL = 'current rules; prior-season rules unverified'
ABSENCE_LABEL = 'inferred absence from a complete box score; not DNP or injury evidence'
OPENERS = {2024: '2023-10-24', 2025: '2024-10-22', 2026: '2025-10-21'}
HORIZONS = {'1w': 7, '4w': 28, 'ROS': None}
K_GRID = (0, 5, 10, 20, 50, 100, 200)
WINDOWS = (7, 28, None)
RESAMPLES = 2000
SEED = 71


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def stamp():
    return datetime.now(timezone.utc).isoformat()


def private_dir(path):
    path = Path(path)
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    if path.is_symlink():
        raise ValueError('Private directory must not be a symlink')
    path.chmod(0o700)
    return path


def private_write(path, value):
    """Exclusive creation: neither a fit nor a raw response can be replaced."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(canonical(value) + '\n')
        stream.flush()
        os.fsync(stream.fileno())


def append_event(path, event):
    """Serialized append, including a durable reservation before every held-out look."""
    flags = os.O_RDWR | os.O_CREAT | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, 'a+') as stream:
        os.fchmod(stream.fileno(), 0o600)
        fcntl.flock(stream, fcntl.LOCK_EX)
        stream.seek(0)
        prior = [json.loads(line) for line in stream if line.strip()]
        if event['event'] == 'look_started':
            starts = [r for r in prior if r['event'] == 'look_started']
            event = {**event, 'look_count': len(starts) + 1,
                     'spec_look_count': 1 + sum(r['spec_hash'] == event['spec_hash'] for r in starts)}
        stream.write(canonical(event) + '\n')
        stream.flush()
        os.fsync(stream.fileno())
        return event


def fetch_once(directory, season, account, *, fetcher=None, sleep=time.sleep):
    """Only the two approved missing seasons; a failed attempt is never retried.

    Claim the attempt before decrypting/using any credential in the caller's
    fetcher. Separate invocations and concurrent processes share the same claim.
    """
    if season not in (2024, 2025):
        raise ValueError('Only missing seasons 2024 and 2025 may be fetched')
    directory = private_dir(directory)
    path = directory / f'espn-{season}-player-response.json'
    if path.exists():
        return path, 'cached'
    attempt = directory / f'fetch-{season}.json'
    try:
        private_write(attempt, {'season': season, 'attempted_at': stamp(), 'retry_allowed': False})
    except FileExistsError:
        return None, 'already_attempted'
    try:
        if fetcher is None:
            from .learned_backfill import fetch_players
            fetcher = fetch_players
        from espn.pacing import jittered
        sleep(jittered(40, .5))  # 20–60 seconds, then the existing client's pacing.
        artifact = fetcher(account() if callable(account) else account, season)
        # Keep only the player response, never account/credential dictionaries.
        if artifact.get('season') != season or artifact.get('grade') != 'after_the_fact':
            raise ValueError('Unexpected historical artifact')
        safe = {k: artifact[k] for k in ('source', 'season', 'retrieved_at', 'grade', 'players')}
        private_write(path, safe)
        return path, 'fetched'
    except Exception as error:
        private_write(directory / f'fetch-{season}-failed.json', {'error_type': type(error).__name__})
        return None, 'failed'


def check(passed, reason, **details):
    return {'status': 'pass' if passed else 'insufficient', 'reason': reason, **details}


def calendar_once(directory, season, *, enabled=False, fetcher=None, sleep=time.sleep):
    """T4 exception: one public schedule read only after an anchor check fails."""
    if season not in OPENERS:
        raise ValueError('Unsupported historical calendar')
    directory = private_dir(directory)
    path = directory / f'calendar-{season}.json'
    if path.is_file():
        return json.loads(path.read_bytes())
    if not enabled:
        return None
    try:
        private_write(directory / f'calendar-{season}-attempt.json', {'season': season, 'at': stamp(), 'retry_allowed': False})
    except FileExistsError:
        return None
    try:
        from espn.pacing import jittered
        sleep(jittered(40, .5))
        if fetcher is None:
            import urllib.request
            from espn.espn_client import API_BASE
            from espn.reads import public_json
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args, **kwargs):
                    return None
            payload = public_json(f'{API_BASE}/seasons/{season}?view=proTeamSchedules', timeout=30,
                                  opener=urllib.request.build_opener(NoRedirect()).open)
        else:
            payload = fetcher(season)
        artifact = {'grade': 'after_the_fact', 'retrieved_at': stamp(), 'season': season, 'payload': payload}
        private_write(path, artifact)
        return artifact
    except Exception as error:
        private_write(directory / f'calendar-{season}-failed.json', {'error_type': type(error).__name__})
        return None


def verified_calendar(data, artifact):
    """Fail closed on unexpected public shapes, conflicting IDs or date anchors."""
    found = collections.defaultdict(set)
    def visit(value):
        if isinstance(value, list):
            for item in value:
                visit(item)
        elif isinstance(value, dict):
            if 'id' in value and 'date' in value:
                try:
                    raw = value['date']
                    if isinstance(raw, (int, float)):
                        day = datetime.fromtimestamp(raw / 1000, timezone.utc).astimezone(ZoneInfo('America/New_York')).date()
                    elif len(raw) == 10:
                        day = date.fromisoformat(raw)
                    else:
                        parsed = datetime.fromisoformat(raw.replace('Z', '+00:00'))
                        if parsed.tzinfo is None:
                            raise ValueError('Undated timezone')
                        day = parsed.astimezone(ZoneInfo('America/New_York')).date()
                    found[str(value['id'])].add(day.isoformat())
                except (ValueError, TypeError, OverflowError, OSError):
                    pass
            for item in value.values():
                if isinstance(item, (dict, list)):
                    visit(item)
    if not artifact or artifact.get('season') != data['season'] or artifact.get('grade') != 'after_the_fact':
        return False
    visit(artifact['payload'])
    return bool(data['played']) and all(found[r['game']] == {r['day']} for r in data['played'])


def load_season(path, season, scoring, *, calendar_dir=None, allow_calendar_fetch=False,
                calendar_fetcher=None, sleep=time.sleep, coverage_summaries=None):
    """Build observations exclusively from nonempty source-0 played-game blocks."""
    raw = Path(path).read_bytes()
    artifact = json.loads(raw)
    if (artifact.get('grade') != 'after_the_fact' or artifact.get('season') != season
            or not artifact.get('retrieved_at') or not isinstance(artifact.get('players'), list)):
        raise ValueError('Historical source cannot be certified or relabeled')
    if season not in OPENERS or not scoring:
        raise ValueError('Unsupported season or scoring')
    if any(not math.isfinite(r['points']) for r in scoring):
        raise ValueError('Invalid scoring')
    opener = date.fromisoformat(OPENERS[season])
    played, ambiguous = {}, set()
    slots, duplicates, malformed, missing_scoring = {}, 0, 0, 0
    for player in artifact['players']:
        pid = player['id']
        slots[str(pid)] = sorted(player.get('eligibleSlots', []))
        for block in player.get('stats', []):
            if (block.get('seasonId'), block.get('statSourceId'), block.get('statSplitTypeId')) != (season, 0, 5):
                continue
            stats = block.get('stats') or {}
            # An empty/missing block is not an absence, DNP, injury or team change.
            if not stats or not isinstance(stats.get('42'), (float, int)) or stats['42'] <= 0:
                continue
            try:
                period, team, game = block['scoringPeriodId'], block['proTeamId'], str(block['externalId'])
                minutes = float(stats['28'])
                if type(period) is not int or period < 1 or not team or not game or not math.isfinite(minutes):
                    raise ValueError('Invalid played row')
                complete = all(str(r['stat_id']) in stats and
                               isinstance(stats[str(r['stat_id'])], (int, float)) and
                               math.isfinite(stats[str(r['stat_id'])]) for r in scoring)
                points = sum(stats[str(r['stat_id'])] * r['points'] for r in scoring) if complete else None
                if points is not None and not math.isfinite(points):
                    complete, points = False, None
                missing_scoring += not complete
                row = {'player': pid, 'period': period, 'team': team, 'game': game,
                       'minutes': minutes, 'points': points,
                       'day': (opener + timedelta(days=period - 1)).isoformat()}
            except (KeyError, TypeError, ValueError, OverflowError):
                malformed += 1
                continue
            key = pid, period
            if key in played:
                duplicates += 1
                if played[key] != row:
                    ambiguous.add(key)
            else:
                played[key] = row
    coverage = None
    if coverage_summaries is not None:
        # Explicit opt-in to retained public boxes. No network or fitting here;
        # original fantasy responses remain immutable and win no conflicts.
        from .season_coverage import read_pool, coverage_report
        coverage = coverage_report(read_pool(path, season), coverage_summaries, scoring)
        for imported in coverage['imported_rows']:
            pid, period = imported['player'], imported['period']
            points = imported['points'] if imported['scoring_eligible'] else None
            missing_scoring += imported['scoring_eligible'] and points is None
            row = {'player': pid, 'period': period, 'team': imported['team'], 'game': imported['game'],
                   'minutes': float(imported['minutes']), 'points': points,
                   'day': (opener + timedelta(days=period - 1)).isoformat(),
                   'source': imported['source'], 'retained_source_sha256': imported['retained_source_sha256'],
                   'scoring_basis': SCORING_LABEL, 'completeness_only': imported['completeness_only']}
            key = pid, period
            if key in played:
                duplicates += 1
                if played[key] != row:
                    ambiguous.add(key)
            else:
                played[key] = row
    # Conflicting played rows are not guessed; remember the ambiguous dates for T8.
    rows = sorted((v for k, v in played.items() if k not in ambiguous), key=lambda r: (r['period'], r['player']))
    boxes = collections.defaultdict(list)
    games, team_days = collections.defaultdict(set), collections.defaultdict(set)
    for r in rows:
        boxes[r['team'], r['period'], r['game']].append(r)
        games[r['game']].add((r['team'], r['period']))
        team_days[r['team'], r['period']].add(r['game'])
    complete_boxes = {key for key, players in boxes.items()
                      if len(players) >= 5 and sum(p['minutes'] for p in players) >= 235}
    team_games = collections.defaultdict(list)
    for team, period, game in boxes:
        team_games[team].append((period, game, (team, period, game) in complete_boxes))
    for entries in team_games.values():
        entries.sort()
    valid_games = all(len(entries) == 2 and len({p for _, p in entries}) == 1
                      for entries in games.values())
    counts = {str(team): len(entries) for team, entries in team_games.items()}
    t1 = (bool(games) and valid_games and all(len(g) == 1 for g in team_days.values())
          and len(team_games) == 30 and all(n in (82, 83) for n in counts.values())
          and not ambiguous and not malformed)
    t2 = bool(boxes) and len(complete_boxes) / len(boxes) >= .99
    period_games = collections.Counter(period for entries in games.values() for period in {p for _, p in entries})
    # Independent calendar-shape checks against the approved dated opener anchors.
    feb = [opener + timedelta(days=i) for i in range(250)
           if (opener + timedelta(days=i)).month == 2 and 10 <= (opener + timedelta(days=i)).day <= 23]
    longest = run = 0
    for day in feb:
        run = run + 1 if not period_games[(day - opener).days + 1] else 0
        longest = max(longest, run)
    dates_ok = period_games[1] == 2 and longest >= 4
    # Completeness-only rows can certify box minutes, but cannot become player
    # history, cohort evidence, points, priors, or D1 brackets/role observations.
    observations = [r for r in rows if not r.get('completeness_only', False)]
    usable = [r for r in observations if (r['team'], r['period'], r['game']) in complete_boxes and r['points'] is not None]
    result = {'season': season, 'rows': usable, 'played': observations, 'team_games': dict(team_games),
            'ambiguous': sorted(ambiguous), 'slots': slots, 'opener': OPENERS[season],
            'source': {'path': str(path), 'sha256': hashlib.sha256(raw).hexdigest(),
                       'grade': 'after_the_fact', 'retrieved_at': artifact['retrieved_at']},
            'tests': {
                'T0': check(True, 'After-the-fact source only; preseason gate remains failed.'),
                'T1': check(t1, 'Played-game schedule; require two teams/game and 82–83 games/team.',
                            team_games=counts, conflicting_player_days=len(ambiguous), malformed_rows=malformed,
                            duplicate_played_rows=duplicates),
                'T2': check(t2, 'At least five played rows and 235 minutes/team-game; at least 99% complete.',
                            complete_boxes=len(complete_boxes), boxes=len(boxes)),
                'T3': check(missing_scoring == 0 and bool(rows), SCORING_LABEL,
                            excluded_scoring_rows=missing_scoring),
                'T4': check(dates_ok, 'Approved opener anchor; two opening games and February gap >=4 days.',
                            opener=OPENERS[season], calendar_fallback_requested=False),
            }}
    if coverage is not None:
        result['coverage'] = {key: coverage[key] for key in
                              ('T2', 'supplemental_scoring', 'conflicts', 'missing_games', 'summary_sources')}
        result['coverage']['completeness_only_rows'] = [r for r in rows if r.get('completeness_only', False)]
        result['source']['coverage_sources'] = coverage['summary_sources']
    if not dates_ok and calendar_dir is not None:
        artifact = calendar_once(calendar_dir, season, enabled=allow_calendar_fetch, fetcher=calendar_fetcher, sleep=sleep)
        result['tests']['T4'] = check(verified_calendar(result, artifact),
                                      'Public calendar corroboration of every retained game/date; no guessed reanchoring.',
                                      opener=OPENERS[season], calendar_fallback_requested=allow_calendar_fetch,
                                      calendar_sha256=digest(artifact) if artifact else None)
    return result


def indexed(rows):
    result = collections.defaultdict(list)
    for row in rows:
        result[row['player']].append(row)
    return {pid: sorted(games, key=lambda r: r['period']) for pid, games in result.items()}


def prior_means(prior):
    return {pid: {'mean': statistics.mean(r['points'] for r in rows), 'n': len(rows)}
            for pid, rows in indexed(prior['rows']).items()}


def features(data, prior, cutoff, window=None):
    """No row at/after cutoff, final GP, status or historical eligibility is read."""
    result = {}
    history = indexed([r for r in data['played'] if r['period'] < cutoff])
    for pid, games in indexed(data['rows']).items():
        before = [r for r in games if r['period'] < cutoff]
        if not before or pid not in prior:
            continue  # Comparisons always use the same cohort with an available prior.
        last = history[pid][-1]
        schedule = [p for p, _, complete in data['team_games'].get(last['team'], []) if p < cutoff and complete]
        recent = bool(schedule) and last['period'] >= schedule[max(0, len(schedule) - 14)]
        if not recent and prior[pid]['n'] < 20:
            continue
        tail = [r for r in before if window is None or r['period'] >= cutoff - window]
        # If a short window has no game, use the prior without fabricating a zero.
        result[pid] = {'prior': prior[pid]['mean'], 'trailing': statistics.mean(r['points'] for r in tail) if tail else None,
                       'n': len(tail), 'played_before': len(before), 'team': last['team']}
    return result


def estimate(feature, k):
    if not feature['n']:
        return feature['prior']
    return (k * feature['prior'] + feature['n'] * feature['trailing']) / (k + feature['n'])


def cutoffs(data):
    if not data['rows']:
        return []
    first = date.fromisoformat(data['opener'])
    last = max(r['period'] for r in data['rows'])
    return [p for p in range(1, last + 1) if (first + timedelta(days=p - 1)).weekday() == 0]


def horizon_rows(data, prior, cutoff, horizon, window=None):
    frozen = features(data, prior, cutoff, window)
    end = math.inf if HORIZONS[horizon] is None else cutoff + HORIZONS[horizon]
    groups = indexed(data['rows'])
    observed = indexed(data['played'])
    result, voided = [], 0
    for pid, f in frozen.items():
        outcomes = [r for r in groups[pid] if cutoff <= r['period'] < end]
        ambiguous = any(p == pid and cutoff <= period < end for p, period in data['ambiguous'])
        # Symmetric outcome exclusion, never a feature or a forecast of transactions.
        if ambiguous or any(r['team'] != f['team'] for r in observed[pid] if cutoff <= r['period'] < end):
            voided += 1
            continue
        if not outcomes:
            continue  # Conditional played-game outcomes; never score absence as zero.
        result.append({'player': pid, 'cutoff': cutoff, 'end': cutoff + HORIZONS[horizon] if HORIZONS[horizon] else None,
                       'feature': f, 'actual': statistics.mean(r['points'] for r in outcomes),
                       'games': len(outcomes), 'outcomes': outcomes})
    return result, voided


def cohort_tests(data, prior=None):
    if prior is None:
        groups = indexed(data['rows'])
        cohorts = [sum(sum(r['period'] < t for r in rows) >= 10 for rows in groups.values()) for t in cutoffs(data)]
    else:
        cohorts = [sum(f['played_before'] >= 10 for f in features(data, prior, t).values()) for t in cutoffs(data)]
    enough = sum(n >= 200 for n in cohorts)
    players = sum(len(rows) >= 25 for rows in indexed(data['rows']).values())
    return {'T5': check(enough >= 20, 'At least 200 players with ten prior games at each of 20 cutoffs.', cutoffs=enough),
            'T6': check(players >= 150, 'At least 150 players with 25 played games.', players=players),
            'T8': check(True, 'Only played-team changes and conflicting played rows void both outcomes equally.',
                        ambiguous_days=len(data['ambiguous']))}


def usable(data):
    return all(data['tests'][key]['status'] == 'pass' for key in ('T0', 'T1', 'T2', 'T3', 'T4'))


def quantile(values, q):
    if not values:
        return None
    ordered = sorted(values)
    x = (len(ordered) - 1) * q
    low = int(x)
    return ordered[low] + (ordered[min(low + 1, len(ordered) - 1)] - ordered[low]) * (x - low)


def clustered_ratio(rows, *, resamples=RESAMPLES, week_blocks=True):
    """Rows: (player, cutoff, numerator, denominator). Report both dependencies.

    Resample whole players, and separately moving blocks of four adjacent
    calendar weeks. These are descriptive ranges, not extra independent leagues.
    """
    if not rows or sum(r[3] for r in rows) <= 0:
        return {'estimate': None, 'player_cluster_90': None, 'week_block_90': None}
    result = {'estimate': sum(r[2] for r in rows) / sum(r[3] for r in rows)}
    for mode in (('player_cluster', 'week_block') if week_blocks else ('player_cluster',)):
        groups = collections.defaultdict(lambda: [0., 0.])
        for pid, week, num, den in rows:
            key = pid if mode == 'player_cluster' else week
            groups[key][0] += num
            groups[key][1] += den
        keys = sorted(groups)
        if len(keys) < 2:
            result[mode + '_90'] = None
            continue
        rng, samples = random.Random(SEED), []
        values = [groups[k] for k in keys]
        # Include empty calendar weeks in moving blocks rather than joining gaps.
        if mode == 'week_block':
            values = [groups.get(k, [0., 0.]) for k in range(min(keys), max(keys) + 1, 7)]
        count = len(values)
        for _ in range(resamples):
            if mode == 'player_cluster':
                chosen = [values[rng.randrange(count)] for _ in range(count)]
            else:
                chosen = []
                while len(chosen) < count:
                    start = rng.randrange(max(1, count - 3))
                    chosen.extend(values[start:start + 4])
                chosen = chosen[:count]
            den = sum(v[1] for v in chosen)
            if den:
                samples.append(sum(v[0] for v in chosen) / den)
        result[mode + '_90'] = [quantile(samples, .05), quantile(samples, .95)]
    return result


def prediction_scores(rows, prediction, *, resamples=RESAMPLES):
    errors = [(r['player'], r['cutoff'], prediction(r) - r['actual'], r['games']) for r in rows]
    squared = clustered_ratio([(p, t, e * e * n, n) for p, t, e, n in errors], resamples=resamples)
    rmse = {key: ([math.sqrt(max(0., n)) for n in value] if isinstance(value, list) else
                  math.sqrt(max(0., value)) if value is not None else None) for key, value in squared.items()}
    return {'n_player_cutoffs': len(rows), 'played_games_weight': sum(r[3] for r in errors),
            'mae': clustered_ratio([(p, t, abs(e) * n, n) for p, t, e, n in errors], resamples=resamples),
            'rmse': rmse}


def candidate_rows(data, prior, horizon):
    result, voids = {}, 0
    for window in WINDOWS:
        all_rows = []
        for cutoff in cutoffs(data):
            rows, count = horizon_rows(data, prior, cutoff, horizon, window)
            all_rows.extend(rows)
            if window is None:
                voids += count
        result[window] = all_rows
    return result, voids


def choose(candidates):
    """Selection uses training outcomes only; ties favor the longer/stabler prior."""
    scores = []
    for window, rows in candidates.items():
        total = sum(r['games'] for r in rows)
        if not total:
            continue
        for k in K_GRID:
            loss = sum(abs(estimate(r['feature'], k) - r['actual']) * r['games'] for r in rows) / total
            scores.append((loss, -k, -(window or 10000), k, window))
    if not scores:
        return None
    winner = min(scores)
    return {'k': winner[3], 'window_days': winner[4]}


def fit_noise(residuals):
    groups = indexed(residuals)
    pairs = []
    for values in groups.values():
        if len(values) < 25:
            continue
        mean = statistics.mean(abs(r['mean']) for r in values)
        sd = math.sqrt(statistics.mean(r['residual'] ** 2 for r in values))
        if mean > 0 and sd > 0:
            pairs.append((math.log(max(1., mean)), math.log(sd)))
    if len(pairs) < 150:
        return None
    mx, my = statistics.mean(x for x, _ in pairs), statistics.mean(y for _, y in pairs)
    denom = sum((x - mx) ** 2 for x, _ in pairs)
    if not denom:
        return None
    power = sum((x - mx) * (y - my) for x, y in pairs) / denom
    by_week = collections.defaultdict(list)
    center = statistics.mean(r['residual'] for r in residuals)
    for row in residuals:
        by_week[row['player'], row['cutoff']].append(row['residual'] - center)
    covariance, variance, n = 0., 0., 0
    for errors in by_week.values():
        for i, a in enumerate(errors):
            for b in errors[i + 1:]:
                covariance += a * b
                variance += (a * a + b * b) / 2
                n += 1
    return {'sd_scale': math.exp(my - power * mx), 'sd_power': power,
            'within_player_week_correlation': covariance / variance if variance else None,
            'players': len(pairs), 'pairs': n,
            'basis': 'Strictly pre-cutoff means; conditional on playing; Gaussian residual model.'}


def fit(training_path, prior_path, scoring, **calendar_options):
    """Intentionally accepts no held-out path and rejects other fit/prior seasons."""
    training = load_season(training_path, 2025, scoring, **calendar_options)
    prior_data = load_season(prior_path, 2024, scoring, **calendar_options)
    prior_data['tests'].update(cohort_tests(prior_data))
    prior = prior_means(prior_data)
    tests = cohort_tests(training, prior)
    training['tests'].update(tests)
    enough = usable(training) and usable(prior_data) and tests['T5']['status'] == 'pass'
    params, records = {}, {}
    for horizon in HORIZONS:
        candidates, voided = candidate_rows(training, prior, horizon) if enough else ({}, 0)
        params[horizon] = choose(candidates)
        records[horizon] = {'team_change_horizons_voided': voided, 'status': 'pass' if params[horizon] else 'insufficient'}
    # Online selection for noise/mean-error residuals: only outcomes from weeks
    # fully finished before each prediction cutoff can select its k/window.
    residuals, mean_errors = [], []
    if enough:
        candidates, _ = candidate_rows(training, prior, '1w')
        for cutoff in cutoffs(training):
            prefix = {window: [r for r in rows if r['end'] <= cutoff] for window, rows in candidates.items()}
            selected = choose(prefix)
            if selected is None:
                continue
            rows = [r for r in candidates[selected['window_days']] if r['cutoff'] == cutoff]
            for row in rows:
                mean = estimate(row['feature'], selected['k'])
                mean_errors.append({'player': row['player'], 'cutoff': cutoff,
                                    'error': mean - row['actual'], 'games': row['games']})
                for outcome in row['outcomes']:
                    residuals.append({**outcome, 'cutoff': cutoff, 'mean': mean, 'residual': outcome['points'] - mean})
    noise = fit_noise(residuals) if tests['T6']['status'] == 'pass' else None
    # This is predictive error dispersion, not identified latent player strength.
    uncertainty = statistics.stdev(r['error'] for r in mean_errors) if len(mean_errors) >= 2 and noise else None
    result = {'label': LABEL, 'preseason_gate': 'unverified_stop', 'promotion_eligible': False,
              'scoring_basis': SCORING_LABEL, 'scoring': scoring,
              'form': params, 'noise': noise,
              'mean_error_sd': uncertainty,
              'mean_error_sd_label': 'Online held-back mean errors; includes remaining production noise, not pure latent strength.',
              'conditional_on_playing': True,
              'transfer_to_espn_prior': 'Unsupported transfer assumption; no forecast consumer in PR1.',
              'sources': [prior_data['source'], training['source']], 'horizons': records,
              'tests': {'2024': prior_data['tests'], '2025': training['tests']},
              'noise_online_player_games': len(residuals),
              'insufficient_dependencies': {str(d['season']): [key for key, value in d['tests'].items()
                                                              if value['status'] != 'pass']
                                            for d in (prior_data, training)}}
    return result, training, prior_data


def absence_diagnostic(data, *, resamples=RESAMPLES):
    """D1 only: bracketed box-score absences, never an input to any fit.

    Only played rows can establish a team, a bracket or a role. Unknown boxes
    break spells. The denominator is bracketed team-games meeting the identical
    past-only role condition, including games the player actually played.
    """
    label = {'label': ABSENCE_LABEL, 'feeds_fit_or_default': False,
             'limitation': 'Bracketing excludes season-ending and end-of-season absences; observed spells are a lower bound, not injury durations.',
             'spell_unit': 'consecutive eligible complete team-games (calendar span also reported)'}
    # D1's amendment requires the candidate team's box to pass T2, not a
    # fabricated completion of other boxes. A season-level T2 failure still
    # withholds fits; valid individual boxes can supply this labeled diagnostic.
    if not all(data['tests'][key]['status'] == 'pass' for key in ('T0', 'T1', 'T3', 'T4')):
        return {**label, 'status': 'insufficient', 'per_game_rate': None, 'spell_distribution': None}
    observations, spells = [], []
    calendar = {team: {p: complete for p, _, complete in games} for team, games in data['team_games'].items()}
    days = sorted({p for games in data['team_games'].values() for p, _, _ in games})
    for pid, played in indexed(data['played']).items():
        periods = [r['period'] for r in played]
        ambiguous = {period for p, period in data['ambiguous'] if p == pid}
        by_period = {r['period']: r for r in played}
        spell = []

        def close_spell():
            if spell:
                spells.append({'player': pid, 'cutoff': spell[0], 'games': len(spell),
                               'calendar_days': spell[-1] - spell[0] + 1})
                spell.clear()

        # Only process games of the most recently observed team. Other teams'
        # simultaneous games must not interrupt an otherwise consecutive spell.
        for period in (p for p in days if periods[0] < p < periods[-1]):
            at = bisect.bisect_left(periods, period)
            before = played[:at]
            after_at = bisect.bisect_right(periods, period)
            after = played[after_at:]
            if not before or not after:
                close_spell()
                continue
            team = before[-1]['team']
            complete = calendar.get(team, {}).get(period)
            if complete is None:
                continue  # Team off-day, not an absent game.
            bracket = (after[0]['team'] == team and
                       not any(before[-1]['period'] <= p <= after[0]['period'] for p in ambiguous))
            role = len(before) >= 10 and statistics.mean(r['minutes'] for r in before[-10:]) >= 15
            if not bracket or not role or not complete:
                close_spell()
                continue
            # A played row on a different team is a team change, never absence.
            current = by_period.get(period)
            if current is not None and current['team'] != team:
                close_spell()
                continue
            absent = current is None
            observations.append((pid, period, int(absent), 1))
            if absent:
                spell.append(period)
            else:
                close_spell()
        close_spell()
    if not observations:
        return {**label, 'status': 'insufficient', 'per_game_rate': None, 'spell_distribution': None}
    distribution = {}
    # A distribution over observed spells, separately from the per-game rate.
    for unit in ('games', 'calendar_days'):
        counts = collections.Counter(r[unit] for r in spells)
        distribution[unit] = {'counts': dict(sorted(counts.items())), 'cdf': {
            str(length): clustered_ratio([(r['player'], r['cutoff'], int(r[unit] <= length), 1)
                                           for r in spells], resamples=resamples, week_blocks=False)['player_cluster_90']
            for length in sorted(counts)}}
    return {**label, 'status': 'pass', 'eligible_player_games': len(observations),
            'inferred_absences': sum(r[2] for r in observations), 'spells': len(spells),
            'per_game_rate': clustered_ratio(observations, resamples=resamples, week_blocks=False),
            'spell_distribution': distribution}


def evaluate(data, prior_data, fitted, *, resamples=RESAMPLES):
    """Frozen-fit conditional held-out scores. Never changes the fitted artifact."""
    prior = prior_means(prior_data)
    data['tests'].update(cohort_tests(data, prior))
    result = {'label': LABEL, 'preseason_gate': 'unverified_stop', 'promotion_eligible': False,
              'scoring_basis': SCORING_LABEL, 'conditional_on_playing': True, 'horizons': {}}
    for horizon, config in fitted['form'].items():
        if config is None or not usable(data) or data['tests']['T5']['status'] != 'pass':
            result['horizons'][horizon] = {'status': 'insufficient', 'scores': None}
            continue
        rows = []
        voided = 0
        for cutoff in cutoffs(data):
            part, count = horizon_rows(data, prior, cutoff, horizon, config['window_days'])
            rows.extend(part)
            voided += count
        predictors = {'blend': lambda r: estimate(r['feature'], config['k']),
                      'prior_only': lambda r: r['feature']['prior'],
                      'trailing_only': lambda r: estimate(r['feature'], 0)}
        scores = {name: prediction_scores(rows, predictor, resamples=resamples) for name, predictor in predictors.items()}
        gaps = {}
        for baseline in ('prior_only', 'trailing_only'):
            gaps[baseline] = clustered_ratio([
                (r['player'], r['cutoff'], r['games'] *
                 (abs(predictors['blend'](r) - r['actual']) - abs(predictors[baseline](r) - r['actual'])), r['games'])
                for r in rows], resamples=resamples)
        result['horizons'][horizon] = {'status': 'pass' if rows else 'insufficient', 'scores': scores,
                                       'paired_mae_gap_blend_minus_baseline': gaps,
                                       'team_change_horizons_voided': voided}
    noise = fitted.get('noise')
    calibration = []
    if noise and usable(data) and data['tests']['T6']['status'] == 'pass' and fitted['form']['1w']:
        config = fitted['form']['1w']
        for cutoff in cutoffs(data):
            rows, _ = horizon_rows(data, prior, cutoff, '1w', config['window_days'])
            for row in rows:
                mean = estimate(row['feature'], config['k'])
                sd = max(.01, noise['sd_scale'] * max(1., abs(mean)) ** noise['sd_power'])
                for played in row['outcomes']:
                    z = (played['points'] - mean) / sd
                    calibration.append((row['player'], cutoff, z, sd))
    result['noise'] = {'status': 'pass' if calibration else 'insufficient',
                       'n_games': len(calibration),
                       'gaussian_log_score': clustered_ratio([(p, w, -.5 * math.log(2 * math.pi) - math.log(sd) - .5 * z*z, 1)
                                                               for p, w, z, sd in calibration], resamples=resamples),
                       'coverage_80': clustered_ratio([(p, w, int(abs(z) <= NormalDist().inv_cdf(.9)), 1)
                                                       for p, w, z, _ in calibration], resamples=resamples),
                       'pit_deciles': [sum(i / 10 <= min(1 - 1e-15, NormalDist().cdf(z)) < (i + 1) / 10 for _, _, z, _ in calibration)
                                       for i in range(10)]}
    return result


def eligibility_drift(seasons):
    """Audit only. Historical eligibility must never enter a feature or D1."""
    if not all(year in seasons for year in (2025, 2026)):
        return check(False, 'Retrieval-time eligibility; a source is missing. No model use.')
    a, b = seasons[2025]['slots'], seasons[2026]['slots']
    common = a.keys() & b.keys()
    return check(bool(common), 'Retrieval-time eligibility drift only; not historical positions. No model use.',
                 common_players=len(common), differing=sum(a[p] != b[p] for p in common),
                 current_comparison='Not available in retained historical sources; no extra current-season request.')


def missing_fit(scoring, reason):
    return {'label': LABEL, 'preseason_gate': 'unverified_stop', 'promotion_eligible': False,
            'scoring_basis': SCORING_LABEL, 'scoring': scoring, 'form': {h: None for h in HORIZONS},
            'noise': None, 'mean_error_sd': None, 'reason': reason, 'tests': {}}


def source_metadata():
    """The implementation hash versions each diagnostic, even in a dirty checkout."""
    root = Path(__file__).resolve().parents[2]
    try:
        commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
        dirty = bool(subprocess.check_output(['git', 'status', '--porcelain'], cwd=root, text=True).strip())
    except (OSError, subprocess.CalledProcessError):
        commit, dirty = None, None
    return {'git_commit': commit, 'dirty': dirty,
            'source_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}


def run(*, root=None, out=None, fetch_missing=False, fetcher=None, sleep=time.sleep, resamples=RESAMPLES,
        coverage_summaries=None):
    """One private run. Only stdout-safe status/path summary is returned.

    The source DB is mode=ro/query_only; no SQLiteStore, migrations, collectors,
    live parameter stores or forecast modules are constructed or updated.
    """
    from .learned_backfill import cached_scoring, read_account
    root = Path(root or os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside'))
    research = root / 'research'
    output = Path(out) if out else research / ('season-v2-backtest-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ'))
    # Refuse accidental output in a git checkout (including ignored runtime paths).
    for target in (research, output):
        ancestor = target.resolve()
        while not ancestor.exists():
            ancestor = ancestor.parent
        probe = subprocess.run(['git', '-C', str(ancestor), 'rev-parse', '--is-inside-work-tree'], capture_output=True, text=True)
        if probe.returncode == 0 and probe.stdout.strip() == 'true':
            raise ValueError('Research output must stay outside git')
    private_dir(research)
    inputs = private_dir(research / 'season-v2-inputs')
    output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    output.mkdir(mode=0o700)  # A repeat cannot overwrite a frozen fit or evaluation.
    db = sqlite3.connect(f'file:{root / "courtside.sqlite3"}?mode=ro', uri=True)
    db.execute('PRAGMA query_only=ON')
    sources, paths = {}, {}
    try:
        scoring = cached_scoring(db)
        for year in (2024, 2025, 2026):
            candidates = [inputs / f'espn-{year}-player-response.json',
                          research / 'learned-parameters-2026-11-01' / f'espn-{year}-player-response.json']
            path = next((p for p in candidates if p.is_file()), None)
            status = 'cached' if path else 'missing'
            if path is None and fetch_missing and year in (2024, 2025):
                path, status = fetch_once(inputs, year, lambda: read_account(db, root), fetcher=fetcher, sleep=sleep)
            paths[year], sources[str(year)] = path, {'status': status, 'path': str(path) if path else None}
    finally:
        db.close()
    metadata = source_metadata()
    if coverage_summaries is not None:
        metadata['coverage_implementation_sha256'] = hashlib.sha256(
            Path(__file__).with_name('season_coverage.py').read_bytes()).hexdigest()
    spec_hash = digest({'method': metadata['source_sha256'], 'scoring': scoring,
                        'resamples': resamples, 'grid': K_GRID, 'windows': WINDOWS,
                        'coverage_enabled': coverage_summaries is not None,
                        'coverage_method': metadata.get('coverage_implementation_sha256'),
                        'opener_anchors': OPENERS, 'D1': 'complete/bracketed/no-team-change/last10>=15/diagnostic-only'})
    seasons = {}
    coverage_options = {'coverage_summaries': coverage_summaries} if coverage_summaries is not None else {}
    if paths[2024] and paths[2025]:
        fitted, seasons[2025], seasons[2024] = fit(paths[2025], paths[2024], scoring,
                                                calendar_dir=inputs, allow_calendar_fetch=fetch_missing, sleep=sleep, **coverage_options)
    else:
        fitted = missing_fit(scoring, '2024 prior or 2025 training source missing; dependent estimands insufficient.')
        for year in (2024, 2025):
            if paths[year]:
                seasons[year] = load_season(paths[year], year, scoring, calendar_dir=inputs,
                                             allow_calendar_fetch=fetch_missing, sleep=sleep, **coverage_options)
    fitted.update(metadata, spec_hash=spec_hash, fitted_at=stamp())
    fit_path = output / 'fit-2025.json'
    private_write(fit_path, fitted)  # Freeze and fsync before opening the held-out file.
    fit_sha = hashlib.sha256(fit_path.read_bytes()).hexdigest()
    log = inputs / 'heldout-runs.jsonl'
    heldout = {'label': LABEL, 'status': 'insufficient', 'reason': '2026 source missing.'}
    look = None
    if paths[2026]:
        look = append_event(log, {'event': 'look_started', 'at': stamp(), 'spec_hash': spec_hash,
                                  'fit_sha256': fit_sha, 'output': str(output),
                                  'prior_informal_source_inventory': True,
                                  'count_basis': 'Reserved program evaluation attempts; earlier informal inventory is not counted.'})
        try:
            seasons[2026] = load_season(paths[2026], 2026, scoring, calendar_dir=inputs,
                                         allow_calendar_fetch=fetch_missing, sleep=sleep, **coverage_options)
            heldout = (evaluate(seasons[2026], seasons[2025], fitted, resamples=resamples) if 2025 in seasons else
                       {'label': LABEL, 'status': 'insufficient', 'reason': '2025 prior missing.'})
            append_event(log, {'event': 'look_finished', 'at': stamp(), 'spec_hash': spec_hash,
                               'look_count': look['look_count'], 'fit_sha256': fit_sha})
        except Exception as error:
            append_event(log, {'event': 'look_failed', 'at': stamp(), 'spec_hash': spec_hash,
                               'look_count': look['look_count'], 'error_type': type(error).__name__})
            raise
    # D1 has no path back into fitting, defaults, selection, noise or evaluation.
    d1 = {str(year): absence_diagnostic(data, resamples=resamples) for year, data in seasons.items()}
    private_write(output / 'absence-diagnostic.json', d1)
    private_write(output / 'heldout-2026.json', heldout)
    sufficiency = {'label': LABEL, 'preseason_gate': 'unverified_stop', 'promotion_eligible': False,
                   'seasons': {str(year): data['tests'] for year, data in seasons.items()},
                   'T7': eligibility_drift(seasons), 'sources': sources,
                   'D1': {year: report['status'] for year, report in d1.items()}}
    for year in (2024, 2025, 2026):
        if str(year) not in sufficiency['seasons']:
            sufficiency['seasons'][str(year)] = {f'T{i}': check(False, 'Source missing.') for i in (0, 1, 2, 3, 4, 5, 6, 8)}
        else:
            tests = sufficiency['seasons'][str(year)]
            for key in ('T5', 'T6', 'T8'):
                tests.setdefault(key, check(False, 'Dependent prior or fit missing; no estimate.'))
    private_write(output / 'sufficiency.json', sufficiency)
    manifest = {'label': LABEL, 'scoring_basis': SCORING_LABEL, 'preseason_gate': 'unverified_stop',
                'promotion_eligible': False, 'structural_league_diagnostic': 'deferred; not approved',
                'spec_hash': spec_hash, 'fit_sha256': fit_sha, **metadata,
                'sources': {str(year): data['source'] for year, data in seasons.items()},
                'look': look, 'heldout_log': str(log),
                'limitations': ['Conditional played-game production only; no identified availability or injury durations.',
                                'D1 never fits parameters and excludes terminal absences.',
                                'No verified preseason forecasts; original promotion gate remains blocked.',
                                'No season-v2 shadow or forecast consumer is implemented.']}
    private_write(output / 'manifest.json', manifest)
    return {'output': str(output), 'sufficiency': 'pass' if all(
        test['status'] == 'pass' for data in sufficiency['seasons'].values() for test in data.values()) else 'insufficient',
            'preseason_gate': 'failed', 'fit': 'pass' if fitted['noise'] and all(fitted['form'].values()) else 'insufficient',
            'D1': 'pass' if any(r['status'] == 'pass' for r in d1.values()) else 'insufficient'}
