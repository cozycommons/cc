"""Bounded, read-only sourced prior-season actuals. Never creates lab/replay rows."""
import hashlib
import json
import math
from pathlib import Path
from .learned import canonical, now

GRADES = ('verified_pregame', 'plausibly_pregame', 'after_the_fact')


def read_account(source, directory):
    # Deliberately avoid SQLiteStore, whose constructor migrates the live DB and
    # whose cipher helper can create a key. Never return credentials in reports.
    from cryptography.fernet import Fernet
    row = source.execute('SELECT id,league_id,season,cookies FROM accounts').fetchone()
    if row is None:
        raise ValueError('No connected account')
    credentials = json.loads(Fernet((Path(directory)/'credentials.key').read_bytes().strip()).decrypt(row[3]))
    return {'id': row[0], 'league_id': row[1], 'season': row[2], **credentials}


def cached_scoring(source):
    from espn.lineup import scoring_items
    cached = source.execute("SELECT payload FROM snapshots WHERE kind='espn-league-latest' ORDER BY captured_at DESC LIMIT 1").fetchone()
    if not cached:
        raise ValueError('No cached league scoring rules')
    payload = json.loads(cached[0])
    rules = scoring_items(payload)
    if not rules:
        rules = [{'stat_id': r['statId'], 'points': r['points']} for r in payload.get('scoring_items', [])]
    if not rules or any(not math.isfinite(r['points']) for r in rules):
        raise ValueError('No valid current scoring rules')
    return rules


def fetch_players(account, season, period=1, *, client=None):
    from espn.espn_client import EspnClient
    if season >= account['season']:
        raise ValueError('Backfill requires an earlier season')
    client = client or EspnClient(account['espn_s2'], account['swid'], account['league_id'], season)
    # Exactly one paced request, no pages/retries. ESPN may ignore the limit and
    # period filter. Report that fact rather than loop to fill missing coverage.
    players = client.get_players_for_period(period, limit=5)
    return {'source': 'espn_player_period', 'season': season, 'requested_period': period,
            'retrieved_at': now(), 'grade': 'after_the_fact', 'players': players}


def import_actuals(db, artifact, scoring):
    """Idempotent import of source-0 daily actuals only, using explicit scoring.

    Scoring is the current league rule set, not a claim about old league rules.
    End-of-season source-1 projections are counted but NEVER imported as forecasts.
    """
    if not scoring:
        raise ValueError('Explicit scoring rules required')
    season = artifact['season']
    if artifact['grade'] != 'after_the_fact':
        raise ValueError('This importer supports retrospective actuals only; no pregame certification')
    source_hash = hashlib.sha256(canonical(artifact['players']).encode()).hexdigest()
    scoring_hash = hashlib.sha256(canonical(scoring).encode()).hexdigest()
    inserted = games = projections = daily_projections = 0
    for p in artifact['players']:
        for s in p.get('stats', []):
            if s.get('seasonId') != season:
                continue
            if s.get('statSourceId') == 1:
                projections += 1
                daily_projections += s.get('statSplitTypeId') == 5
                continue
            if s.get('statSourceId') != 0 or s.get('statSplitTypeId') != 5:
                continue
            stats = s.get('stats') or {}
            # GP stat 42 is required: missing/DNP rows aren't played-game spread.
            if stats.get('42', 0) <= 0 or not all(str(i['stat_id']) in stats for i in scoring):
                continue
            points = sum(stats[str(i['stat_id'])]*i['points'] for i in scoring)
            if not math.isfinite(points):
                continue
            games += 1
            row = {'source': artifact['source'], 'source_sha256': source_hash, 'grade': 'after_the_fact',
                   'backfilled': True, 'gate_eligible': False, 'season': season, 'player_id': p['id'],
                   'period': s['scoringPeriodId'], 'actual': points, 'minutes': stats.get('28'),
                   'scoring': scoring, 'scoring_sha256': scoring_hash,
                   'scoring_basis': 'current league rules; prior-season rules unverified',
                   'retrieved_at': artifact['retrieved_at'], 'use': 'retrospective spread/shape priors only'}
            digest = hashlib.sha256(canonical({k: row[k] for k in ('source', 'season', 'player_id', 'period', 'scoring_sha256')}).encode()).hexdigest()
            inserted += db.execute('INSERT INTO backfill SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM backfill WHERE digest=?)',
                                   (digest, now(), canonical(row), digest)).rowcount
    db.commit()
    return {'source_sha256': source_hash, 'season': season, 'players_returned': len(artifact['players']),
            'games_usable': games, 'inserted': inserted, 'season_projection_blocks_excluded': projections-daily_projections,
            'daily_projection_blocks': daily_projections, 'grade': 'after_the_fact',
            'live_changed': False, 'gate_rows_added': 0, 'shape_prior': shape_report(db, season)}


def shape_report(db, season):
    """Descriptive log SD/mean curve, separate from prospective learned values."""
    groups = {}
    for raw, in db.execute('SELECT payload FROM backfill'):
        r = json.loads(raw)
        if r['season'] == season:
            groups.setdefault(r['player_id'], []).append(r['actual'])
    pairs = []
    for scores in groups.values():
        if len(scores) < 25:
            continue
        mean = sum(scores)/len(scores)
        sd = math.sqrt(sum((s-mean)**2 for s in scores)/(len(scores)-1))
        if mean > 0 and sd > 0:
            pairs.append((math.log(mean), math.log(sd)))
    if len(pairs) < 2:
        return {'n_players': len(pairs), 'status': 'insufficient'}
    mx = sum(x for x,y in pairs)/len(pairs)
    my = sum(y for x,y in pairs)/len(pairs)
    denom = sum((x-mx)**2 for x,y in pairs)
    if not denom:
        return {'n_players': len(pairs), 'status': 'insufficient'}
    power = sum((x-mx)*(y-my) for x,y in pairs)/denom
    return {'n_players': len(pairs), 'min_games': 25, 'sd_scale': math.exp(my-power*mx), 'sd_power': power,
            'use': 'retrospective prior proposal only; no live parameter or gate change'}
