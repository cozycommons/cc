"""Bounded private shadow child, awaited after the season-v1 commit.

The season job stays alive until the child completes or is killed at its wall
budget. Fitted values use private mode-600 files and never cross stdout.
"""
import copy
import json
import logging
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time

from . import forecast_model as assumptions
from .jobs import failure_reason


def failure(error):
    # Subprocess exception text contains the command; keep only its outcome.
    if isinstance(error, subprocess.TimeoutExpired):
        message = 'Season-v2 worker exceeded its wall-clock budget'
    elif isinstance(error, subprocess.CalledProcessError):
        message = f'Season-v2 worker exited with status {error.returncode}'
    else:
        return {'season_v2_failure': type(error).__name__, 'season_v2_failure_message': failure_reason(error)}
    return {'season_v2_failure': type(error).__name__,
            'season_v2_failure_message': f'{type(error).__name__}: {message}'}


def calculate(job, destination):
    from . import season_v2
    result = {'season_v2': None}
    try:
        result['season_v2'] = season_v2.forecast(job['inputs'], job['result'], job['fixed'])
        result['season_v2_sources'] = result['season_v2']['parameters']['sources']
    except Exception as error:
        result.update(failure(error))
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    with os.fdopen(os.open(destination, flags, 0o600), 'w') as stream:
        json.dump(result, stream, allow_nan=False, separators=(',', ':'))


def _complete(path, account, evidence, inputs, result, fixed, *, busy_timeout):
    from .saved_evidence import append
    output = {'season_v2': None}
    try:
        started = time.monotonic()
        with tempfile.TemporaryDirectory(prefix='.season-v2-', dir=Path(path).parent) as directory:
            destination = Path(directory)/'shadow.json'
            job = {'inputs': inputs, 'result': result, 'fixed': fixed}
            # The child must import this same backend, not whichever copy is installed.
            backend = str(Path(__file__).resolve().parents[1])
            env = {**os.environ, 'PYTHONPATH': os.pathsep.join(p for p in (backend, os.environ.get('PYTHONPATH')) if p)}
            subprocess.run([sys.executable, '-m', 'courtside.season_v2_worker', str(destination)], env=env,
                           input=json.dumps(job, allow_nan=False).encode(), stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, check=True, timeout=assumptions.SEASON_V2_WALL_SECONDS)
            output = json.loads(destination.read_bytes())
            if time.monotonic()-started > assumptions.SEASON_V2_WALL_SECONDS:
                raise TimeoutError()
    except Exception as error:
        output = {'season_v2': None, **failure(error)}
    if output.get('season_v2_failure'):
        logging.getLogger(__name__).warning('Season-v2 unavailable: %s', output.get('season_v2_failure_message') or output['season_v2_failure'])
    evidence.update(output)
    # This row also carries season-v1 inputs: retain the configured busy wait.
    # Let an archive failure reach run_committed's one parent-connection fallback.
    db = sqlite3.connect(Path(path).resolve().as_uri()+'?mode=rw', uri=True, timeout=busy_timeout)
    try:
        append(db, 'season_replays', account, result['captured_at'], result['scoring_date'],
               result['matchup_id'], evidence, wait_for_lock=True)
    finally:
        db.close()


def run_committed(store, account, evidence, inputs, result, fixed):
    """Wait for the bounded child. The caller has already committed season-v1."""
    from .saved_evidence import append
    account = {key: account[key] for key in ('id', 'season')}
    if store.path == ':memory:':
        evidence.update(season_v2=None, season_v2_failure='InMemoryShadowUnavailable')
        append(store.db, 'season_replays', account, result['captured_at'], result['scoring_date'], result['matchup_id'], evidence)
        return
    if store.db.execute('SELECT 1 FROM season_replays WHERE account_id=? AND season=? AND captured_at=?',
                        (account['id'], account['season'], result['captured_at'])).fetchone():
        return
    evidence, inputs = copy.deepcopy(evidence), copy.deepcopy(inputs)
    result = {key: copy.deepcopy(result[key]) for key in ('matchup_id', 'calendar', 'scoring_date', 'captured_at', 'trials', 'seed', 'roster_version')}
    busy_timeout = max(30, store.db.execute('PRAGMA busy_timeout').fetchone()[0]/1000)
    try:
        _complete(store.path, account, evidence, inputs, result, list(fixed), busy_timeout=busy_timeout)
    except Exception as error:
        evidence.update(season_v2=None, **failure(error))
        logging.getLogger(__name__).warning('Season replay retry: %s', type(error).__name__)
        try:
            append(store.db, 'season_replays', account, result['captured_at'], result['scoring_date'],
                   result['matchup_id'], evidence, wait_for_lock=True)
        except Exception as fallback_error:
            logging.getLogger(__name__).warning('Season replay unavailable: %s', type(fallback_error).__name__)


if __name__ == '__main__':
    calculate(json.load(sys.stdin), sys.argv[1])
