"""Private parameter experiment. Source database is always read-only in the CLI.

No public consumers. Learned stores contain only append-only evidence; promotion
is an audited future-matchup instruction, never a consequence of fitting.
"""
from bisect import bisect_left
import hashlib
import json
import math
import os
import sqlite3
import subprocess
from contextvars import ContextVar
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo
from pathlib import Path

BUILTIN = 'handset-2026-11-01'
DEFAULTS = {'shrink_prior': 50, 'active_play': .97, 'dtd_play': .60,
            'out_return': .15, 'cv': .5, 'cluster_prior': 50}
CURRENT = ContextVar('private_parameters', default=None)
MIN_GAMES, MIN_DAYS = 30, 7


def utc(value):
    stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if stamp.tzinfo is None:
        raise ValueError('Timestamp must include timezone')
    return stamp.astimezone(timezone.utc)


def now():
    return datetime.now(timezone.utc).isoformat()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)


def root():
    return Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))


def store_path():
    return root()/'learned-parameters.sqlite3'


def connect(path=None, *, write=False):
    path = Path(path) if path else store_path()
    if write:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        db = sqlite3.connect(path, timeout=15)
        path.chmod(0o600)
        db.executescript('''
          CREATE TABLE IF NOT EXISTS parameter_sets (
            version TEXT PRIMARY KEY, account TEXT NOT NULL, season INTEGER NOT NULL,
            fitted_at TEXT NOT NULL, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS promotions (
            seq INTEGER PRIMARY KEY, account TEXT NOT NULL, season INTEGER NOT NULL,
            effective_matchup INTEGER NOT NULL, version TEXT NOT NULL,
            actor TEXT NOT NULL, recorded_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS matchup_versions (
            account TEXT, season INTEGER, matchup INTEGER, version TEXT NOT NULL,
            captured_at TEXT NOT NULL, PRIMARY KEY(account,season,matchup));
          CREATE TABLE IF NOT EXISTS game_predictions (
            account TEXT, season INTEGER, period INTEGER, player INTEGER,
            version TEXT, captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account,season,period,player,version));
          CREATE TABLE IF NOT EXISTS matchup_predictions (
            account TEXT, season INTEGER, matchup INTEGER, home INTEGER, away INTEGER,
            version TEXT, captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account,season,matchup,home,away,version));
          CREATE TABLE IF NOT EXISTS backfill (
            digest TEXT PRIMARY KEY, imported_at TEXT NOT NULL, payload TEXT NOT NULL);
        ''')
        for table in ('parameter_sets', 'promotions', 'matchup_versions', 'game_predictions', 'matchup_predictions', 'backfill'):
            for action in ('UPDATE', 'DELETE'):
                db.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()} BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT,'append only'); END")
        # REPLACE otherwise silently deletes the original before inserting; SQLite
        # only fires DELETE triggers for that path with recursive triggers enabled.
        # Guard conflicting inserts as well, allowing exact idempotent duplicates.
        for table in ('parameter_sets', 'promotions', 'matchup_versions', 'game_predictions', 'matchup_predictions', 'backfill'):
            columns = list(db.execute(f'PRAGMA table_info({table})'))
            primary = [r[1] for r in columns if r[5]]
            identity = ' AND '.join(f'{c} IS NEW.{c}' for c in primary)
            changed = ' OR '.join(f'{r[1]} IS NOT NEW.{r[1]}' for r in columns)
            db.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_no_replace BEFORE INSERT ON {table} WHEN EXISTS (SELECT 1 FROM {table} WHERE ({identity}) AND ({changed})) BEGIN SELECT RAISE(ABORT,'append only'); END")
        db.commit()
    else:
        if not path.exists():
            return None
        db = sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True)
        db.execute('PRAGMA query_only=ON')
    return db


def value(key):
    return (CURRENT.get() or {}).get('values', DEFAULTS).get(key, DEFAULTS[key])


def version():
    return (CURRENT.get() or {}).get('version', BUILTIN)


def get_set(db, identifier):
    if identifier == BUILTIN:
        return {'version': BUILTIN, 'values': dict(DEFAULTS)}
    row = db.execute('SELECT payload FROM parameter_sets WHERE version=?', (identifier,)).fetchone()
    if row is None:
        raise ValueError('Unknown parameter version')
    return json.loads(row[0])


def champion(db, account, season, matchup):
    if db is None:
        return get_set(None, BUILTIN)
    pinned = db.execute('SELECT version FROM matchup_versions WHERE account=? AND season=? AND matchup=?',
                        (account, season, matchup)).fetchone()
    if not pinned:
        pinned = db.execute('SELECT version FROM promotions WHERE account=? AND season=? AND effective_matchup<=? ORDER BY effective_matchup DESC,seq DESC LIMIT 1',
                            (account, season, matchup)).fetchone()
    return get_set(db, pinned[0] if pinned else BUILTIN)


def bind(account, season, matchup, stamp):
    """Pin once, even if no challenger exists. Restarts retain the same champion."""
    with connect(write=True) as db:
        db.execute('BEGIN IMMEDIATE')
        chosen = champion(db, account, season, matchup)
        db.execute('INSERT INTO matchup_versions SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM matchup_versions WHERE account=? AND season=? AND matchup=?)',
                   (account, season, matchup, chosen['version'], stamp, account, season, matchup))
    return chosen


def challengers(db, account, season, stamp, champion_version):
    """Newest challenger plus oldest continuing trial; at most two simulations.

    Weekly refits cannot reset every trial after one week: no version could then
    accumulate 60 unseen matchups. The anchor persists against the same champion.
    """
    candidates = [json.loads(r[0]) for r in db.execute(
        'SELECT payload FROM parameter_sets WHERE account=? AND season=? ORDER BY fitted_at,version', (account, season))]
    candidates = [r for r in candidates if utc(r['fitted_at']) < utc(stamp) and
                  r['version'] != champion_version and r['champion_version'] == champion_version]
    if len(candidates) <= 1:
        return candidates
    return [candidates[0], candidates[-1]]


def source_rows(db, account, season, cutoff):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='lab_forecasts'").fetchone():
        return []
    columns = {c[1] for c in db.execute('PRAGMA table_info(lab_forecasts)')}
    played = 'played' if 'played' in columns else 'NULL'
    result = []
    # A single horizon, one player/game. Do not pool opportunity-close duplicates.
    for period, pid, raw, actual, settled, tipoff, appeared in db.execute(
        f"SELECT period,player_id,payload,actual,settled_at,tipoff,{played} FROM lab_forecasts WHERE account_id=? AND season=? AND version='minutes-v1' AND actual IS NOT NULL", (account, season)):
        try:
            r = json.loads(raw)
            if (r.get('backfilled') or not utc(r['captured_at']) < utc(tipoff) <= utc(settled) < utc(cutoff)
                    or not math.isfinite(actual) or not isinstance(r.get('baseline'), (int, float))
                    or not math.isfinite(r['baseline']) or r['baseline'] <= 0):
                continue
            result.append({**r, 'actual': actual, 'settled_at': settled, 'tipoff': tipoff,
                           'played': bool(appeared) if appeared is not None else actual != 0,
                           'period': period, 'player_id': pid, 'explicit_played': appeared is not None})
        except (ValueError, TypeError, KeyError):
            continue
    return sorted(result, key=lambda r: (utc(r['captured_at']), r['period'], r['player_id']))


def training_before(rows, cutoff):
    return [r for r in rows if not r.get('backfilled') and utc(r['settled_at']) < utc(cutoff)]


def conditional(rows):
    return [r for r in rows if r.get('starter_at_capture') is True and r.get('injury_at_capture') == 'ACTIVE' and r['played']]


def factor(rows, prior):
    sample = conditional(rows)
    if not sample:
        return 1.
    n = len(sample)
    ratio = sum(r['actual'] for r in sample)/sum(r['baseline'] for r in sample)
    return max(.75, min(1., 1+n/(n+prior)*(ratio-1)))



def cluster_rows(db, account, season, cutoff):
    from .player_clusters import rows, eligible
    # eligible() admits only appearances, inferring from actual != 0 when the
    # played column is NULL; scoring needs that inferred value, not the NULL.
    return [{**r, 'played': True} for r in rows(db, account, season)
            if eligible(r) and utc(r['settled_at']) < utc(cutoff)]


def cluster_factor(rows, cluster, global_factor, prior):
    sample = [r for r in rows if r['cluster'] == cluster]
    if not sample:
        return global_factor
    n = len(sample)
    ratio = sum(r['actual'] for r in sample)/sum(r['baseline'] for r in sample)
    return max(.75, min(1., (prior*global_factor+n*ratio)/(prior+n)))


def with_cluster_factors(chosen, source, account, season, cutoff, global_factor):
    if not chosen.get('use_clusters'):
        return chosen
    from .player_clusters import CLUSTERS
    rows = cluster_rows(source, account, season, cutoff)
    return {**chosen, 'cluster_factors': {c: cluster_factor(rows, c, global_factor, chosen['values']['cluster_prior']) for c in CLUSTERS}}


def production_factor(player, season, fallback):
    """Captured role inputs only. Historical rows are never assigned new types."""
    factors = (CURRENT.get() or {}).get('cluster_factors')
    if factors is None:
        return fallback
    from .player_clusters import classify
    projected = next((s for s in player.get('stats', []) if s.get('seasonId') == season and
                      s.get('statSourceId') == 1 and s.get('statSplitTypeId') == 0), {})
    cluster = classify(projected.get('averageStats', {}).get('28'), player.get('eligibleSlots', []))
    return factors[cluster]


def enough(sample, minimum=MIN_GAMES, days=MIN_DAYS):
    return len(sample) >= minimum and len({r['day'] for r in sample}) >= days


def history_sums(rows, targets):
    """Conditional sufficient statistics strictly before each target capture.

    Binary search on settlement time avoids a cubic scan in nested walk-forward.
    Targets need not be the same cohort as the training rows.
    """
    ordered = sorted(conditional(rows), key=lambda r: utc(r['settled_at']))
    stamps, totals = [], [(0, 0., 0.)]
    for r in ordered:
        stamps.append(utc(r['settled_at']))
        n, actual, baseline = totals[-1]
        totals.append((n+1, actual+r['actual'], baseline+r['baseline']))
    return [totals[bisect_left(stamps, utc(r['captured_at']))] for r in targets]


def from_sums(summary, prior):
    n, actual, baseline = summary
    return max(.75, min(1., 1+n/(n+prior)*(actual/baseline-1))) if n else 1.


def fit(rows, base=None, clusters=None):
    """Hyperparameters selected only on training-prefix walk-forward errors.

    This is called again at *each* scored capture; today's selected prior is
    never applied retrospectively as though it were known at an old capture.
    """
    base = dict(base or DEFAULTS)
    values, counts, status = dict(base), {}, {}
    production = conditional(rows)
    counts['shrink_prior'] = counts['cv'] = len(production)
    if enough(production, 100):
        losses = {}
        summaries = history_sums(rows, production)
        for prior in (0., 20., 50., 100., 200.):
            losses[prior] = sum(abs(r['baseline']*from_sums(summary, prior)-r['actual']) for r, summary in zip(production, summaries))
        best = min(losses, key=lambda p: (losses[p], abs(p-base['shrink_prior'])))
        weight = len(production)/(len(production)+200)
        values['shrink_prior'] += weight*(best-base['shrink_prior'])
        residuals = []
        for r, summary in zip(production, summaries):
            # Residual targets use the fixed champion prior, never a prior
            # selected using later outcomes in this fitting prefix.
            mean = r['baseline']*from_sums(summary, base['shrink_prior'])
            residuals.append((r['actual']/mean-1)**2)
        raw_cv = max(.3, min(1., math.sqrt(sum(residuals)/len(residuals))))
        values['cv'] += weight*(raw_cv-base['cv'])
        status['shrink_prior'] = status['cv'] = 'learnable'
    for key, injury in (('active_play', 'ACTIVE'), ('dtd_play', 'DAY_TO_DAY')):
        sample = [r for r in rows if r.get('injury_at_capture') == injury]
        counts[key] = len(sample)
        if enough(sample):
            values[key] = (100*base[key]+sum(r['played'] for r in sample))/(100+len(sample))
            status[key] = 'learnable'
    # minutes-v1 captures next-game status, not 3+ day return forecasts. Cluster
    # prior needs independent cluster freezes and adequate unseen role coverage.
    counts['out_return'] = 0
    clusters = clusters or []
    counts['cluster_prior'] = len(clusters)
    if enough(clusters, 300, 21):
        losses = {}
        summaries = {}
        for cluster in {r['cluster'] for r in clusters}:
            group = [r for r in clusters if r['cluster'] == cluster]
            summaries[cluster] = iter(history_sums(group, group))
        ordered_sums = [next(summaries[r['cluster']]) for r in clusters]
        for prior in (0., 20., 50., 100., 200.):
            errors = []
            for r, (n, actual, baseline) in zip(clusters, ordered_sums):
                global_factor = r['fit']['global']['factor']
                multiplier = max(.75, min(1., (prior*global_factor+n*actual/baseline)/(prior+n))) if n else global_factor
                errors.append(abs(r['baseline']*multiplier-r['actual']))
            losses[prior] = sum(errors)
        best = min(losses, key=lambda p: (losses[p], abs(p-base['cluster_prior'])))
        values['cluster_prior'] += len(clusters)/(len(clusters)+500)*(best-base['cluster_prior'])
        status['cluster_prior'] = 'learnable'
    for key in values:
        status.setdefault(key, 'insufficient')
    return {'values': values, 'sample_counts': counts, 'status': status, 'insufficient_reasons': {
        'dtd_play': 'Requires 30 settled games over 7 capture days at this horizon',
        'out_return': 'No frozen 3+ day return/status trajectory; next-game OUT rows cannot identify later return',
        'cluster_prior': 'Fixed cluster-v1 needs 300 eligible settled independent role freezes over 21 days'}}


def predict(r, training, values, clusters=None):
    mean = r['baseline']*factor(training, values['shrink_prior'])
    if clusters is not None and r.get('cluster'):
        mean = r['baseline']*cluster_factor(clusters, r['cluster'], factor(training, values['shrink_prior']), values['cluster_prior'])
    probability = values['dtd_play'] if r.get('injury_at_capture') == 'DAY_TO_DAY' else values['active_play']
    if r.get('injury_at_capture') in {'OUT', 'INJURY_RESERVE'}:
        probability = 0.
    return {'mean': mean, 'p_play': probability, 'cv': values['cv']}


def paired(sample, key):
    from .player_clusters import score
    # Reuse the deterministic day-block range implementation for arbitrary losses.
    rows = [{'day': r['day'], 'actual': 0., 'flat_mean': r['champion'][key],
             'cluster_mean': r['challenger'][key]} for r in sample]
    result = score(rows)
    return {'n': result['n'], 'days': result['days'], 'champion': result['flat_mae'],
            'challenger': result['cluster_mae'], 'gap': result['mae_gap']}


def losses(r, prediction):
    sd = max(2., prediction['mean']*prediction['cv'])
    return {'production_mae': abs(prediction['mean']-r['actual']),
            'production_normal_nll': math.log(sd)+(prediction['mean']-r['actual'])**2/(2*sd**2),
            'availability_brier': (prediction['p_play']-r['played'])**2}


def code_digest():
    repo = Path(__file__).resolve().parents[2]
    files = sorted((repo/'backend').rglob('*.py')) + sorted((repo/'scripts').glob('*.py'))
    return hashlib.sha256(b''.join(str(p.relative_to(repo)).encode()+b'\0'+p.read_bytes() for p in files)).hexdigest()


def learn(db, account, season, cutoff, base=None):
    base = base or get_set(None, BUILTIN)
    rows = source_rows(db, account, season, cutoff)
    clusters = cluster_rows(db, account, season, cutoff)
    fitted = fit(rows, base['values'], clusters)
    fitted['use_clusters'] = fitted['status']['cluster_prior'] == 'learnable'
    scored = []
    for r in rows:
        if base['version'] != BUILTIN and utc(r['captured_at']) <= utc(base['fitted_at']):
            continue
        prefix = training_before(rows, r['captured_at'])
        candidate = fit(prefix, base['values'], training_before(clusters, r['captured_at']))
        scored.append({**r, 'champion': losses(r, predict(r, prefix, base['values'])),
                       'challenger': losses(r, predict(r, prefix, candidate['values']))})
    production = conditional(scored)
    cluster_scored = []
    for r in clusters:
        if base['version'] != BUILTIN and utc(r['captured_at']) <= utc(base['fitted_at']):
            continue
        prefix = training_before(rows, r['captured_at'])
        cluster_prefix = training_before(clusters, r['captured_at'])
        candidate = fit(prefix, base['values'], cluster_prefix)
        cluster_scored.append({**r,
            'champion': losses(r, predict(r, prefix, base['values'], cluster_prefix if base.get('use_clusters') else None)),
            'challenger': losses(r, predict(r, prefix, candidate['values'], cluster_prefix if candidate['status']['cluster_prior'] == 'learnable' else None))})
    try:
        code = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=Path(__file__).resolve().parents[2], text=True).strip()
        dirty = bool(subprocess.check_output(['git', 'status', '--porcelain'], cwd=Path(__file__).resolve().parents[2], text=True).strip())
    except (OSError, subprocess.CalledProcessError):
        raise ValueError('Fit requires identifiable git checkout')
    fingerprints = {'minutes': rows, 'clusters': clusters}
    artifact = {**fitted, 'schema_version': 1, 'account': account, 'season': season, 'fitted_at': now(),
                'champion_version': base['version'], 'code_version': code, 'code_dirty': dirty,
                'source_hash': code_digest(),
                'data_window': {'capture_first': min((r['captured_at'] for r in rows), default=None),
                                'capture_last': max((r['captured_at'] for r in rows), default=None),
                                'cluster_capture_first': min((r['captured_at'] for r in clusters), default=None),
                                'cluster_capture_last': max((r['captured_at'] for r in clusters), default=None),
                                'settled_before': cutoff, 'n': len(rows),
                                'rows_sha256': hashlib.sha256(canonical(fingerprints).encode()).hexdigest()},
                'walk_forward_cluster': paired(cluster_scored, 'production_mae'),
                'walk_forward': {'production_mae': paired(production, 'production_mae'),
                                 'production_normal_nll': paired(production, 'production_normal_nll'),
                                 'availability_brier': paired(scored, 'availability_brier')},
                'promotion_ready': False, 'owner_approval_required': True,
                'note': 'Training-prefix walk-forward; model selection is exploratory. Promotion requires subsequent frozen evidence.'}
    artifact['version'] = 'learned-v1-'+hashlib.sha256(canonical(artifact).encode()).hexdigest()[:20]
    return artifact


def save_set(db, artifact):
    with db:
        db.execute('INSERT INTO parameter_sets VALUES(?,?,?,?,?) ON CONFLICT(version) DO NOTHING',
                   (artifact['version'], artifact['account'], artifact['season'], artifact['fitted_at'], canonical(artifact)))


def promote(db, source, account, season, target, effective_matchup, actor, stamp):
    """Serialize approval with first-capture pinning; failures roll back."""
    with db:
        db.execute('BEGIN IMMEDIATE')
        return _promote(db, source, account, season, target, effective_matchup, actor, stamp)


def _promote(db, source, account, season, target, effective_matchup, actor, stamp):
    """Queue only a future matchup. Reversal is another event selecting old version."""
    if not actor.strip():
        raise ValueError('Approval actor required')
    chosen = get_set(db, target)
    if target != BUILTIN and (chosen['account'] != account or chosen['season'] != season or utc(chosen['fitted_at']) >= utc(stamp)):
        raise ValueError('Parameter set does not belong to this account/season or is not yet fitted')
    # Cached live evidence, no ESPN access and no fabricated boundary date.
    current = source.execute('SELECT MAX(matchup_id) FROM simulation_replays WHERE account_id=? AND season=?', (account, season)).fetchone()[0]
    if current is None or effective_matchup != current+1:
        raise ValueError('Use the next matchup after the latest live capture')
    latest_live = source.execute('SELECT captured_at,payload FROM simulation_replays WHERE account_id=? AND season=? AND matchup_id=? ORDER BY captured_at DESC LIMIT 1', (account, season, current)).fetchone()
    age = utc(stamp)-utc(latest_live[0])
    if not timedelta(0) <= age <= timedelta(hours=2):
        raise ValueError('Fresh live capture required before boundary approval')
    through = json.loads(latest_live[1]).get('through')
    if not through or utc(stamp).astimezone(ZoneInfo('America/Los_Angeles')).date() > date.fromisoformat(through):
        raise ValueError('Next matchup boundary may already have passed; refresh live evidence')
    if db.execute('SELECT 1 FROM matchup_versions WHERE account=? AND season=? AND matchup>=?', (account, season, effective_matchup)).fetchone():
        raise ValueError('Matchup already frozen; use a later boundary')
    previously_approved = db.execute('SELECT 1 FROM promotions WHERE account=? AND season=? AND version=?', (account, season, target)).fetchone()
    if target != BUILTIN and not previously_approved and chosen['champion_version'] != champion(db, account, season, current)['version']:
        raise ValueError('Candidate was not tested against the current champion')
    if target != BUILTIN and not previously_approved and not prospective_report(db, source, target)['promotion_ready']:
        raise ValueError('Unseen-data promotion gate not met')
    with db:
        db.execute('INSERT INTO promotions(account,season,effective_matchup,version,actor,recorded_at) VALUES(?,?,?,?,?,?)',
                   (account, season, effective_matchup, target, actor, stamp))
    return {'version': target, 'effective_matchup': effective_matchup, 'actor': actor, 'recorded_at': stamp}


def capture_game(store, account, period, day, player, game, team, ours, slot, captured, scoring, base):
    from espn.lineup import STARTING_SLOT_IDS
    from .player_clusters import classify
    stamp = captured.isoformat()
    if game.get('state') != 'pre' or not 0 < (utc(game['start'])-captured).total_seconds() <= 86400:
        return
    with connect(write=True) as db:
        # Never activate a queued future promotion ahead of its matchup boundary.
        row = store.db.execute('SELECT MAX(matchup_id) FROM simulation_replays WHERE account_id=? AND season=?', (account['id'], account['season'])).fetchone()
        live = champion(db, account['id'], account['season'], row[0] or 0)
        candidates = challengers(db, account['id'], account['season'], stamp, live['version'])
        if not candidates:
            return
        training = source_rows(store.db, account['id'], account['season'], stamp)
        clusters = cluster_rows(store.db, account['id'], account['season'], stamp)
        r = {**base, 'cluster': classify(base.get('projected_minutes'), player.get('eligibleSlots', [])),
             'captured_at': stamp, 'tipoff': game['start'], 'day': day.isoformat(),
             'injury_at_capture': player.get('injuryStatus'), 'starter_at_capture': slot in STARTING_SLOT_IDS}
        for challenger in candidates:
            if db.execute('SELECT 1 FROM game_predictions WHERE account=? AND season=? AND period=? AND player=? AND version=?',
                          (account['id'], account['season'], period, player['id'], challenger['version'])).fetchone():
                continue
            payload = {**r, 'champion_version': live['version'], 'challenger_version': challenger['version'],
                       'champion': predict(r, training, live['values'], clusters if live.get('use_clusters') else None),
                       'challenger': predict(r, training, challenger['values'], clusters if challenger.get('use_clusters') else None),
                       'backfilled': False}
            db.execute('INSERT INTO game_predictions VALUES(?,?,?,?,?,?,?)',
                       (account['id'], account['season'], period, player['id'], challenger['version'], stamp, canonical(payload)))


def prospective_report(db, source, identifier):
    candidate = get_set(db, identifier)
    if identifier == BUILTIN:
        raise ValueError('Prospective reports require a learned candidate')
    aid, season = candidate['account'], candidate['season']
    saved = db.execute('SELECT period,player,captured_at,payload FROM game_predictions WHERE account=? AND season=? AND version=?', (aid, season, identifier))
    sample = []
    for period, player, stamp, raw in saved:
        r = json.loads(raw)
        outcome = source.execute("SELECT actual,settled_at,played FROM lab_forecasts WHERE account_id=? AND season=? AND period=? AND player_id=? AND version='minutes-v1'", (aid, season, period, player)).fetchone()
        if (not outcome or outcome[0] is None or r.get('backfilled') or not utc(candidate['fitted_at']) < utc(stamp) < utc(r['tipoff']) <= utc(outcome[1])):
            continue
        r.update(actual=outcome[0], played=bool(outcome[2]) if outcome[2] is not None else outcome[0] != 0)
        # A challenger is compared only with the champion it was fitted against.
        if r['champion_version'] != candidate['champion_version']:
            continue
        sample.append({**r, 'champion': losses(r, r['champion']), 'challenger': losses(r, r['challenger'])})
    production = paired(conditional(sample), 'production_mae')
    matchups = []
    for mid, home, away, stamp, raw in db.execute('SELECT matchup,home,away,captured_at,payload FROM matchup_predictions WHERE account=? AND season=? AND version=?', (aid, season, identifier)):
        r = json.loads(raw)
        if r.get('backfilled') or r['champion_version'] != candidate['champion_version'] or not utc(candidate['fitted_at']) < utc(stamp):
            continue
        outcome = source.execute('SELECT scores,observed_at FROM simulation_outcomes WHERE account_id=? AND season=? AND matchup_id=? AND home_id=? AND away_id=?', (aid, season, mid, home, away)).fetchone()
        if not outcome or utc(stamp) >= utc(outcome[1]):
            continue
        scores = json.loads(outcome[0])
        if scores[0] == scores[1]:
            continue
        y = float(scores[0] > scores[1])
        matchups.append({'day': r['date'], 'champion': {'brier': (r['champion_chance']/100-y)**2},
                         'challenger': {'brier': (r['challenger_chance']/100-y)**2}})
    odds = paired(matchups, 'brier')
    upper = (production['gap']['range_90'] or [None, None])[1]
    odds_upper = (odds['gap']['range_90'] or [None, None])[1]
    ready = production['n'] >= 300 and production['days'] >= 21 and upper is not None and upper < 0 and odds['n'] >= 60 and odds_upper is not None and odds_upper < 0
    current = source.execute('SELECT MAX(matchup_id) FROM simulation_replays WHERE account_id=? AND season=?', (aid, season)).fetchone()[0] or 0
    champion_matches = champion(db, aid, season, current)['version'] == candidate['champion_version']
    ready = ready and champion_matches
    return {'version': identifier, 'champion_matches_current': champion_matches, 'production_mae': production, 'availability_brier': paired(sample, 'availability_brier'),
            'matchup_brier': odds, 'promotion_ready': ready, 'owner_approval_required': True,
            'gate': '300 unseen conditional player-games over 21 days and 60 unseen first-day matchups; both paired MAE/Brier 90% day-block upper bounds <0. No backfill counts.'}


def capture_matchups(store, account, result, replays, periods, next_games):
    """Rebuild challenger selection from already-fetched rosters; zero extra reads.

    First-day zero-bank forecasts only. Immutable once per pairing and candidate.
    Shadow evidence never enters result, publish, or the browser API.
    """
    from .simulation import projected_lineup, simulate, saved_returns
    stamp = result['captured_at']
    if result['date'] != result['matchup_start']:
        return
    with connect(write=True) as db:
        training = source_rows(store.db, account['id'], account['season'], stamp)
        for challenger in challengers(db, account['id'], account['season'], stamp, version()):
            shrink = factor(training, challenger['values']['shrink_prior'])
            for r in replays:
                if any(r['scores']):
                    continue
                if db.execute('SELECT 1 FROM matchup_predictions WHERE account=? AND season=? AND matchup=? AND home=? AND away=? AND version=?',
                              (account['id'], account['season'], result['matchup_id'], *r['team_ids'], challenger['version'])).fetchone():
                    continue
                # Requiring the first capture to precede every game prevents a
                # zero-score live slate from sneaking into a prospective gate.
                if any(utc(g['start']) <= utc(stamp) for _, _, _, games in periods for g in games.values()):
                    continue
                challenger_context = with_cluster_factors(challenger, store.db, account['id'], account['season'], stamp, shrink)
                token = CURRENT.set(challenger_context)
                try:
                    days = []
                    for offset, (day, period, payload, games) in enumerate(periods):
                        players, expected, _ = projected_lineup(payload, r['team_ids'], period, games, bool(offset),
                            day=day.isoformat(), as_of=result['date'], shrink=shrink, next_games=next_games,
                            returns=saved_returns(result))
                        days.append({'date': day.isoformat(), 'players': players, 'expected': expected})
                    central = simulate(days, r['scores'], trials=r['trials'], seed=r['seed'], cv=challenger['values']['cv'], bias=r['bias'])
                finally:
                    CURRENT.reset(token)
                payload = {'date': r['date'], 'champion_version': version(), 'challenger_version': challenger['version'],
                           'champion_chance': r['model_chance'], 'challenger_chance': central['by_day'][-1],
                           'days': days, 'shrink': shrink, 'cluster_factors': challenger_context.get('cluster_factors'), 'cv': challenger['values']['cv'], 'seed': r['seed'],
                           'trials': r['trials'], 'bias': r['bias'], 'scores': r['scores'], 'backfilled': False}
                db.execute('INSERT INTO matchup_predictions VALUES(?,?,?,?,?,?,?,?)',
                           (account['id'], account['season'], result['matchup_id'], *r['team_ids'], challenger['version'], stamp, canonical(payload)))
