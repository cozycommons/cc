"""Private, offline season shadow. Never imports live simulation or learns parameters.

Availability is sampled for each rostered player and game. Every per-game injury
probability comes from the shared forecast_model.availability rule (ESPN injury-feed
return dates, Personal next-game misses, and the default OUT/DTD rule for every later
date, with pinned hand-set values). Later weeks also cap every player at the
separately labelled historical new-absence rate. A memo of the exact
available set reuses the same legal matching result, never a mean-availability
lineup. Conditional Gaussian game noise is summed analytically, preserving E2's
within-player-week covariance. Player mean draws are shared across the season.
"""
import copy
import hashlib
import json
import logging
import math
import os
import random
from collections import Counter
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from espn.lineup import _match_scheduled, _starting_instances, lineup_slot_counts
from espn.acquisition_limits import matchup_counter
from . import forecast_model as assumptions
from .season_calibration import scale_margins


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def evidence_paths(root=None):
    root = Path(root or os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
    directory = root/'research'/assumptions.SEASON_V2_EVIDENCE_DIRECTORY
    return {key: directory/name for key, name in
            (('fit', 'fit-2025.json'), ('absence', 'absence-diagnostic.json'), ('holdout', 'heldout-2026.json'))}


def sources(root=None):
    paths = evidence_paths(root)
    paths['strength'] = paths['fit'].with_name(assumptions.SEASON_V2_STRENGTH_ADDENDUM)
    return {key: {'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None}
            for key, path in paths.items()}


def load_dispersion(root=None):
    """The frozen TUNE dispersion candidate for the scaled shadow arm, or None when absent."""
    path = evidence_paths(root)['fit'].with_name(assumptions.SEASON_V2_DISPERSION_FILE)
    if not path.is_file():
        return None
    raw = path.read_bytes()
    frozen = json.loads(raw)
    scales = frozen.get('scales') or {}
    if (frozen.get('status') != 'frozen' or frozen.get('arm') != assumptions.SEASON_V2_DISPERSION_ARM
            or set(scales) != {'1w', '2w+'} or any(not finite(v) or v <= 0 for v in scales.values())
            or not isinstance(frozen.get('candidate_sha256'), str) or frozen.get('test_looks') != 0):
        raise ValueError('Invalid frozen dispersion candidate')
    return {'arm': frozen['arm'], 'scales': scales, 'candidate_sha256': frozen['candidate_sha256'],
            'path': str(path), 'sha256': hashlib.sha256(raw).hexdigest()}


def load_minutes(root=None):
    """The frozen minutes slope and prior-season minutes for the v3 minutes shadow, or None when absent.

    beta is the climb's one no-intercept least-squares slope, fitted on 2024-25 only (docs/season-v3-climb.md);
    prior_minutes holds each player's prior-season mean minutes per played game. The file's hash joins the
    parameter sources, so captures with it form their own backtest version.
    """
    path = evidence_paths(root)['fit'].with_name(assumptions.SEASON_V3_MINUTES_FILE)
    if not path.is_file():
        return None
    raw = path.read_bytes()
    frozen = json.loads(raw)
    prior = frozen.get('prior_minutes')
    if (frozen.get('status') != 'frozen' or frozen.get('arm') != assumptions.SEASON_V3_MINUTES_ARM
            or frozen.get('fit_season') != assumptions.SEASON_V3_MINUTES_FIT_SEASON or not finite(frozen.get('beta'))
            or not isinstance(frozen.get('rows'), int) or frozen['rows'] <= 0
            or not isinstance(frozen.get('prior_season'), int) or not isinstance(prior, dict) or not prior
            or any(not isinstance(v, dict) or not finite(v.get('mean')) or v['mean'] <= 0
                   or not isinstance(v.get('games'), int) or v['games'] <= 0 for v in prior.values())):
        raise ValueError('Invalid frozen minutes slope')
    return {'arm': frozen['arm'], 'beta': frozen['beta'], 'rows': frozen['rows'], 'fit_season': frozen['fit_season'],
            'prior_season': frozen['prior_season'], 'prior_minutes': prior,
            'path': str(path), 'sha256': hashlib.sha256(raw).hexdigest()}


def load_parameters(root=None):
    paths = evidence_paths(root)
    raw = {key: path.read_bytes() for key, path in paths.items()}
    fit, absence, heldout = (json.loads(raw[key]) for key in ('fit', 'absence', 'holdout'))
    if (not fit.get('conditional_on_playing') or not heldout.get('conditional_on_playing')
            or not fit.get('noise') or heldout.get('noise', {}).get('status') != 'pass'):
        raise ValueError('Insufficient private conditional-production evidence')
    for horizon in assumptions.SEASON_V2_HORIZONS:
        form = fit['form'][horizon]
        if (fit['horizons'][horizon]['status'] != 'pass' or not form
                or not finite(form['k']) or form['k'] < 0 or form['window_days'] is not None):
            raise ValueError('Season-to-date form requires sufficient all-to-date E1 fit')
    for year in assumptions.SEASON_V2_EVIDENCE_SEASONS:
        row = absence[year]
        bounds = row['per_game_rate']['player_cluster_90']
        if (row['status'] != 'pass' or len(bounds) != 2
                or any(not finite(v) or not 0 <= v <= 1 for v in [row['per_game_rate']['estimate'], *bounds])):
            raise ValueError('Insufficient private absence evidence')
    noise = fit['noise']
    if not finite(noise['sd_scale']) or noise['sd_scale'] <= 0 or not finite(noise['sd_power']):
        raise ValueError('Invalid conditional game noise')
    rho = noise.get('within_player_week_correlation')
    if rho is not None and (not finite(rho) or not -1 <= rho <= 1):
        raise ValueError('Invalid within-week correlation')
    strength_path = paths['fit'].with_name(assumptions.SEASON_V2_STRENGTH_ADDENDUM)
    strength_raw = strength_path.read_bytes() if strength_path.is_file() else None
    strength_sd, strength_label = assumptions.SEASON_V2_STRENGTH_SD, assumptions.SEASON_V2_STRENGTH_LABEL
    if strength_raw is not None:
        strength = json.loads(strength_raw)
        if (strength.get('status') != 'pass' or strength.get('frozen_fit_sha256') != hashlib.sha256(raw['fit']).hexdigest()
                or strength.get('spec_hash') != fit['spec_hash'] or strength.get('sources') != fit['sources']
                or strength.get('heldout_opened') is not False or strength.get('E1_E2_refitted') is not False
                or not finite(strength.get('strength_variance')) or strength['strength_variance'] < 0):
            raise ValueError('Invalid training-only strength addendum')
        strength_sd, strength_label = math.sqrt(strength['strength_variance']), strength['label']
    provenance = {key: {'path': str(paths[key]), 'sha256': hashlib.sha256(value).hexdigest()} for key, value in raw.items()}
    provenance['strength'] = {'path': str(strength_path), 'sha256': hashlib.sha256(strength_raw).hexdigest() if strength_raw else None}
    dispersion = load_dispersion(root)
    provenance['dispersion'] = {'path': dispersion['path'], 'sha256': dispersion['sha256']} if dispersion else None
    try:
        minutes = load_minutes(root)
    except Exception as error:
        # A shadow-only input must never cost the season-v2.1 freeze or trade odds.
        minutes = None
        logging.getLogger(__name__).warning('Season v3 minutes slope unavailable: %s', type(error).__name__)
    provenance['minutes'] = {'path': minutes['path'], 'sha256': minutes['sha256']} if minutes else None
    return {'form': fit['form'], 'noise': noise, 'dispersion': dispersion,
            # The per-player prior table stays out of the freeze; capture_inputs joins it to the roster.
            'minutes': {k: v for k, v in minutes.items() if k != 'prior_minutes'} if minutes else None,
            'correlation': assumptions.SEASON_V2_CORRELATION_DEFAULT if rho is None else rho,
            'correlation_label': 'independence assumed; E2 correlation unavailable' if rho is None else 'E2 within-player-week residual correlation',
            'absence': absence[assumptions.SEASON_V2_CENTRAL_ABSENCE_SEASON]['per_game_rate']['estimate'],
            'absence_sensitivity': [min(absence[y]['per_game_rate']['player_cluster_90'][0] for y in assumptions.SEASON_V2_EVIDENCE_SEASONS),
                                    max(absence[y]['per_game_rate']['player_cluster_90'][1] for y in assumptions.SEASON_V2_EVIDENCE_SEASONS)],
            'sources': provenance, 'strength_sd': strength_sd, 'strength_label': strength_label,
            'strength_basis': 'Training-only MoM assumption; no identified latent strength or held-out validation.' if strength_raw else 'ROS split unavailable; no new fit or held-out look.'}


def roster_inputs(payload, reports=None):
    """Keep explicit point-in-time actuals/GP; missing is never a v1 fallback.

    The prior is the ESPN season projection, else season v1's labelled
    recent-average fallback (forecast_model.season_prior), recorded in prior_source.
    reports: as-of injury-feed reports by player id, frozen beside the inputs.
    """
    from espn.lineup import scoring_items
    items = scoring_items(payload)
    rosters = []
    for team in payload['teams']:
        players = []
        for entry in team['roster']['entries']:
            player = entry['playerPoolEntry']['player']
            actual = [s for s in player.get('stats', []) if s.get('seasonId') == payload['seasonId']
                      and s.get('statSourceId') == 0 and s.get('statSplitTypeId') == 0]
            actual = actual[0] if len(actual) == 1 else {}
            gp = (actual.get('stats') or {}).get(assumptions.SEASON_V2_GP_STAT)
            mean = actual.get('appliedAverage')
            valid = finite(gp) and gp > 0 and finite(mean)
            prior, prior_source = assumptions.season_prior(player, items, payload['seasonId'])
            players.append({'id': player['id'], 'name': player['fullName'], 'pro_team': player.get('proTeamId'),
                            'eligible': copy.deepcopy(player.get('eligibleSlots')), 'slot': entry['lineupSlotId'],
                            'locked': bool(entry.get('playerPoolEntry', {}).get('lineupLocked')),
                            'injury': player.get('injuryStatus', 'UNKNOWN'),
                            'prior': prior, 'prior_source': prior_source,
                            'actual_to_date': mean if valid else None, 'games_played': gp if valid else None,
                            'form': 'on' if valid else 'off: missing point-in-time actuals or games played'})
            if reports and player['id'] in reports:
                players[-1]['injury_report'] = copy.deepcopy(reports[player['id']])
        rosters.append({'id': team['id'], 'name': team.get('name', 'Team'),
                        'record': copy.deepcopy(team['record']['overall']), 'players': players})
    return rosters


def latest_pool(db, account, stamp, day):
    """Strictly prior-day freezes are provably pregame without inventing tipoffs."""
    row = db.execute('SELECT captured_at,content_hash,payload FROM free_agent_snapshots '
                     'WHERE account_id=? AND season=? AND captured_at<? AND scoring_date<? '
                     'ORDER BY captured_at DESC LIMIT 1', (account['id'], account['season'], stamp, day)).fetchone()
    return {'captured_at': row[0], 'sha256': row[1], **json.loads(row[2])} if row else None


def pregame_tipoff(db, account, schedule, day, stamp):
    """Require retained tipoff coverage for every scheduled NBA team, or unknown."""
    expected = set(schedule['days'][day])
    starts = {}
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'lab_forecasts' not in tables:
        return None
    for raw, tipoff in db.execute('SELECT payload,tipoff FROM lab_forecasts WHERE account_id=? AND season=? AND day=?', (account['id'], account['season'], day)):
        row = json.loads(raw)
        if not row.get('captured_at') or datetime.fromisoformat(row['captured_at']) > datetime.fromisoformat(stamp):
            continue
        team = row.get('pro_team_id')
        if team in expected and tipoff:
            parsed = datetime.fromisoformat(tipoff.replace('Z', '+00:00'))
            if team in starts and starts[team] != parsed:
                return None
            starts[team] = parsed
    if not expected <= starts.keys():
        return None
    return min(starts.values()).isoformat() if starts else datetime.combine(
        date.fromisoformat(day)+timedelta(days=1), time.min, ZoneInfo(assumptions.SEASON_V2_PREGAME_ZONE)).isoformat()


def activity_inputs(db, account, payload, result):
    """Season v3 X1's manager activity from the archived feed; no ESPN read.

    act = completed FA/waiver adds strictly before the current matchup's first day
    (Pacific midnight) per elapsed matchup, centred within the league. None when the
    feed or calendar is unavailable; zero for every team before any week has elapsed.
    """
    from . import activity
    window = next((w for w in result.get('calendar') or [] if w['week'] == result.get('matchup_id')), None)
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if window is None or 'league_activity' not in tables:
        return None
    start = datetime.combine(date.fromisoformat(window['start']), time.min, ZoneInfo(assumptions.SEASON_V2_PREGAME_ZONE))
    cutoff = start-timedelta(milliseconds=1)  # manager_profiles counts events at or before its clock.
    events = [json.loads(raw) for (raw,) in db.execute(
        'SELECT payload FROM league_activity WHERE account_id=? AND season=? AND occurred_at<=?',
        (account['id'], account['season'], cutoff.timestamp()*1000))]
    teams = {team['id']: team.get('name', 'Team') for team in payload['teams']}
    elapsed = result['matchup_id']-1
    adds = {row['id']: row['adds'] for row in activity.manager_profiles(events, teams, {}, cutoff)}
    rates = {tid: adds[tid]/elapsed if elapsed else 0.0 for tid in teams}
    mean = sum(rates.values())/len(rates) if rates else 0.0
    sync = db.execute('SELECT payload FROM preferences WHERE key=?',
                      (f"activity_sync:{account['id']}:{account['season']}",)).fetchone() if 'preferences' in tables else None
    return {'cutoff': start.isoformat(), 'elapsed_weeks': elapsed, 'events': len(events),
            'feed_complete': (json.loads(sync[0]) if sync else {}).get('complete'),
            'adds': {str(tid): adds[tid] for tid in teams},
            'adds_per_week_centred': {str(tid): rate-mean for tid, rate in rates.items()}}


def minutes_inputs(db, account, result, rosters, prior_minutes):
    """Season v3 minutes features per rostered player from the public box lines; no ESPN read.

    Only lines observed at or before the capture count (a box read before a pregame capture is a
    finished game). games, trailing and recent are this season's played minutes; prior is the frozen
    prior-season mean, or None when the slope file is absent or the player did not play then.
    None when the box-line table does not exist.
    """
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'breakout_games' not in tables:
        return None
    captured = datetime.fromisoformat(result['captured_at'])
    lines = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account['id'], account['season'])):
        g = json.loads(raw)
        if g.get('unreadable') or g.get('dnp') or not finite(g.get('minutes')) or g['minutes'] <= 0:
            continue
        try:
            tip, observed = (datetime.fromisoformat(g[k].replace('Z', '+00:00')) for k in ('tipoff', 'observed_at'))
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if observed <= captured and tip < captured:
            lines.setdefault(pid, []).append((tip, g['minutes']))
    players = {}
    for team in rosters:
        for p in team['players']:
            played = [m for _, m in sorted(lines.get(p['id'], []))]
            recent = played[-assumptions.SEASON_V3_MINUTES_GAMES:]
            prior = (prior_minutes or {}).get(str(p['id']))
            players[str(p['id'])] = {'games': len(played),
                                     'trailing': sum(played)/len(played) if played else None,
                                     'recent': sum(recent)/len(recent) if recent else None,
                                     'prior': {'mean': prior['mean'], 'games': prior['games']} if prior else None}
    return {'as_of': result['captured_at'], 'source': 'breakout_games', 'players': players}


def capture_inputs(db, account, payload, result, injuries=None, root=None):
    from .injury_feed import reference, reports
    row = db.execute('SELECT payload FROM season_schedules WHERE season=? AND captured_at<=?',
                     (account['season'], result['captured_at'])).fetchone()
    schedule = json.loads(row[0]) if row else None
    # Retain form/eligibility even when a schedule or parameter dependency fails.
    counters = {str(team['id']): matchup_counter(team.get('transactionCounter'),
                payload.get('status', {}).get('currentMatchupPeriod')) for team in payload['teams']}
    inputs = {'rosters': roster_inputs(payload, reports(injuries)), 'schedule': schedule,
              'slot_counts': lineup_slot_counts(payload),
              'used_matchup': {tid: counter['used'] for tid, counter in counters.items()},
              'counter_evidence': counters,
              'pool': latest_pool(db, account, result['captured_at'], result['scoring_date'])}
    inputs['first_tipoff'] = pregame_tipoff(db, account, schedule, result['scoring_date'], result['captured_at']) if schedule else None
    try:
        inputs['activity'] = activity_inputs(db, account, payload, result)
    except Exception as error:
        # A shadow-only input must never cost the season-v2.1 freeze or trade odds.
        inputs['activity'] = None
        logging.getLogger(__name__).warning('Season v3 activity unavailable: %s', type(error).__name__)
    try:
        minutes = load_minutes(root)
        inputs['minutes'] = minutes_inputs(db, account, result, inputs['rosters'], minutes and minutes['prior_minutes'])
    except Exception as error:
        inputs['minutes'] = None
        logging.getLogger(__name__).warning('Season v3 minutes unavailable: %s', type(error).__name__)
    if injuries is not None:
        inputs['injury_feed'] = reference(injuries)
    return inputs


def return_plans(players, schedule, scoring_day):
    """Shared as-of plans by roster index from the full saved NBA schedule."""
    plans, first_games = {}, {}
    for i, player in enumerate(players):
        dates = sorted(d for d, teams in schedule['days'].items() if player['pro_team'] in teams)
        first_games[i] = next((d for d in dates if d >= scoring_day), None)
        plan = assumptions.return_plan(player['injury'], player.get('injury_report'), scoring_day, dates,
                                       full_schedule=True)
        if plan:
            plans[i] = plan
    return plans, first_games


def mean_for(player, parameters, horizon, *, form=True):
    prior = player['prior']
    if not finite(prior):
        raise ValueError('ESPN season projection and season-v1 recent-average fallback missing')
    if not form or player['games_played'] is None:
        return prior
    n, k = player['games_played'], parameters['form'][horizon]['k']
    return (k*prior+n*player['actual_to_date'])/(k+n)


def estimated(rosters):
    """Names on the season-v1 fallback prior; inputs saved before prior_source had none."""
    return sorted(p['name'] for team in rosters for p in team['players']
                  if p.get('prior_source', assumptions.PROJECTION_SOURCE) != assumptions.PROJECTION_SOURCE)


def replacement(pool):
    rows = sorted((p for p in (pool or {}).get('pool', [])
                   if p.get('status') == 'FREEAGENT' and p.get('injury') == 'ACTIVE'
                   and finite(p.get('projection')) and p.get('eligible')),
                  key=lambda p: (-p['projection'], p['id']))
    low, high = assumptions.SEASON_V2_REPLACEMENT_RANKS
    if len(rows) < high:
        return None
    selected = rows[low-1:high]
    eligible = set.intersection(*(set(p['eligible']) for p in selected))
    # The generic replacement inherits only positions every member of the
    # value band can fill. Its vacancy games are conditional, not a stream plan.
    return {'projection': sum(p['projection'] for p in selected)/len(selected),
            'eligible': sorted(eligible), 'ranks': [low, high]} if eligible else None


def available_until(player, day):
    for row in assumptions.SEASON_V2_SEASON_ENDING:
        if row['id'] == player['id'] and row['added'] <= day <= row['until'] and row['source'].startswith('https://'):
            return False
    return True


class DailyLineups:
    """Exact legal matching memo indexed by roster availability and playing set."""
    def __init__(self, players, counts, replacement_player):
        self.players = players
        self.slots = _starting_instances(counts)
        self.capacity = len(self.slots) + counts.get(12, 0)
        self.replacement = replacement_player
        self.memo = {}
        self.baselines = {}

    def selected(self, scheduled, available, active_count, replacement_allowed):
        key = scheduled, available, active_count <= self.capacity, replacement_allowed
        if key in self.memo:
            return self.memo[key]
        candidates = [{'player_id': i, 'eligible_slots': p['eligible']}
                      for i, p in enumerate(self.players) if available & (1 << i)
                      and (p['slot'] != 13 or active_count <= self.capacity)]
        # Starters follow the mean unless a shadow arm supplies an unadjusted lineup priority.
        candidates.sort(key=lambda p: (-self.players[p['player_id']].get('priority', self.players[p['player_id']]['mean']),
                                       self.players[p['player_id']]['id']))
        assignment = _match_scheduled(candidates, self.slots)
        selected = tuple(assignment)
        added = False
        if replacement_allowed and self.replacement:
            if scheduled not in self.baselines:
                all_players = [{'player_id': i, 'eligible_slots': p['eligible']}
                               for i, p in enumerate(self.players) if scheduled & (1 << i)
                               and (p['slot'] != 13 or len(self.players) <= self.capacity)]
                self.baselines[scheduled] = len(_match_scheduled(all_players, self.slots))
            # Preserve rostered starters; the proxy can fill only an absence vacancy.
            if len(selected) < self.baselines[scheduled]:
                empty = list(self.slots)
                for slot in assignment.values():
                    empty.remove(slot)
                added = bool(set(empty) & set(self.replacement['eligible']))
        self.memo[key] = selected, added
        return selected, added


def _availability_law(players, day, current, returned):
    """Exact joint law of independent player Bernoulli draws, without pruning."""
    _, scheduled, probabilities, manual, _ = day
    law = {0: 1.}
    for i, p in probabilities:
        if not manual & (1 << i) or (not current and players[i]['injury'] in {'OUT', 'INJURY_RESERVE'}
                                     and not returned & (1 << i)):
            continue
        changed = {}
        for mask, probability in law.items():
            if p < 1:
                changed[mask] = probability*(1-p)
            if p > 0:
                changed[mask | (1 << i)] = probability*p
        law = changed
    cumulative, total = [], 0.
    for probability in law.values():
        total += probability
        cumulative.append(total)
    return list(law), cumulative


def _packed_lineup(players, lineups, day, current, returned, budget, mask):
    _, scheduled, _, _, replacement_scheduled = day
    active_count = sum(p['injury'] not in {'OUT', 'INJURY_RESERVE'} or
                       (not current and bool(returned & (1 << i))) for i, p in enumerate(players))
    selected, added = lineups.selected(scheduled, mask, active_count, budget > 0 and replacement_scheduled)
    # Four bits per player suffice for a calendar week's <=7 game counters.
    packed = sum(1 << (4*i) for i in selected)
    return packed + ((1 << (4*len(players))) if added else 0)


def _daily_distribution(players, lineups, day, current, returned, budget, proxy):
    """Reference exact enumeration, also used to test the optimized sampler."""
    values, cumulative = _availability_law(players, day, current, returned)
    return [_packed_lineup(players, lineups, day, current, returned, budget, mask) for mask in values], cumulative


def _week_draws(players, lineups, days, current, returned, budget, rng, trials, rho, proxy, distributions, moments, blocks, strength_vectors):
    groups = {}
    for trial, state in enumerate(returned):
        groups.setdefault(state, []).append(trial)
    samples, acquisitions = [0.]*trials, [0]*trials
    has_strength = strength_vectors is not None
    dot = getattr(math, 'sumprod', lambda a, b: sum(x*y for x, y in zip(a, b)))
    for state, indices in groups.items():
        totals = [0]*len(indices)
        for day in days:
            _, scheduled, probabilities, manual, replacement_scheduled = day
            key = scheduled, tuple(probabilities), manual, replacement_scheduled, current, state, budget > 0
            if key not in distributions:
                values, cumulative = _availability_law(players, day, current, state)
                distributions[key] = values, cumulative, {}
            values, cumulative, codes = distributions[key]
            daily = rng.choices(values, cum_weights=cumulative, k=len(indices))
            for mask in set(daily)-codes.keys():
                codes[mask] = _packed_lineup(players, lineups, day, current, state, budget, mask)
            totals = [a+codes[b] for a, b in zip(totals, daily)]
        for trial, packed in zip(indices, totals):
            if packed not in moments:
                mean, variance = 0., 0.
                for first, lookup in blocks:
                    bits = (packed >> (4*first)) & 65535
                    if bits not in lookup:
                        block_mean, block_variance = 0., 0.
                        for offset, p in enumerate(players[first:first+4]):
                            n = (bits >> (4*offset)) & 15
                            block_mean += p['mean']*n
                            block_variance += p['sd']**2*(n+rho*n*(n-1))
                        lookup[bits] = block_mean, block_variance
                    m, v = lookup[bits]
                    mean += m
                    variance += v
                proxy_games = (packed >> (4*len(players))) & 15
                if proxy_games:
                    mean += proxy['projection']*proxy_games
                    variance += proxy['sd']**2*(proxy_games+rho*proxy_games*(proxy_games-1))
                if variance < 0:
                    raise ValueError('E2 correlation yields nonpositive weekly covariance')
                counts = [(packed >> (4*i)) & 15 for i in range(len(players))] if has_strength else None
                moments[packed] = mean, math.sqrt(variance), bool(proxy_games), counts
            mean, sd, acquired, counts = moments[packed]
            if has_strength:
                mean += dot(strength_vectors[trial], counts)
            samples[trial] = rng.gauss(mean, sd)
            acquisitions[trial] = int(acquired)
    return samples, acquisitions


def simulate_scores(inputs, parameters, calendar, current, scoring_day, *, trials, seed, absence, out_later,
                    form=True, horizon='ROS', stop_week=None):
    """out_later: the default OUT rule's later per-game play value (hand-set central)."""
    rng = random.Random(seed)
    teams = inputs['rosters']
    proxy = replacement(inputs['pool'])
    if proxy:
        proxy['sd'] = parameters['noise']['sd_scale'] * max(1, abs(proxy['projection']))**parameters['noise']['sd_power']
    draws = [[[0.0]*trials for _ in teams] for _ in calendar]
    used = {t['id']: inputs.get('used_matchup', {}).get(str(t['id'])) for t in teams}
    if (inputs['pool'] or {}).get('matchup_id') == current:
        for t in inputs['pool'].get('teams', []):
            if used.get(t['id']) is None:
                used[t['id']] = t.get('used_matchup')
    availability_inputs, form_inputs, acquisition_max = [], [], []
    for side, team in enumerate(teams):
        players = copy.deepcopy(team['players'])
        for player in players:
            if not player['eligible'] or player['injury'] not in {'ACTIVE', 'DAY_TO_DAY', 'OUT', 'INJURY_RESERVE'}:
                raise ValueError('Unknown player eligibility or status')
            player['mean'] = mean_for(player, parameters, horizon, form=form)
            player['sd'] = parameters['noise']['sd_scale'] * max(1, abs(player['mean']))**parameters['noise']['sd_power']
            player['strength'] = [rng.gauss(0, parameters['strength_sd']) for _ in range(trials)] if parameters['strength_sd'] else [0.0]*trials
            form_inputs.append({k: player[k] for k in ('id', 'prior', 'actual_to_date', 'games_played', 'form', 'mean')})
        strength_vectors = list(zip(*(p['strength'] for p in players))) if parameters['strength_sd'] else None
        plans, first_games = return_plans(players, inputs['schedule'], scoring_day)
        lineups = DailyLineups(players, inputs['slot_counts'], proxy)
        # No separate return hazard: OUT players' games follow the shared rule, so
        # every player can be drawn and counts toward later-week roster capacity.
        returned = [(1 << len(players))-1]*trials
        distributions, moments = {}, {}
        blocks = [(first, {}) for first in range(0, len(players), 4)]
        max_adds = []
        for week, window in enumerate(calendar, 1):
            if (stop_week is not None and week > stop_week) or window['end'] < scoring_day:
                continue
            future = window['start'] > calendar[current-1]['end']
            # Missing acquisition use => no current replacement credit; never grants seven by assumption.
            budget = assumptions.SEASON_V2_ADD_CAP if future else max(0, assumptions.SEASON_V2_ADD_CAP-used[team['id']]) if finite(used.get(team['id'])) else 0
            days = []
            for offset in range((date.fromisoformat(window['end'])-date.fromisoformat(window['start'])).days+1):
                day = (date.fromisoformat(window['start'])+timedelta(days=offset)).isoformat()
                if day < scoring_day:
                    continue
                playing = inputs['schedule']['days'][day]
                scheduled, manual, probabilities = 0, 0, []
                for i, player in enumerate(players):
                    if player['pro_team'] not in playing:
                        continue
                    scheduled |= 1 << i
                    if available_until(player, day):
                        manual |= 1 << i
                    hand = assumptions.SEASON_V2_CURRENT_PLAY
                    p = assumptions.availability(player['injury'], day, scoring_day, next_game=first_games[i] == day,
                                                 plan=plans.get(i),
                                                 active=(assumptions.active_probability(day, scoring_day)
                                                         if player['injury'] == 'ACTIVE' and hand['ACTIVE'] == assumptions.ACTIVE_PLAY
                                                         else hand['ACTIVE']),
                                                 dtd=hand['DAY_TO_DAY'],
                                                 out_return=out_later)['p_play']
                    if future:
                        p = min(p, 1-absence)  # Historical new-absence rate, applied to everyone.
                    if player['slot'] == 13 and not future:
                        p = 0  # Current IR cannot be activated by the shadow.
                    probabilities.append((i, p))
                days.append((day, scheduled, probabilities, manual, bool(proxy)))
            scores, acquisitions = _week_draws(players, lineups, days, not future, returned,
                                                budget, rng, trials, parameters['correlation'], proxy, distributions, moments, blocks, strength_vectors)
            draws[week-1][side] = scores
            max_adds.append(max(acquisitions, default=0))
        availability_inputs.append({'team_id': team['id'], 'used_matchup': used.get(team['id']),
                                    'current': assumptions.SEASON_V2_CURRENT_AVAILABILITY, 'future_play': 1-absence,
                                    'out_later': out_later,
                                    'return_plans': {str(players[i]['id']): plan for i, plan in sorted(plans.items())},
                                    'sources': {str(p['id']): {'status': p['injury'],
                                                               'availability_source': plans[i]['availability_source'] if i in plans else 'default',
                                                               'rule': plans[i]['rule'] if i in plans else 'default'}
                                                for i, p in enumerate(players) if p['injury'] != 'ACTIVE' or i in plans}})
        acquisition_max.append({'team_id': team['id'], 'max_by_week': max_adds})
    return draws, {'form_inputs': form_inputs, 'availability_inputs': availability_inputs,
                   'acquisition_max': acquisition_max, 'replacement': proxy and {k: proxy[k] for k in ('projection', 'eligible', 'ranks')},
                   'replacement_label': assumptions.SEASON_V2_REPLACEMENT_LABEL,
                   'pool_source': {k: inputs['pool'][k] for k in ('captured_at', 'sha256', 'coverage')} if inputs['pool'] else None}


def summarize(teams, draws, pairs, rules, current, fixed, *, trials, margin_scale=None, margin_shift=None):
    """Record/seeding/bracket rules match season-v1; inputs and scores stay separate.

    margin_scale widens each regular-season matchup's margin draws about their mean
    before deciding wins; points-for and playoff rounds stay raw. A number applies
    to every week (season-v2.1's window band); a {week: scale} mapping gives each
    week its own scale (the season v3 week-offset bands). margin_shift(a, b) adds
    a constant to every trial of a's margin over b before scaling (season v3 X1).
    """
    count, playoffs = len(teams), rules['playoffs']
    scaled = {}
    if margin_scale is not None:
        for week, pairings in pairs.items():
            scale = margin_scale[week] if isinstance(margin_scale, dict) else margin_scale
            for a, b in pairings:
                bank = fixed[a]-fixed[b] if week == current else 0
                if margin_shift is not None:
                    bank += margin_shift(a, b)
                margins = [draws[week-1][a][t]-draws[week-1][b][t]+bank for t in range(trials)]
                scaled[week, a, b] = scale_margins([margins], scale)[0]
    wins_samples = [[] for _ in teams]
    seeds = [[0]*playoffs for _ in teams]
    places = [[0]*count for _ in teams]
    weekly = [[sum(values)/trials for values in week] for week in draws]
    probabilities = {}
    order = [0, 1]
    while len(order) < playoffs:
        size = len(order)*2
        order = [v for old in order for v in (old, size-1-old)]
    for trial in range(trials):
        wins = [t['record']['wins']+.5*t['record'].get('ties', 0) for t in teams]
        played = [sum(t['record'].get(k, 0) for k in ('wins', 'losses', 'ties')) for t in teams]
        points = [t['record']['pointsFor'] for t in teams]
        for week, pairings in pairs.items():
            scores = [draws[week-1][i][trial] + (fixed[i] if week == current else 0) for i in range(count)]
            for a, b in pairings:
                if scaled:
                    margin = scaled[week, a, b][trial]
                    y = .5 if margin == 0 else float(margin > 0)
                else:
                    y = .5 if scores[a] == scores[b] else float(scores[a] > scores[b])
                wins[a] += y
                wins[b] += 1-y
                played[a] += 1
                played[b] += 1
                key = f'{week}:{teams[a]["id"]}:{teams[b]["id"]}'
                probabilities[key] = probabilities.get(key, 0)+y/trials
            points = [p+s for p, s in zip(points, scores)]
        standing = sorted(range(count), key=lambda i: (-wins[i]/max(1, played[i]), -points[i], teams[i]['id']))
        for i in range(count):
            wins_samples[i].append(wins[i])
        for rank, i in enumerate(standing):
            if rank < playoffs:
                seeds[i][rank] += 1
            else:
                places[i][rank] += 1
        seed_rank = {i: rank for rank, i in enumerate(standing)}
        alive = [standing[i] for i in order]
        semifinal_losers = []
        week = rules['regular']
        while len(alive) > 1:
            totals = [sum(draws[w][i][trial] for w in range(week, week+rules['length'])) for i in range(count)]
            week += rules['length']
            def advance(a, b):
                return (a, b) if (totals[a], -seed_rank[a]) >= (totals[b], -seed_rank[b]) else (b, a)
            winners, losers = zip(*(advance(a, b) for a, b in zip(alive[::2], alive[1::2])))
            if len(alive) == 2:
                places[winners[0]][0] += 1
                places[losers[0]][1] += 1
                if semifinal_losers:
                    third, fourth = advance(*semifinal_losers)
                    places[third][2] += 1
                    places[fourth][3] += 1
            elif len(alive) == 4:
                semifinal_losers = losers
            else:
                for rank, i in enumerate(sorted(losers, key=seed_rank.get), len(alive)//2):
                    places[i][rank] += 1
            alive = winners
    output = []
    for i, team in enumerate(teams):
        ordered = sorted(wins_samples[i])
        output.append({'id': team['id'], 'name': team['name'], 'expected_wins': sum(ordered)/trials,
                       'wins_range_80': [ordered[min(trials-1, int(q*trials))] for q in assumptions.SEASON_V2_QUANTILES],
                       'playoff_pct': sum(seeds[i])*100/trials, 'title_pct': places[i][0]*100/trials,
                       'place_pct': [n*100/trials for n in places[i]], 'seed_pct': [n*100/trials for n in seeds[i]]})
    return {'teams': output, 'weekly_means': weekly, 'win_probabilities': probabilities}


def season_v3_arm(arm, inputs, draws, pairs, rules, current, fixed, trials, horizon_forecasts):
    """One frozen season v3 shadow arm on the shared no-replacement draws, or None without its inputs.

    Each matchup's probability depends only on its own week-offset band, so every
    horizon view slices the one ROS summary. Fills horizon_forecasts[h][arm] for each
    complete horizon (a truncated 4w is outside TUNE) and returns the ROS teams.
    """
    spec = assumptions.SEASON_V3_ARMS[arm]
    shift = None
    if spec['gamma']:
        act = (inputs.get('activity') or {}).get('adds_per_week_centred')
        ids = [team['id'] for team in inputs['rosters']]
        if act is None or any(str(i) not in act for i in ids):
            return None
        rates = [act[str(i)] for i in ids]
        def shift(a, b):
            return spec['gamma']*(rates[a]-rates[b])
    regular = {w: p for w, p in pairs.items() if w <= rules['regular']}
    scales = {w: spec['scales'][assumptions.season_v3_band(w, current)] for w in regular}
    summary = summarize(inputs['rosters'], draws, regular, rules, current, fixed, trials=trials,
                        margin_scale=scales, margin_shift=shift)
    for horizon in assumptions.SEASON_V2_HORIZONS:
        weeks = assumptions.SEASON_V2_WEEKS[horizon]
        if weeks is not None and current+weeks-1 > rules['regular']:
            continue
        stop = rules['regular'] if weeks is None else current+weeks-1
        horizon_forecasts[horizon][arm] = {
            'weekly_means': summary['weekly_means'],
            'win_probabilities': {k: p for k, p in summary['win_probabilities'].items() if int(k.split(':')[0]) <= stop}}
    return {'teams': summary['teams'], 'label': spec['label'], 'scales': spec['scales'], 'gamma': spec['gamma'],
            'shortlist_sha256': assumptions.SEASON_V3_SHORTLIST_SHA256,
            **({'activity': inputs['activity']} if spec['gamma'] else {})}


def minutes_ratio(feature, beta, k):
    """clamp(m_hat / m_E1) for one player, or None before five played games.

    m_E1 blends the prior-season mean with this season's trailing mean by E1's ROS weight k (trailing
    only without a prior); m_hat = m_E1 + beta (recent - m_E1). The same rule the climb accepted.
    """
    if not feature or feature['games'] < assumptions.SEASON_V3_MINUTES_GAMES:
        return None
    trailing, recent, prior = feature['trailing'], feature['recent'], feature.get('prior')
    base = (k*prior['mean']+feature['games']*trailing)/(k+feature['games']) if prior else trailing
    if base <= 0:
        return None
    return min(assumptions.SEASON_V3_MINUTES_CLAMP[1], max(assumptions.SEASON_V3_MINUTES_CLAMP[0], (base+beta*(recent-base))/base))


def minutes_rosters(inputs, parameters):
    """Rosters with the minutes ratio applied, and the ratios by player id.

    prior and actual_to_date scale together so every horizon's E1 mean moves by the ratio. Each
    adjusted player keeps the unadjusted ROS E1 mean as `priority`, so daily lineups order starters
    as season-v2.1 does (the climb's truth manager kept E1's priorities); availability is untouched.
    """
    features, beta, k = inputs['minutes']['players'], parameters['minutes']['beta'], parameters['form']['ROS']['k']
    rosters, ratios = copy.deepcopy(inputs['rosters']), {}
    for team in rosters:
        for p in team['players']:
            ratio = minutes_ratio(features.get(str(p['id'])), beta, k)
            if ratio is None:
                continue
            ratios[str(p['id'])] = ratio
            p['priority'] = mean_for(p, parameters, 'ROS')
            p['prior'] = p['prior']*ratio
            if p['actual_to_date'] is not None:
                p['actual_to_date'] = p['actual_to_date']*ratio
    return rosters, ratios


def season_v3_minutes_arm(inputs, parameters, result, pairs, rules, current, fixed, horizon_forecasts):
    """season-v2.1 with the minutes adjustment on its means, or None without the slope file or features.

    One extra no-replacement simulation on minutes_rosters, summarized with season-v2.1's own
    scales. Fills horizon_forecasts[h][arm] for each complete horizon.
    """
    minutes, dispersion = parameters.get('minutes'), parameters.get('dispersion')
    features = (inputs.get('minutes') or {}).get('players')
    if not minutes or not dispersion or features is None:
        return None
    rosters, ratios = minutes_rosters(inputs, parameters)
    draws, _ = simulate_scores({**inputs, 'rosters': rosters, 'pool': None}, parameters, result['calendar'], current,
                               result['scoring_date'], trials=result['trials'], seed=result['seed'],
                               absence=parameters['absence'], out_later=assumptions.SEASON_V2_CURRENT_PLAY['OUT_later'])
    teams = None
    for horizon in assumptions.SEASON_V2_HORIZONS:
        weeks = assumptions.SEASON_V2_WEEKS[horizon]
        if weeks is not None and current+weeks-1 > rules['regular']:
            continue  # A truncated 4w is outside the climb's TUNE, as it is outside season-v2.1's.
        stop = rules['regular'] if weeks is None else current+weeks-1
        horizon_pairs = {w: p for w, p in pairs.items() if w <= stop}
        band = '1w' if len(horizon_pairs) == 1 else '2w+'
        summary = summarize(inputs['rosters'], draws, horizon_pairs, rules, current, fixed,
                            trials=result['trials'], margin_scale=dispersion['scales'][band])
        horizon_forecasts[horizon][assumptions.SEASON_V3_MINUTES_ARM] = {
            **{k: summary[k] for k in ('weekly_means', 'win_probabilities')}, 'band': band}
        if horizon == 'ROS':
            teams = summary['teams']
    return {'teams': teams, 'label': assumptions.SEASON_V3_ARMS[assumptions.SEASON_V3_MINUTES_ARM]['label'],
            'candidate_sha256': dispersion['candidate_sha256'], 'slope_sha256': minutes['sha256'],
            'adjusted_players': len(ratios), 'ratios': ratios, 'as_of': inputs['minutes'].get('as_of')}


def forecast(inputs, result, fixed, *, parameters=None, root=None):
    parameters = parameters or load_parameters(root)
    current = result['matchup_id']
    rules = inputs['rules']
    if current > rules['regular']:
        raise ValueError('Playoff captures require observed-round conditioning; shadow unavailable')
    # A nonzero current-day bank cannot be safely resimulated without game-clock inputs.
    if not inputs.get('schedule'):
        raise ValueError('Saved daily schedule unavailable')
    if (inputs.get('today_started') or not inputs.get('first_tipoff')
            or datetime.fromisoformat(result['captured_at']) >= datetime.fromisoformat(inputs['first_tipoff'])):
        raise ValueError('Current-day games have started; complete remaining-game inputs unavailable')
    pairs = {int(k): v for k, v in inputs['pairings'].items()}
    # The worker receives the job through JSON, which turns the integer slot ids into strings; the
    # legal-slot matcher compares them with each player's integer eligible slots.
    inputs = {**inputs, 'slot_counts': {int(k): v for k, v in inputs['slot_counts'].items()}}
    central_out = assumptions.SEASON_V2_CURRENT_PLAY['OUT_later']
    scenarios = [('central', parameters['absence'], central_out),
                 *[(f'out_later_{p}', parameters['absence'], p) for p in assumptions.SEASON_V2_OUT_LATER_SENSITIVITY],
                 *[(name, p, central_out) for name, p in zip(('absence_low', 'absence_high'), parameters['absence_sensitivity'])]]
    output = {}
    for name, absence, out_later in scenarios:
        scenario_trials = result['trials'] if name == 'central' else min(result['trials'], assumptions.SEASON_V2_SENSITIVITY_TRIALS)
        draws, metadata = simulate_scores(inputs, parameters, result['calendar'], current, result['scoring_date'],
                                          trials=scenario_trials, seed=result['seed'], absence=absence, out_later=out_later)
        output[name] = {**summarize(inputs['rosters'], draws, pairs, rules, current, fixed, trials=scenario_trials),
                        'trials': scenario_trials, 'absence_rate': absence, 'out_later': out_later}
        if name == 'central':
            central_metadata = metadata
    # ESPN-only comparison shares availability/lineup/noise and omits only form.
    form_off = all(p['games_played'] is None for team in inputs['rosters'] for p in team['players'])
    if form_off:
        espn = {k: output['central'][k] for k in ('teams', 'weekly_means', 'win_probabilities')}
    else:
        draws, _ = simulate_scores(inputs, parameters, result['calendar'], current, result['scoring_date'],
                                   trials=result['trials'], seed=result['seed'], absence=parameters['absence'],
                                   out_later=central_out, form=False)
        espn = summarize(inputs['rosters'], draws, pairs, rules, current, fixed, trials=result['trials'])
    horizon_forecasts = {'ROS': {'v2': output['central'], 'espn_only': espn}}
    for horizon in ('1w', '4w'):
        stop = min(rules['regular'], current+assumptions.SEASON_V2_WEEKS[horizon]-1)
        short_pairs = {w: p for w, p in pairs.items() if w <= stop}
        if form_off or parameters['form'][horizon] == parameters['form']['ROS']:
            short = output['central']
        else:
            draws, _ = simulate_scores(inputs, parameters, result['calendar'], current, result['scoring_date'],
                                       trials=result['trials'], seed=result['seed'], absence=parameters['absence'],
                                       out_later=central_out, horizon=horizon, stop_week=stop)
            short = summarize(inputs['rosters'], draws, short_pairs, rules, current, fixed, trials=result['trials'])
        horizon_forecasts[horizon] = {'v2': {k: short[k] for k in ('weekly_means', 'win_probabilities')},
                                     'espn_only': {k: espn[k] for k in ('weekly_means', 'win_probabilities')}}
    scaled = None
    dispersion = parameters.get('dispersion')
    # season-v2.1 and the season v3 shadows share one no-replacement mean table for every horizon.
    draws, _ = simulate_scores({**inputs, 'pool': None}, parameters, result['calendar'], current, result['scoring_date'],
                               trials=result['trials'], seed=result['seed'], absence=parameters['absence'],
                               out_later=central_out)
    if dispersion:
        # The frozen TUNE candidate.
        for horizon in assumptions.SEASON_V2_HORIZONS:
            weeks = assumptions.SEASON_V2_WEEKS[horizon]
            if weeks is not None and current+weeks-1 > rules['regular']:
                continue  # TUNE scored only complete fixed horizons; a truncated 4w is outside it.
            stop = rules['regular'] if weeks is None else current+weeks-1
            horizon_pairs = {w: p for w, p in pairs.items() if w <= stop}
            band = '1w' if len(horizon_pairs) == 1 else '2w+'
            summary = summarize(inputs['rosters'], draws, horizon_pairs, rules, current, fixed,
                                trials=result['trials'], margin_scale=dispersion['scales'][band])
            horizon_forecasts[horizon]['v2_scaled'] = {**{k: summary[k] for k in ('weekly_means', 'win_probabilities')},
                                                       'band': band}
            if horizon == 'ROS':
                scaled = {'teams': summary['teams'], 'label': assumptions.SEASON_V2_DISPERSION_LABEL,
                          'candidate_sha256': dispersion['candidate_sha256'], 'band': band}
    v3 = {arm: season_v3_arm(arm, inputs, draws, pairs, rules, current, fixed, result['trials'], horizon_forecasts)
          for arm in assumptions.SEASON_V3_ARMS if arm != assumptions.SEASON_V3_MINUTES_ARM}
    v3[assumptions.SEASON_V3_MINUTES_ARM] = season_v3_minutes_arm(inputs, parameters, result, pairs, rules, current, fixed,
                                                      horizon_forecasts)
    return {'version': assumptions.SEASON_V2_VERSION, 'label': assumptions.SEASON_V2_LABEL,
            'availability_version': assumptions.availability_version(),
            'implementation_sha256': hashlib.sha256(Path(__file__).read_bytes()+Path(assumptions.__file__).read_bytes()).hexdigest(),
            'assumptions': {name: value for name, value in vars(assumptions).items() if name.startswith('SEASON_V2_')},
            'range_label': assumptions.SEASON_V2_RANGE_LABEL, 'champion': assumptions.SEASON_V2_CHAMPION,
            'captured_at': result['captured_at'], 'scoring_date': result['scoring_date'],
            'roster_version': result['roster_version'], 'trials': result['trials'], 'seed': result['seed'],
            'parameters': parameters, 'absence_label': assumptions.SEASON_V2_ABSENCE_LABEL,
            'out_later_label': assumptions.SEASON_V2_OUT_LATER_LABEL, 'sensitivity_monte_carlo': 'Sensitivity estimates use at most 1,000 trials; worst-case binomial Monte Carlo SE is 1.6 percentage points at 1,000 trials.', 'form_label': assumptions.SEASON_V2_TRANSFER_LABEL,
            'strength_label': parameters['strength_label'], 'sensitivities': output,
            'teams': output['central']['teams'], 'espn_only': espn, 'horizon_forecasts': horizon_forecasts,
            'v2_scaled': scaled, **v3, 'estimated': estimated(inputs['rosters']),
            'estimated_label': assumptions.SEASON_V2_ESTIMATED_LABEL,
            'noise_label': 'E2 conditional game noise; 4-week and rest-of-season interval coverage unmeasured.',
            'replacement_scope': 'Assumption: one generic replacement hold per team per matchup; games only in compatible absence vacancies; availability conditional.',
            **central_metadata}


def private_report(db):
    """Minimal display contract: expose results only, never private fitted values."""
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'season_replays' not in tables:
        return None
    if 'accounts' not in tables:
        return None
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return None
    row = db.execute('SELECT payload FROM season_replays WHERE account_id=? AND season=? ORDER BY captured_at DESC LIMIT 1', accounts[0]).fetchone()
    shadow = json.loads(row[0]).get('season_v2') if row else None
    if shadow is None:
        return None
    return {key: shadow[key] for key in ('version', 'label', 'range_label', 'captured_at', 'roster_version', 'teams')}


def forecast_choice(store, account_id):
    """The owner switch: season-v2.1 leads the private season forecasts unless rolled back."""
    choice = (store.get_preference(f'season_forecast:{account_id}') or {}).get('private')
    return choice if choice in assumptions.SEASON_FORECASTS else assumptions.SEASON_V21_VERSION


def set_forecast_choice(store, account_id, choice, now):
    if choice not in assumptions.SEASON_FORECASTS:
        raise ValueError('Unknown season forecast')
    store.set_preference(f'season_forecast:{account_id}', {'private': choice, 'set_at': now.isoformat()})
    return forecast_choice(store, account_id)


def approved_candidate(dispersion):
    """None when `dispersion` is the owner-approved season-v2.1 candidate, else why not.

    Freezes saved before the arm was recorded carry no `arm`; load_dispersion
    accepted only the approved arm, and the pinned candidate hash still applies.
    """
    if not dispersion:
        return 'season-v2.1 scale file missing'
    if dispersion.get('arm', assumptions.SEASON_V2_DISPERSION_ARM) != assumptions.SEASON_V2_DISPERSION_ARM:
        return 'dispersion arm is not the approved season-v2.1 candidate'
    if dispersion.get('candidate_sha256') != assumptions.SEASON_V21_CANDIDATE_SHA256:
        return 'dispersion candidate is not the approved season-v2.1 candidate'
    if dispersion.get('scales') != assumptions.SEASON_V21_SCALES:
        return 'dispersion scales are not the approved season-v2.1 scales'
    return None


class CandidateMismatch(ValueError):
    """The loaded dispersion file is not the approved season-v2.1 candidate."""


def fallback(reason):
    return {'version': 'season-v1', 'label': assumptions.SEASON_V1_FALLBACK_LABEL, 'fallback': True, 'reason': reason}


def promoted(store, account_id, season, live, now):
    """Prefer the live freeze; retain a validated pregame freeze within its matchup.

    Holding changes the display's as-of time, never the inputs of a simulation.
    Each held shadow must match its own archived capture and the live roster.
    """
    if forecast_choice(store, account_id) != assumptions.SEASON_V21_VERSION:
        return fallback('Rolled back by the owner to season-v1.')
    if not live.get('captured_at') or not live.get('roster_version'):
        return fallback('No season capture yet.')
    row = store.db.execute('SELECT payload FROM season_replays WHERE account_id=? AND season=? AND captured_at=?',
                           (account_id, season, live['captured_at'])).fetchone()
    current = (_promoted_capture(json.loads(row[0]), live, now) if row else
               fallback('season-v2.1 is still computing for this capture.'))
    if not current['fallback']:
        return current
    # Never carry odds across a matchup boundary, even if the live job is stale.
    week = next((w for w in live.get('calendar', []) if w['week'] == live.get('matchup_id')), None)
    if not week or not week['start'] <= assumptions.scoring_date(now) <= week['end']:
        return current
    rows = store.db.execute(
        'SELECT captured_at,payload FROM season_replays WHERE account_id=? AND season=? AND matchup_id=? '
        'AND captured_at<=? ORDER BY captured_at DESC',
        (account_id, season, live['matchup_id'], live['captured_at']))
    for stamp, raw in rows:
        evidence = json.loads(raw)
        if (evidence.get('captured_at') != stamp or evidence.get('matchup_id') != live['matchup_id']
                or evidence.get('roster_version') != live['roster_version']):
            continue
        held = _promoted_capture(evidence, {**live, 'captured_at': stamp}, now, held=True)
        if not held['fallback']:
            return held
    return current


def _promoted_capture(evidence, live, now, *, held=False):
    shadow = evidence.get('season_v2')
    if not shadow:
        from .jobs import scrub
        reason = evidence.get('season_v2_failure_message') or evidence.get('season_v2_failure') or 'not computed'
        return fallback(f"season-v2.1 unavailable for this capture ({scrub(reason)}).")
    scaled = shadow.get('v2_scaled')
    if not scaled:
        return fallback('season-v2.1 scale file missing for this capture.')
    rejected = approved_candidate((shadow.get('parameters') or {}).get('dispersion'))
    if not rejected and scaled.get('candidate_sha256') != assumptions.SEASON_V21_CANDIDATE_SHA256:
        rejected = 'saved arm is not the approved season-v2.1 candidate'
    if rejected:
        return fallback(f'{rejected}.')
    if shadow.get('captured_at') != live['captured_at'] or shadow.get('roster_version') != live['roster_version']:
        return fallback('season-v2.1 freeze does not match the current roster.')
    tipoff = (evidence.get('season_v2_inputs') or {}).get('first_tipoff')
    captured = datetime.fromisoformat(shadow['captured_at'])
    if (not tipoff or (evidence.get('season_v2_inputs') or {}).get('today_started')
            or captured >= datetime.fromisoformat(tipoff)
            or shadow.get('scoring_date') != assumptions.scoring_date(captured)
            or (held and shadow.get('scoring_date') != evidence.get('scoring_date'))
            or captured > now):
        return fallback('season-v2.1 freeze lacks valid pregame capture proof.')
    if not held:
        if shadow.get('scoring_date') != assumptions.scoring_date(now):
            return fallback("season-v2.1 freeze is from an earlier day; waiting for today's pregame capture.")
        if now >= datetime.fromisoformat(tipoff):
            return fallback("Today's games have started; no valid pregame season-v2.1 capture for this matchup.")
    label = assumptions.SEASON_V21_LABEL
    if held:
        local = captured.astimezone(ZoneInfo('America/Los_Angeles'))
        label += f" as of {local.strftime('%b %-d, %-I:%M %p')} pregame"
    keys = ('id', 'name', 'expected_wins', 'wins_range_80', 'playoff_pct', 'title_pct', 'place_pct')
    four = (shadow['horizon_forecasts'].get('4w') or {}).get('v2_scaled')
    ours = live.get('our_team_id')
    matchups = []
    for key, p in sorted((four or {}).get('win_probabilities', {}).items(), key=lambda kv: int(kv[0].split(':')[0])):
        week, a, b = (int(v) for v in key.split(':'))
        if ours in (a, b):
            matchups.append({'week': week, 'opponent_id': b if a == ours else a, 'win_pct': 100*(p if a == ours else 1-p)})
    return {'version': assumptions.SEASON_V21_VERSION, 'label': label, 'fallback': False, 'held_pregame': held,
            'promotion': assumptions.SEASON_V21_PROMOTION, 'captured_at': shadow['captured_at'],
            'roster_version': shadow['roster_version'], 'range_label': assumptions.SEASON_V2_RANGE_LABEL,
            'candidate_sha256': scaled.get('candidate_sha256'),
            'teams': [{key: team[key] for key in keys} for team in scaled['teams']],
            # Season v3 shadows for the eye test only: never the headline, trade odds or a gate.
            'shadows': [{'arm': arm,
                         'teams': [{k: t[k] for k in ('id', 'expected_wins', 'playoff_pct', 'title_pct')} for t in shadow[arm]['teams']]}
                        for arm in assumptions.SEASON_V3_ARMS if (shadow.get(arm) or {}).get('teams')],
            # Null when the season ends inside four weeks: a truncated horizon was never scored.
            'four_week': {'matchups': matchups, 'expected_wins': sum(m['win_pct'] for m in matchups)/100} if four else None}


def today_started(payload, rosters, matchup_id):
    """Current-day points or locks need game-clock inputs season-v2 never retains."""
    period = str(payload['scoringPeriodId'])
    return any(p['locked'] for t in rosters for p in t['players']) or any(
        (side.get('pointsByScoringPeriod') or {}).get(period, 0) != 0
        for match in payload.get('schedule', []) if match['matchupPeriodId'] == matchup_id
        for side in (match.get('home', {}), match.get('away', {})))


class PlayoffOdds:
    """season-v2.1 ROS playoff odds for trade checks: the frozen no-replacement arm and scales.

    Each team draws from its own seed, so a swap redraws only the changed
    teams and every other team keeps common random numbers. Fails closed
    (raises) whenever the season-v2 forecast itself would.
    """
    def __init__(self, db, account, payload, *, calendar, current, scoring_date, now, rules, pairs, fixed,
                 trials, seed, injuries=None, parameters=None):
        parameters = parameters or load_parameters()
        if not parameters.get('dispersion'):
            raise FileNotFoundError('season-v2.1 scale file missing')
        rejected = approved_candidate(parameters['dispersion'])
        if rejected:
            raise CandidateMismatch(rejected)
        if current > rules['regular']:
            raise ValueError('Playoff captures require observed-round conditioning')
        stamp = {'captured_at': now.isoformat(), 'scoring_date': scoring_date}
        inputs = capture_inputs(db, account, payload, stamp, injuries)
        if not inputs['schedule']:
            raise ValueError('Saved daily schedule unavailable')
        if (today_started(payload, inputs['rosters'], current) or not inputs['first_tipoff']
                or now >= datetime.fromisoformat(inputs['first_tipoff'])):
            raise ValueError('Current-day games have started')
        from .injury_feed import reports
        self.reports = reports(injuries)
        self.inputs, self.parameters, self.calendar = {**inputs, 'pool': None}, parameters, calendar
        self.current, self.scoring_date, self.rules, self.pairs = current, scoring_date, rules, pairs
        self.fixed, self.trials, self.seed = list(fixed or [0.0]*len(payload['teams'])), trials, seed
        horizon_pairs = {w: p for w, p in pairs.items() if w <= rules['regular']}
        self.scale = parameters['dispersion']['scales']['1w' if len(horizon_pairs) == 1 else '2w+']
        self.rosters = inputs['rosters']
        self.draws = [self._team_draws(team) for team in self.rosters]
        self.before = self.odds(self.rosters, self.draws)

    def _team_draws(self, roster):
        seed = int.from_bytes(hashlib.sha256(f'{self.seed}:{roster["id"]}'.encode()).digest()[:8], 'big')
        draws, _ = simulate_scores({**self.inputs, 'rosters': [roster]}, self.parameters, self.calendar,
                                   self.current, self.scoring_date, trials=self.trials, seed=seed,
                                   absence=self.parameters['absence'],
                                   out_later=assumptions.SEASON_V2_CURRENT_PLAY['OUT_later'])
        return [week[0] for week in draws]

    def outcomes(self, rosters, team_draws):
        """{team id: {playoff_pct, title_pct}} for these rosters and per-team draws."""
        draws = [[team_draws[i][w] for i in range(len(rosters))] for w in range(len(self.calendar))]
        summary = summarize(rosters, draws, self.pairs, self.rules, self.current, self.fixed,
                            trials=self.trials, margin_scale=self.scale)
        return {t['id']: {'playoff_pct': t['playoff_pct'], 'title_pct': t['title_pct']} for t in summary['teams']}

    def odds(self, rosters, team_draws):
        return {tid: o['playoff_pct'] for tid, o in self.outcomes(rosters, team_draws).items()}

    def rosters_for(self, payload):
        return roster_inputs(payload, self.reports)

    def with_payload(self, payload):
        result = copy.copy(self)
        result.rosters = self.rosters_for(payload)
        result.draws = [self._team_draws(team) for team in result.rosters]
        result.before = result.odds(result.rosters, result.draws)
        return result

    def _swapped(self, swapped, changed_ids):
        changed = {t['id']: t for t in self.rosters_for({**swapped, 'teams': [t for t in swapped['teams'] if t['id'] in changed_ids]})}
        rosters = [changed.get(t['id'], t) for t in self.rosters]
        return rosters, [self._team_draws(t) if t['id'] in changed else d for t, d in zip(rosters, self.draws)]

    def check(self, swapped, changed_ids):
        return self.odds(*self._swapped(swapped, changed_ids))

    def check_outcomes(self, swapped, changed_ids):
        return self.outcomes(*self._swapped(swapped, changed_ids))
