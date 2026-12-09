"""Private replay archive and read-only matchup scoring. Never contacts ESPN."""
import json
import math
import os
import random
import sqlite3
from pathlib import Path
from statistics import NormalDist


CALIBRATION_MATCHUPS = 60


def init_replays(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS simulation_replays (
            account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
            captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,matchup_id,captured_at));
        CREATE TABLE IF NOT EXISTS simulation_outcomes (
            account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
            home_id INTEGER NOT NULL, away_id INTEGER NOT NULL, scores TEXT NOT NULL,
            observed_at TEXT NOT NULL,
            PRIMARY KEY(account_id,season,matchup_id,home_id));
        CREATE TABLE IF NOT EXISTS simulation_league_replays (
            account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
            home_id INTEGER NOT NULL, away_id INTEGER NOT NULL, scoring_date TEXT NOT NULL,
            captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,matchup_id,home_id,scoring_date));
    ''')


def archive(db, account_id, result):
    """Append inputs even when rounded chance/totals have not moved."""
    if result.get('version') != 'scenario-v2':
        return
    inputs = {k: result[k] for k in ('version', 'captured_at', 'date', 'through', 'team_ids',
              'scores', 'days', 'inputs', 'shrink', 'trials', 'seed', 'cv', 'bias')}
    if 'spread_shadow' in result:
        inputs['spread_shadow'] = result['spread_shadow']
    # matchup v2.2 replays its streams and spread; v2 is frozen beside it (docs/forecast-v2.md#matchup-v22).
    for key in ('forecast_version', 'streams', 'spread', 'shadow', 'shadow_v24', 'stream_fit', 'live_rotation'):
        if key in result:
            inputs[key] = result[key]
    from .learned import version as parameter_version
    from .forecast_model import availability_version
    inputs['availability_version'] = availability_version()
    inputs['parameter_version'] = parameter_version()
    from .learned import CURRENT
    if (CURRENT.get() or {}).get('cluster_factors') is not None:
        inputs['cluster_factors'] = CURRENT.get()['cluster_factors']
    inputs['matchup_start'] = result.get('matchup_start')
    with db:
        db.execute('INSERT OR IGNORE INTO simulation_replays VALUES(?,?,?,?,?)',
                   (account_id, result['season'], result['matchup_id'], result['captured_at'], json.dumps(inputs)))


def archive_league(db, account_id, result, replays):
    """First v2 forecast per pairing and scoring day; later captures add no new matchup."""
    with db:
        for row in replays:
            from .learned import version as parameter_version
            from .forecast_model import availability_version
            row = {**row, 'parameter_version': parameter_version(), 'availability_version': availability_version()}
            db.execute('INSERT OR IGNORE INTO simulation_league_replays VALUES(?,?,?,?,?,?,?,?)',
                       (account_id, result['season'], result['matchup_id'], *row['team_ids'],
                        row['date'], row['captured_at'], json.dumps(row)))


def record_outcomes(db, account_id, payload, captured_at):
    """Save finished matchup totals from an already-fetched league response.

    ESPN's matchupPeriods lists matchup ids, not scoring days, so only the current
    matchup id marks completion. Current and future rows are removed, not trusted,
    and a finished week replaces anything recorded while it was still running.
    """
    current = payload['status']['currentMatchupPeriod']
    with db:
        db.execute('DELETE FROM simulation_outcomes WHERE account_id=? AND season=? AND matchup_id>=?',
                   (account_id, payload['seasonId'], current))
        for match in payload.get('schedule', []):
            if match['matchupPeriodId'] >= current:
                continue
            sides = [match.get(s) or {} for s in ('home', 'away')]
            scores = [s.get('totalPoints') for s in sides]
            if not all('teamId' in s for s in sides) or not all(isinstance(v, (int, float)) and math.isfinite(v) for v in scores):
                continue
            db.execute('INSERT OR REPLACE INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)',
                (account_id, payload['seasonId'], match['matchupPeriodId'], sides[0]['teamId'],
                 sides[1]['teamId'], json.dumps(scores), captured_at))


def normal_baseline(row):
    """Independent normal at the frozen projected margin; no skew or DNP mixture."""
    expected = list(row['scores'])
    variance = 0
    for day in row['days']:
        for side, players in enumerate(day['players']):
            for p in players:
                mean = p['mean'] * p['p_play']
                expected[side] += mean
                variance += max(2, .5*mean)**2
    margin = expected[0]-expected[1]
    return NormalDist().cdf(margin/math.sqrt(variance)) if variance else float(margin > 0)


def _metrics(pairs):
    if not pairs:
        return {'brier': None, 'log_loss': None}
    return {'brier': sum((p-y)**2 for p, y in pairs)/len(pairs),
            'log_loss': -sum(y*math.log(max(1e-6, min(1-1e-6, p))) +
                            (1-y)*math.log(max(1e-6, min(1-1e-6, 1-p))) for p, y in pairs)/len(pairs)}


def _calibration(pairs):
    """Favorite's forecast against how often favorites actually won."""
    bins = []
    for low, high in ((.5, .6), (.6, .7), (.7, .8), (.8, 1.01)):
        rows = [(max(p, 1-p), y if p >= .5 else 1-y) for p, y in pairs if low <= max(p, 1-p) < high]
        bins.append({'band': f'{round(low*100)}-{min(100, round(high*100))}', 'n': len(rows),
                     'forecast': sum(p for p, _ in rows)/len(rows) if rows else None,
                     'won': sum(y for _, y in rows)/len(rows) if rows else None})
    return bins


def _paired_gap(rows):
    """v2 minus v1 Brier on the same matchups; negative favors v2. Teams repeat, so the 90% range is rough."""
    gaps = [(model-y)**2-(public-y)**2 for model, public, y in rows]
    if len(gaps) < 2:
        return None
    rng = random.Random(71)
    means = sorted(sum(rng.choices(gaps, k=len(gaps)))/len(gaps) for _ in range(2000))
    return {'n': len(gaps), 'brier_gap': sum(gaps)/len(gaps), 'range_90': [means[100], means[1899]]}


def _forecasts(db, tables):
    """Each row oldest first; a league replay wins a tie because it carries the v1 forecast."""
    rows = []
    if 'simulation_league_replays' in tables:
        rows += [(stamp, 0, aid, season, matchup, json.loads(raw)) for aid, season, matchup, _, _, _, stamp, raw in
                 db.execute('SELECT * FROM simulation_league_replays')]
    if 'simulation_replays' in tables:
        rows += [(stamp, 1, aid, season, matchup, json.loads(raw)) for aid, season, matchup, stamp, raw in
                 db.execute('SELECT * FROM simulation_replays')]
    return sorted(rows, key=lambda r: r[:2])


def report(db):
    from .forecast_model import fit_shrink
    from .simulation import _trial_totals
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    fits = [{'account_id': aid, 'season': season, **fit_shrink(db, aid, season)}
            for aid, season in db.execute('SELECT id,season FROM accounts')] if 'accounts' in tables else []
    version_scores = {}
    model, baseline, public, paired, seen = [], [], [], [], set()
    legacy = db.execute('SELECT COUNT(*) FROM simulation_captures WHERE version != \'scenario-v2\'').fetchone()[0] if 'simulation_captures' in tables else 0
    shadow, shadow_headline = [], []
    pending = ties = midweek = 0
    if 'simulation_outcomes' in tables:
        outcomes = {(a, s, m, frozenset((home, away))): (home, json.loads(scores), stamp)
                    for a, s, m, home, away, scores, stamp in db.execute('SELECT * FROM simulation_outcomes')}
        for stamp, _, aid, season, matchup, row in _forecasts(db, tables):
            from .learned import BUILTIN
            parameter_version = row.get('parameter_version', 'legacy-unversioned')
            if row.get('availability_version'):
                parameter_version += '/' + row['availability_version']
            if row.get('backfilled'):
                continue
            key = aid, season, matchup, frozenset(row['team_ids'])
            if key in seen:
                continue
            seen.add(key)  # One earliest frozen forecast per matchup, not correlated five-minute captures.
            if row['date'] != row.get('matchup_start') or any(row['scores']):
                midweek += 1  # Part of the week is already known, so it cannot count as a forecast.
                continue
            outcome = outcomes.get(key)
            if not outcome or stamp >= outcome[2] or row['date'] > row['through']:
                pending += 1
                continue
            home, scores, _ = outcome
            if scores[0] == scores[1]:
                ties += 1
                continue
            ours = scores[0] if row['team_ids'][0] == home else scores[1]
            theirs = scores[1] if row['team_ids'][0] == home else scores[0]
            y = int(ours > theirs)
            if 'model_chance' in row:
                p = row['model_chance']/100
            else:
                wins, _ = _trial_totals(row['days'], row['scores'], cv=row['cv'], bias=row['bias'],
                                        trials=row['trials'], seed=row['seed'], streams=row.get('streams'),
                                        spread=row.get('spread', 1.0))
                p = sum(wins[-1])/row['trials']
            if row.get('spread_shadow') is not None:
                shadow.append((row['spread_shadow']['chance']/100, y))
                shadow_headline.append((p, y))
            version_scores.setdefault(parameter_version, []).append((p, y))
            model.append((p, y))
            baseline.append((normal_baseline(row), y))
            if row.get('public_chance') is not None:
                public.append((row['public_chance']/100, y))
                paired.append((p, row['public_chance']/100, y))
    from .player_clusters import report as cluster_report
    from .saved_evidence import report as evidence_report
    evidence = evidence_report(db, tables)
    # Mixed versions never satisfy the prospective target or aggregate metrics.
    if len(version_scores) > 1:
        model, baseline, public, paired, shadow, shadow_headline = [], [], [], [], [], []
    n = len(model)
    return {'parameter_versions': {v: {'n': len(pairs), **_metrics(pairs), 'target_met': len(pairs) >= CALIBRATION_MATCHUPS} for v, pairs in version_scores.items()}, 'player_cluster_shadow': cluster_report(db), 'saved_evidence': evidence, 'version': 'scenario-v2', 'target_matchups': CALIBRATION_MATCHUPS, 'n_finished_matchups': n,
            'pending_matchups': pending, 'midweek_excluded': midweek,
            'excluded_ties': ties, 'model': _metrics(model), 'projected_margin_normal': _metrics(baseline),
            'spread_shadow': {'n_finished_matchups': len(shadow),
                'shadow': _metrics(shadow if len(shadow) >= CALIBRATION_MATCHUPS else []),
                'headline': _metrics(shadow_headline if len(shadow) >= CALIBRATION_MATCHUPS else []),
                'sample_note': f'Too small for calibration claims (<{CALIBRATION_MATCHUPS} finished matchups).'
                    if len(shadow) < CALIBRATION_MATCHUPS else 'Descriptive matched scores; no held-out calibration claim.'},
            'public_v1': _metrics(public), 'coin_flip': {'brier': .25, 'log_loss': math.log(2)},
            'v2_vs_v1': _paired_gap(paired), 'calibration': _calibration(model),
            'shrink_fit': fits, 'legacy_captures_without_replay_inputs': legacy,
            'sample_note': f'Too small for calibration claims (<{CALIBRATION_MATCHUPS} finished matchups).' if n < CALIBRATION_MATCHUPS else
                           'Descriptive scores; first forecast of each matchup week. No held-out calibration claim.',
            'basis': 'First frozen v2 forecast of each matchup week, every league pairing, scored against ESPN finals. Public v1 is the frozen forecast from the same capture; the normal baseline uses the same expected available margin, independent 50% CV, no team effect. Forecasts made after any points were scored are excluded. Historical v1 inputs cannot be reconstructed.'}


def read_only_db(path=None):
    path = Path(path) if path else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    db = sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True)
    db.execute('PRAGMA query_only=ON')
    return db


def read_only_report(path=None):
    db = read_only_db(path)
    try:
        return report(db)
    finally:
        db.close()
