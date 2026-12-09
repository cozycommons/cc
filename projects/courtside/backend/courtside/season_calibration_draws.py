"""Private trial-aligned season forecast draws for offline calibration research.

One gzip file per league forecast origin: a JSON header line, then float64
blocks in header order. Nothing here opens a sealed split, fits a parameter or
reaches a live forecast. Callers keep files outside git; files are mode 600.
"""
import array
import gzip
import hashlib
import json
import math
import os
import statistics
import sys
from pathlib import Path

FORMAT = 'courtside-season-calibration-draws-v1'


def outcome(margin):
    return .5 if margin == 0 else float(margin > 0)


def _sd(values, mean):
    return math.sqrt(math.fsum((x-mean)**2 for x in values)/len(values))


def origin_record(draws, actual, pairs, current, *, league_key, arms):
    """Every future regular-season matchup and team-week for one forecast origin.

    ``draws[arm][week-1][side]`` holds trial-aligned team-week points and
    ``actual[week-1][side]`` the rescored truth or None. Margins are a minus b
    in pairing order. ROS win samples accumulate in the same week/pair order as
    ``season_replay.score_horizon`` so stored values rescore exactly.
    """
    weeks = range(current, len(actual)+1)
    teams = len(actual[0])
    trials = len(draws[arms[0]][current-1][0])
    matchups, team_weeks = [], []
    for week in weeks:
        for a, b in pairs[week]:
            x, y = actual[week-1][a], actual[week-1][b]
            matchups.append({'week': week, 'a': a, 'b': b,
                             'actual_margin': None if x is None or y is None else x-y})
        for side in range(teams):
            truth = actual[week-1][side]
            means = {arm: statistics.mean(draws[arm][week-1][side]) for arm in arms}
            team_weeks.append({'week': week, 'team': side, 'actual': truth, 'mean': means,
                               'sd': {arm: _sd(draws[arm][week-1][side], means[arm]) for arm in arms},
                               'error': {arm: None if truth is None else means[arm]-truth for arm in arms}})
    valid = [True]*teams
    true_wins = [0.]*teams
    for m in matchups:
        if m['actual_margin'] is None:
            valid[m['a']] = valid[m['b']] = False
            continue
        o = outcome(m['actual_margin'])
        true_wins[m['a']] += o
        true_wins[m['b']] += 1-o
    margins, ros_wins = {}, {}
    for arm in arms:
        margins[arm] = [[x-y for x, y in zip(draws[arm][m['week']-1][m['a']], draws[arm][m['week']-1][m['b']])]
                        for m in matchups]
        wins = [[0.]*trials for _ in range(teams)]
        for m, values in zip(matchups, margins[arm]):
            samples = [outcome(d) for d in values]
            wins[m['a']] = [u+v for u, v in zip(wins[m['a']], samples)]
            wins[m['b']] = [u+1-v for u, v in zip(wins[m['b']], samples)]
        ros_wins[arm] = wins
    return {'format': FORMAT, 'league_key': league_key, 'origin': current, 'regular_weeks': len(actual),
            'teams': teams, 'trials': trials, 'arms': list(arms), 'matchups': matchups,
            'team_weeks': team_weeks,
            'ros': [{'team': side, 'valid': valid[side], 'actual_wins': true_wins[side] if valid[side] else None}
                    for side in range(teams)],
            'margins': margins, 'ros_wins': ros_wins}


def _payload(record):
    values = array.array('d')
    for arm in record['arms']:
        for block in record['margins'][arm]:
            values.extend(block)
        for block in record['ros_wins'][arm]:
            values.extend(block)
    if sys.byteorder != 'little':
        values.byteswap()
    return values.tobytes()


def write(path, record):
    """Atomic exclusive creation; an existing file is never replaced."""
    path = Path(path)
    payload = _payload(record)
    header = {k: v for k, v in record.items() if k not in ('margins', 'ros_wins')}
    header.update(byteorder='little', payload_sha256=hashlib.sha256(payload).hexdigest(),
                  payload_doubles=len(payload)//8)
    temporary = path.with_name(f'.{path.name}.{os.getpid()}.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        with os.fdopen(fd, 'wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', compresslevel=6, mtime=0) as stream:
            stream.write(json.dumps(header, sort_keys=True, separators=(',', ':')).encode()+b'\n')
            stream.write(payload)
        with open(temporary, 'rb') as stream:
            os.fsync(stream.fileno())
        os.link(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
    return header['payload_sha256']


def read(path):
    with gzip.open(path, 'rb') as stream:
        header = json.loads(stream.readline())
        payload = stream.read()
    if header.get('format') != FORMAT or header.get('byteorder') != 'little':
        raise ValueError('Unsupported calibration draw file')
    if len(payload) != 8*header['payload_doubles'] or hashlib.sha256(payload).hexdigest() != header['payload_sha256']:
        raise ValueError('Calibration draw payload failed verification')
    values = array.array('d')
    values.frombytes(payload)
    if sys.byteorder != 'little':
        values.byteswap()
    trials, position = header['trials'], 0
    record = {**header, 'margins': {}, 'ros_wins': {}}
    for arm in header['arms']:
        for key, count in (('margins', len(header['matchups'])), ('ros_wins', header['teams'])):
            record[key][arm] = [values[position+i*trials:position+(i+1)*trials].tolist() for i in range(count)]
            position += count*trials
    if position != len(values):
        raise ValueError('Calibration draw payload length mismatch')
    return record


def verified(path):
    try:
        read(path)
    except (OSError, ValueError, EOFError, gzip.BadGzipFile, json.JSONDecodeError):
        return False
    return True


def score(record, arm, stop, *, coverage=False):
    """Rescore one stored arm exactly as ``season_replay.score_horizon``."""
    trials, teams = record['trials'], record['teams']
    errors, briers = [], []
    win_samples = [[0.]*trials for _ in range(teams)]
    true_wins = [0.]*teams
    valid = [True]*teams
    by_week = {}
    for i, m in enumerate(record['matchups']):
        by_week.setdefault(m['week'], []).append(i)
    rows = {(r['week'], r['team']): r for r in record['team_weeks']}
    for week in range(record['origin'], stop+1):
        for side in range(teams):
            row = rows[week, side]
            if row['actual'] is not None:
                errors.append(abs(row['mean'][arm]-row['actual']))
        for i in by_week.get(week, []):
            m = record['matchups'][i]
            a, b = m['a'], m['b']
            if m['actual_margin'] is None:
                valid[a] = valid[b] = False
                continue
            o = outcome(m['actual_margin'])
            samples = [outcome(d) for d in record['margins'][arm][i]]
            briers.append((statistics.mean(samples)-o)**2)
            true_wins[a] += o
            true_wins[b] += 1-o
            win_samples[a] = [u+v for u, v in zip(win_samples[a], samples)]
            win_samples[b] = [u+1-v for u, v in zip(win_samples[b], samples)]
    wins_mae, covered = [], []
    for side in range(teams):
        if not valid[side]:
            continue
        wins_mae.append(abs(statistics.mean(win_samples[side])-true_wins[side]))
        if coverage:
            ordered = sorted(win_samples[side])
            covered.append(float(ordered[int(.1*trials)] <= true_wins[side] <= ordered[min(trials-1, int(.9*trials))]))
    return {'win_brier': [sum(briers), len(briers)], 'expected_wins_mae': [sum(wins_mae), len(wins_mae)],
            'team_week_points_mae': [sum(errors), len(errors)], 'ros_80_coverage': [sum(covered), len(covered)]}


def load_run(directory):
    """Stored origins in league/origin order."""
    paths = sorted(Path(directory).glob('*.draws.gz'),
                   key=lambda p: (p.name.split('-origin-')[0], int(p.name.split('-origin-')[1].split('.')[0])))
    for path in paths:
        yield read(path)
