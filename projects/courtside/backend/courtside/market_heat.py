"""Public market attention relative to rostered peers, never a private signal."""
import math
from statistics import fmean, pstdev

VERSION = 'market-heat-v3'
FORM_PRIOR = 5
FORM_CAP = .5
FORM_GAMES = 5
FORM_DAYS = 15
MAX_ADJUSTMENT = .10
SATURATION_SD = 2.0
PRICED_IN_SD = 1.5
RANK_FULL_GAMES = 10
UNNOTICED_MIN_PPG = 1.0
OWNERSHIP_CEILING = 90


def _number(value, *, low=None, high=None):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or (low is not None and value < low)
            or (high is not None and value > high)):
        return None
    return value


def _zscores(values):
    """Population standardization; absent and constant observations are neutral."""
    observed = [v for v in values.values() if v is not None]
    mean = fmean(observed) if observed else 0
    sd = pstdev(observed) if observed else 0
    return {pid: (v-mean)/sd if v is not None and sd > 1e-12 else 0.0
            for pid, v in values.items()}


def _ranks(values, *, reverse=False):
    """One-based average ranks, so projection/rating ties do not invent heat."""
    ordered = sorted(values, key=values.get, reverse=reverse)
    result = {}
    start = 0
    while start < len(ordered):
        end = start+1
        while end < len(ordered) and values[ordered[end]] == values[ordered[start]]:
            end += 1
        for pid in ordered[start:end]:
            result[pid] = (start+1+end)/2
        start = end
    return result


def perceived_value(public, heat, support=1.0):
    adjustment = MAX_ADJUSTMENT * support * max(-1, min(1, heat/SATURATION_SD))
    return public * (1+adjustment) if public is not None else None


def public_inputs(entry, year=None):
    """Explicit public-only allowlist, also safe to hand to the pitch builder."""
    pool = entry['playerPoolEntry']
    ownership = pool['player'].get('ownership') or {}
    rating = (pool.get('ratings') or {}).get('0') or {}
    actual = next((s for s in pool['player'].get('stats', [])
                   if s.get('statSourceId') == 0 and s.get('statSplitTypeId') == 0
                   and (year is None or s.get('seasonId') == year)), {})
    return {
        'games_played': _number(actual.get('stats', {}).get('42'), low=0),
        'percent_owned': _number(ownership.get('percentOwned'), low=0, high=100),
        'percent_change': _number(ownership.get('percentChange'), low=-100, high=100),
        'percent_started': _number(ownership.get('percentStarted'), low=0, high=100),
        'positional_ranking': _number(rating.get('positionalRanking'), low=1),
        'total_ranking': _number(rating.get('totalRanking'), low=1),
    }


def public_evidence(inputs):
    parts = []
    if inputs['percent_owned'] is not None:
        parts.append(f"owned {inputs['percent_owned']:.0f}%")
    if inputs['percent_change'] is not None:
        parts.append(f"{inputs['percent_change']:+.1f} this week")
    if inputs['positional_ranking'] is not None:
        parts.append(f"#{inputs['positional_ranking']:g} at position")
    elif inputs['total_ranking'] is not None:
        parts.append(f"#{inputs['total_ranking']:g} overall")
    return ' · '.join(parts) or 'No public market observations'


def form_value(market, recent=None):
    """Symmetric public-form blend, an unvalidated app rule."""
    recent = recent or {}
    points = _number(recent.get('fpts'))
    games = _number(recent.get('games'), low=1)
    weight = min(FORM_CAP, games/(games+FORM_PRIOR)) if points is not None and games else 0.0
    return {'market_ppg': market, 'perceived_ppg': market + weight*(points-market)
            if market is not None and weight else market,
            'form_ppg': points, 'form_games': games or 0, 'form_weight': weight,
            'market_version': VERSION}


def recent_form(db, account, now, scoring):
    """Public settled box lines by SQL, matching tags' last-five/15-day window.

    No tag, fraud or minutes-trend model output enters the market lens.
    """
    from datetime import timedelta
    games = settled_games(db, account, now-timedelta(days=FORM_DAYS), now, now, scoring)
    return {pid: {'games': len(sample), 'fpts': round(sum(p for _, p in sample)/len(sample), 1)}
            for pid, rows in games.items() if (sample := sorted(rows)[-FORM_GAMES:])}


def settled_games(db, account, start, end, as_of, scoring):
    """{player id: [(tipoff, league FPTS)]} for played games tipping in [start, end), observed by as_of."""
    import json
    from datetime import datetime
    if not scoring or not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='breakout_games'").fetchone():
        return {}
    games = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account['id'], account['season'])):
        g = json.loads(raw)
        if g.get('unreadable') or g.get('dnp') or not g.get('minutes') or g['minutes'] <= 0:
            continue
        try:
            tip = datetime.fromisoformat(g['tipoff'].replace('Z', '+00:00'))
            observed = datetime.fromisoformat(g['observed_at'].replace('Z', '+00:00'))
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if not start <= tip < end or observed > as_of:
            continue
        stats = g.get('stats') or {}
        if any(str(i['stat_id']) not in stats for i in scoring):
            continue
        points = sum(stats[str(i['stat_id'])]*i['points'] for i in scoring)
        if _number(points) is not None:
            games.setdefault(pid, []).append((tip, round(points, 2)))
    return games


def build_lenses(payload, lenses, *, form=None):
    """Add heat, bounded perceived values and tags to every rostered role lens.

    Compare percentile ranks within the same rostered default-position cohort;
    ESPN's raw ranks cover a much larger player universe than these projections.
    Use total ranking across rostered peers only when positional rank is absent.
    """
    entries = {e.get('playerId', e['playerPoolEntry']['player']['id']): e
               for t in payload['teams'] for e in t['roster']['entries']}
    inputs = {pid: public_inputs(e, payload.get('seasonId')) for pid, e in entries.items()}
    gaps = {pid: None for pid in lenses}
    rank_details = {pid: {'rank_basis': None, 'projection_rank': None,
                         'market_rank': None, 'rank_cohort_size': 0} for pid in lenses}

    def compare(cohort, field, basis):
        if len(cohort) < 2:
            return
        projected = _ranks({pid: lenses[pid]['public_ppg'] for pid in cohort}, reverse=True)
        market = _ranks({pid: inputs[pid][field] for pid in cohort})
        for pid in cohort:
            # A better market rank than projection rank is positive (hot).
            gaps[pid] = (projected[pid]-market[pid])/(len(cohort)-1)
            rank_details[pid] = {'rank_basis': basis, 'projection_rank': projected[pid],
                                'market_rank': market[pid], 'rank_cohort_size': len(cohort)}

    positions = {e['playerPoolEntry']['player'].get('defaultPositionId') for e in entries.values()}
    for pos in positions-{None}:
        compare([pid for pid, e in entries.items()
                 if e['playerPoolEntry']['player'].get('defaultPositionId') == pos
                 and lenses[pid]['public_ppg'] is not None
                 and inputs[pid]['positional_ranking'] is not None], 'positional_ranking', 'position')
    total_cohort = [pid for pid in lenses if lenses[pid]['public_ppg'] is not None
                    and inputs[pid]['total_ranking'] is not None]
    # Compute the total fallback without replacing usable positional comparisons.
    positional_gaps, positional_details = gaps.copy(), rank_details.copy()
    compare(total_cohort, 'total_ranking', 'overall')
    for pid in lenses:
        if inputs[pid]['positional_ranking'] is not None:
            gaps[pid], rank_details[pid] = positional_gaps[pid], positional_details[pid]

    # Ownership momentum has no useful headroom for near-universally owned stars.
    changes = {pid: row['percent_change'] if row['percent_owned'] is not None
               and row['percent_owned'] < OWNERSHIP_CEILING else None
               for pid, row in inputs.items()}
    change_z, gap_z = _zscores(changes), _zscores(gaps)
    # Average standardized components by reliability. The denominator floor
    # prevents a lone weak rank component being scaled back up to full strength.
    result = {}
    for pid, lens in lenses.items():
        public, private = lens['public_ppg'], lens['private_ppg']
        games = inputs[pid]['games_played'] or 0
        rank_weight = min(1.0, games/RANK_FULL_GAMES) if gaps[pid] is not None else 0.0
        component_weight = int(changes[pid] is not None)+rank_weight
        support = component_weight/2
        heat = (change_z[pid]+rank_weight*gap_z[pid])/max(1.0, component_weight)
        adjustment = MAX_ADJUSTMENT*support*max(-1, min(1, heat/SATURATION_SD))
        perceived = perceived_value(public, heat, support)
        momentum = (changes[pid] is not None and changes[pid] > 0)
        strong_rank = (games >= RANK_FULL_GAMES and gaps[pid] is not None
                       and gaps[pid] > 0 and gap_z[pid] >= 1)
        tag = ('priced_in' if heat > PRICED_IN_SD else
               'unnoticed' if public is not None and private is not None
               and private-public >= UNNOTICED_MIN_PPG and heat <= 0 else
               'heating' if public is not None and private is not None
               and heat > 0 and private <= public and (momentum or strong_rank) else 'neutral')
        result[pid] = {**lens, 'market_inputs': inputs[pid], **rank_details[pid],
                       'rank_heat_gap': gaps[pid], 'ownership_change_z': change_z[pid],
                       'rank_gap_z': gap_z[pid], 'rank_weight': rank_weight,
                       'market_support': support, 'heat_score': heat,
                       **form_value(perceived, (form or {}).get(pid)), 'market_adjustment': adjustment,
                       'market': tag, 'market_evidence': public_evidence(inputs[pid])}
    return result
