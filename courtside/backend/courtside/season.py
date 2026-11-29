"""Uncalibrated season placement scenarios from current rosters; read-only ESPN."""
from . import jobs
import copy
from collections import Counter
import json
import logging
import math
import random
import time
import traceback
from datetime import date, datetime, timedelta, timezone

from espn.pacing import jittered
from espn.espn_client import EspnClient
from espn.lineup import (STARTING_SLOT_IDS, OUT_STATUSES, _match_scheduled, _period_date_map, _starting_instances,
                         find_member_team, lineup_slot_counts, plan_lineup, player_value, pro_teams_playing,
                         scoring_items)
from espn.scoreboard import REGULAR_SEASON, ScoreboardClient
from .storage import SQLiteStore
from . import roster_refresh
from .forecast_model import (PROJECTION_SOURCE, availability_version, availability, restrict_to_projection, return_plan, season_prior,
                             team_dates)

VERSION = 'season-v1'
# Private season-v1 basis: the same legal-start values, weighted per game by
# forecast_model.availability(). The public basis below stays frozen for publication.
PRIVATE_BASIS = 'private_shared_availability'
PUBLIC_BASIS = 'public_frozen_v1'
PRIVATE_MODE = 'private:'
WEEKLY_NOISE = .11
STRENGTH_SD = .08
TRIALS = 10000
REFRESH_SECONDS = 6 * 60 * 60
MODES = {'projections': math.inf, 'balanced': 4, 'hot': 1}


def matchup_calendar(first, regular_count, playoff_length, playoff_count):
    """Return regular matchup windows and playoff-round weeks from the opener.

    Matchup 1 spans the first scoring date through the first Sunday, inclusive;
    later weeks run Monday–Sunday. After regular_count matchups, each playoff
    round spans playoff_length consecutive weeks. ESPN's matchupPeriods mapping
    is deliberately ignored. All-Star merged weeks are not modeled.
    """
    end = first + timedelta(days=(6-first.weekday()) % 7)
    weeks = [(first, end)]
    for _ in range(regular_count - 1 + int(math.log2(playoff_count))*playoff_length):
        start = weeks[-1][1] + timedelta(days=1)
        weeks.append((start, start + timedelta(days=6)))
    return weeks


def league_rules(payload):
    settings = payload['settings']
    schedule = settings['scheduleSettings']
    regular = int(schedule['matchupPeriodCount'])
    playoffs = int(schedule['playoffTeamCount'])
    length = int(schedule['playoffMatchupPeriodLength'])
    seeding = schedule['playoffSeedingRule']
    ties = settings['scoringSettings']['matchupTieRule']
    if regular < 1 or length < 1 or playoffs < 2 or playoffs & (playoffs-1):
        raise ValueError('Season model requires positive weeks and a power-of-two playoff field')
    if playoffs > len(payload['teams']) or seeding != 'H2H_RECORD' or ties != 'NONE':
        raise ValueError('Unsupported season seeding or tie rules')
    return {'regular': regular, 'playoffs': playoffs, 'length': length,
            'seeding': seeding, 'ties': ties}


NBA_GAMES = 82


def fill_unscheduled(schedule):
    """Place each team's unpublished games in the NBA's placeholder window, marked as estimated.

    The NBA publishes 80 games per team before the Cup knockout round. The knockout games sit on dates the
    scoreboard lists with placeholder teams (negative ids); the other teams' last games go on the open dates
    between them. Until they are published, each team short of 82 gets its k-th missing game in the k-th
    consecutive group of open window dates, teams alternating across a group's dates so no one date holds
    every team. Placeholder ids are dropped; a schedule with no placeholder dates is returned unchanged.
    """
    days = schedule['days']
    marked = sorted(d for d, teams in days.items() if any(t < 0 for t in teams))
    if not marked:
        return schedule
    window = [d for d in sorted(days) if marked[0] <= d <= marked[-1]]
    open_days = [d for d in window if d not in marked] or window
    filled = {d: sorted(t for t in teams if t > 0) for d, teams in days.items()}
    played = Counter(t for teams in filled.values() for t in teams)
    short = [t for t in sorted(played) if played[t] < NBA_GAMES]
    estimated = {}
    for n, team in enumerate(short):
        missing = min(NBA_GAMES - played[team], len(open_days))
        for k in range(missing):
            group = open_days[k*len(open_days)//missing:(k+1)*len(open_days)//missing]
            day = group[n % len(group)]
            filled[day] = sorted(filled[day] + [team])
            estimated.setdefault(day, []).append(team)
    return {**schedule, 'days': filled, 'estimated': estimated}


def load_schedule(store, payload, season, *, now, scoreboard=None):
    """Persist a complete NBA schedule, with at most one refresh attempt per UTC day.

    Use a complete dated proGamesByScoringPeriod block if available; otherwise
    reuse the public scoreboard's month fetches (October through April, or later
    if the fantasy playoffs require it). Never infer off days from a partial block.
    """
    cached = store.db.execute('SELECT attempted_at,captured_at,payload FROM season_schedules WHERE season=?',
                              (season,)).fetchone()
    if cached and cached[0][:10] == now.date().isoformat():
        if not cached[2] or not cached[1] or cached[1][:10] != cached[0][:10]:
            raise ValueError('NBA schedule refresh already failed today')
        return fill_unscheduled(json.loads(cached[2]))
    with store.db:
        store.db.execute('INSERT INTO season_schedules(season,attempted_at) VALUES(?,?) '
                         'ON CONFLICT(season) DO UPDATE SET attempted_at=excluded.attempted_at',
                         (season, now.isoformat()))
    rules = league_rules(payload)
    mapping = _period_date_map(payload)
    first_period = payload['status'].get('firstScoringPeriod', 1)
    scoreboard = scoreboard or ScoreboardClient()
    if mapping:
        anchor = min(mapping)
        first = mapping[anchor] - timedelta(days=anchor-first_period)
    else:
        first = scoreboard.first_regular_season_date(date(season-1, 10, 1), date(season-1, 11, 30))
        if first is None:
            raise ValueError('NBA season opener unavailable')
    weeks = matchup_calendar(first, rules['regular'], rules['length'], rules['playoffs'])
    end = max(date(season, 4, 30), weeks[-1][1])
    block = payload.get('proGamesByScoringPeriod') or {}
    periods = range(first_period, first_period+(end-first).days+1)
    if mapping and all(str(p) in block or p in block for p in periods):
        days = {(first+timedelta(days=p-first_period)).isoformat(): sorted(pro_teams_playing(payload, p))
                for p in periods}
        source = 'proGamesByScoringPeriod'
    else:
        buckets = scoreboard.get_range(first, end)
        if not any(REGULAR_SEASON in b['season_types'] and b['teams'] for b in buckets.values()):
            raise ValueError('NBA regular-season schedule unavailable')
        days = {d.isoformat(): sorted(b['teams']) if REGULAR_SEASON in b['season_types'] else []
                for d, b in buckets.items()}
        if any((first+timedelta(days=i)).isoformat() not in days for i in range((end-first).days+1)):
            raise ValueError('NBA schedule has missing dates')
        source = 'espn.scoreboard monthly regular-season schedule'
    schedule = {'first': first.isoformat(), 'through': end.isoformat(), 'days': days,
                'source': source, 'captured_at': now.isoformat()}
    with store.db:
        store.db.execute('UPDATE season_schedules SET captured_at=?,payload=? WHERE season=?',
                         (now.isoformat(), json.dumps(schedule), season))
    return fill_unscheduled(schedule)


def weekly_expectations(payload, weeks, schedule, current, estimated=None):
    """Best legal daily starters using only ESPN season-projection averages.

    Current rosters are reused throughout. IR and OUT are excluded in the
    current matchup only; afterwards all current players compete for starts.
    A memo per team, availability regime and playing set avoids daily replanning.
    `estimated` (a set) allows players without a season projection to use recent
    averages and collects their names; None keeps the strict season-only rule.
    """
    unavailable = {current} if isinstance(current, int) else set(current)
    rosters = {}
    for team in payload['teams']:
        for healthy in (False, True):
            roster = copy.deepcopy(team)
            entries = roster.get('roster', {}).get('entries')
            if not entries:
                raise ValueError(f"Roster unavailable for team {team['id']}")
            roster['roster']['entries'] = [e for e in entries if healthy or
                (e['lineupSlotId'] != 13 and e['playerPoolEntry']['player'].get('injuryStatus') not in OUT_STATUSES)]
            for entry in roster['roster']['entries']:
                player = entry['playerPoolEntry']['player']
                # Remove daily splits so player_value follows its season-average path.
                restrict_to_projection(player, payload['seasonId'], fallback=estimated is not None)
                if healthy:
                    player['injuryStatus'] = 'ACTIVE'
                    if entry['lineupSlotId'] == 13:
                        entry['lineupSlotId'] = 12
            rosters[team['id'], healthy] = roster
    memo = {}
    expected = []
    for week, (start, end) in enumerate(weeks, 1):
        totals = [0.0] * len(payload['teams'])
        healthy = week not in unavailable
        for offset in range((end-start).days+1):
            playing = frozenset(schedule['days'][(start+timedelta(days=offset)).isoformat()])
            for i, team in enumerate(payload['teams']):
                key = team['id'], healthy, playing
                if key not in memo:
                    plan = plan_lineup(rosters[team['id'], healthy], payload, -1, playing)
                    for p in plan['players']:
                        if p['value_source'] != 'season_projection_average':
                            if estimated is None or p['value_source'] == 'none':
                                raise ValueError(f"Season projection missing for team {team['id']}")
                            estimated.add(p['name'])
                    memo[key] = sum(p['value'] for p in plan['players']
                                    if p['scheduled'] and p['to_slot'] in STARTING_SLOT_IDS)
                totals[i] += memo[key]
        expected.append(totals)
    return expected


def availability_inputs(payload, schedule, as_of, reports=None):
    """As-of shared availability inputs per rostered player for the private basis.

    Plans read the full NBA schedule, so a passed returnDate still finds its first
    game back. reports: injury-feed reports by player id (None: default rule only).
    """
    as_of = str(as_of)
    inputs = {}
    for team in payload['teams']:
        for entry in team['roster']['entries']:
            p = entry['playerPoolEntry']['player']
            dates = sorted(team_dates(schedule['days'], p.get('proTeamId')))
            status = p.get('injuryStatus') or 'ACTIVE'
            inputs[p['id']] = {'status': status, 'plan': return_plan(
                status, (reports or {}).get(p['id']), as_of, dates, full_schedule=True),
                'next_game': next((d for d in dates if d >= as_of), None)}
    return inputs


def private_weekly_expectations(payload, weeks, schedule, current, *, as_of, health, estimated=None):
    """Expected credited starter points with shared per-game availability (private basis).

    The legacy rosters, season-projection values and legal-slot matching are kept;
    each scheduled player's value is weighted by forecast_model.availability() for
    that date from health (availability_inputs). Dates before as_of are completed:
    every current player is ACTIVE there, like v1's retrospective benchmark.
    Current-matchup IR occupants (weeks in `current`) cannot be activated.
    """
    as_of = str(as_of)
    unavailable = {current} if isinstance(current, int) else set(current)
    counts = lineup_slot_counts(payload)
    instances = _starting_instances(counts)
    items = scoring_items(payload)
    rosters = {}
    for team in payload['teams']:
        entries = team.get('roster', {}).get('entries')
        if not entries:
            raise ValueError(f"Roster unavailable for team {team['id']}")
        players = []
        for entry in entries:
            player = copy.deepcopy(entry['playerPoolEntry']['player'])
            if estimated is None:
                restrict_to_projection(player, payload['seasonId'], fallback=False)
                value, source = player_value(player, items, -1, payload['seasonId'])
            else:  # Per-game fallback; the public basis keeps player_value's legacy rate.
                value, source = season_prior(player, items, payload['seasonId'])
            if source != PROJECTION_SOURCE:
                if estimated is None or source == 'none':
                    raise ValueError(f"Season projection missing for team {team['id']}")
                estimated.add(player.get('fullName'))
            players.append({'player_id': player['id'], 'eligible_slots': player.get('eligibleSlots') or [],
                            'pro_team': player.get('proTeamId'), 'ir': entry['lineupSlotId'] == 13,
                            'value': round(value, 2)})
        rosters[team['id']] = players
    memo = {}
    expected = []
    for week, (start, end) in enumerate(weeks, 1):
        totals = [0.0] * len(payload['teams'])
        for offset in range((end-start).days+1):
            day = (start+timedelta(days=offset)).isoformat()
            playing = frozenset(schedule['days'][day])
            for i, team in enumerate(payload['teams']):
                scheduled = []
                for p in rosters[team['id']]:
                    if p['pro_team'] not in playing or (p['ir'] and week in unavailable):
                        continue
                    h = health.get(p['player_id']) or {'status': 'ACTIVE', 'plan': None, 'next_game': None}
                    chance = availability('ACTIVE', day, as_of) if day < as_of else availability(
                        h['status'], day, as_of, next_game=h['next_game'] == day, plan=h['plan'])
                    if chance['p_play'] > 0:
                        scheduled.append((p['player_id'], chance['p_play']))
                key = team['id'], tuple(scheduled)
                if key not in memo:
                    by_id = {p['player_id']: p for p in rosters[team['id']]}
                    available = sorted(({**by_id[pid], 'expected': by_id[pid]['value']*prob} for pid, prob in scheduled),
                                       key=lambda p: (-p['expected'], p['player_id']))
                    chosen = _match_scheduled(available, instances)
                    memo[key] = sum(p['expected'] for p in available if p['player_id'] in chosen)
                totals[i] += memo[key]
        expected.append(totals)
    return expected


def availability_summary(payload, schedule, as_of, health):
    """Exact per-player source and rule for each non-ACTIVE rostered player."""
    rows = []
    for team in payload['teams']:
        for entry in team['roster']['entries']:
            p = entry['playerPoolEntry']['player']
            h = health.get(p['id'])
            if not h or (h['status'] == 'ACTIVE' and not h['plan']):
                continue
            later = sorted(d for d in team_dates(schedule['days'], p.get('proTeamId')) if d >= str(as_of))[:8]
            games = [{'date': d, **availability(h['status'], d, as_of, next_game=h['next_game'] == d, plan=h['plan'])}
                     for d in later]
            rows.append({'id': p['id'], 'name': p.get('fullName'), 'team_id': team['id'], 'status': h['status'],
                         'slot': entry['lineupSlotId'], 'plan': h['plan'],
                         'availability_source': h['plan']['availability_source'] if h['plan'] else 'default',
                         'next_games': games})
    return rows


def form_parameters(ratios, k):
    n = len(ratios)
    if math.isinf(k):
        return 1.0, STRENGTH_SD
    return (k+sum(ratios))/(k+n), STRENGTH_SD*math.sqrt(k/(k+n))


def completed_form(store, account, payload, expected, current, table='season_baselines'):
    """Completed actual/expected ratios, recording each benchmark's provenance.

    table: season_baselines (public basis) or season_private_baselines (private).
    """
    indices = {t['id']: i for i, t in enumerate(payload['teams'])}
    baselines = {(week, tid): value for week, tid, value in store.db.execute(
        f'SELECT matchup_id,team_id,expected FROM {table} WHERE account_id=? AND season=?',
        (account['id'], account['season']))}
    ratios = [[] for _ in indices]
    evidence = {str(tid): [] for tid in indices}
    for match in payload['schedule']:
        week = match['matchupPeriodId']
        if not 1 <= week < min(current, len(expected)+1):
            continue
        for side in ('home', 'away'):
            entry = match.get(side, {})
            tid, actual = entry.get('teamId'), entry.get('totalPoints')
            if tid not in indices or not isinstance(actual, (int, float)) or not math.isfinite(actual):
                continue
            i = indices[tid]
            baseline = baselines.get((week, tid), expected[week-1][i])
            source = 'saved_pregame_baseline' if (week, tid) in baselines else 'retrospective_season_average'
            evidence[str(tid)].append({'matchup_id': week, 'actual': actual, 'expected': baseline, 'source': source})
            if baseline > 0:
                ratios[i].append(actual/baseline)
    return ratios, evidence


def regular_pairings(payload, regular, current):
    indices = {t['id']: i for i, t in enumerate(payload['teams'])}
    pairings = {}
    for week in range(current, regular+1):
        pairs, seen = [], set()
        for match in payload['schedule']:
            if match['matchupPeriodId'] != week:
                continue
            ids = [match.get(side, {}).get('teamId') for side in ('home', 'away')]
            if any(tid not in indices or tid in seen for tid in ids) or ids[0] == ids[1]:
                raise ValueError(f'Invalid pairing in matchup {week}')
            pairs.append(tuple(indices[tid] for tid in ids))
            seen.update(ids)
        if len(seen) != len(indices):
            raise ValueError(f'Incomplete league pairings for matchup {week}')
        pairings[week] = pairs
    return pairings


def current_estimates(payload, saved, current, remaining):
    """Keep live points fixed; apply strength/noise only to unplayed points."""
    indices = {t['id']: i for i, t in enumerate(payload['teams'])}
    fixed, means = [0.0]*len(indices), list(remaining)
    valid = saved.get('season') == payload['seasonId'] and saved.get('matchup_id') == current
    entries = saved.get('league', []) if valid else []
    by_team = {}
    for entry in entries:
        if not entry.get('error'):
            for side, name in enumerate(('home', 'away')):
                by_team[entry[name]['id']] = (entry['scores'][side], entry['projected_totals'][side])
    for match in payload['schedule']:
        if match['matchupPeriodId'] != current:
            continue
        for side in ('home', 'away'):
            row = match.get(side, {})
            tid = row.get('teamId')
            if tid not in indices:
                continue
            i = indices[tid]
            if tid in by_team:
                live, total = by_team[tid]
            else:
                live = row.get('totalPointsLive', row.get('totalPoints'))
                today = (row.get('pointsByScoringPeriod') or {}).get(str(payload['scoringPeriodId']))
                if not isinstance(today, (int, float)):
                    raise ValueError('Current-day actuals unavailable; saved simulation required')
                total = live + max(0, means[i]-today) if isinstance(live, (int, float)) else None
            if any(not isinstance(v, (int, float)) or not math.isfinite(v) for v in (live, total)):
                raise ValueError('Invalid saved current-matchup projection')
            fixed[i], means[i] = live, max(0, total-live)
    return fixed, means


def simulate_mode(teams, expected, pairings, rules, current, ratios, k, *, trials, seed,
                  fixed=None, current_means=None, overrides=None):
    """One strength draw per team per season, then independent weekly score noise."""
    rng = random.Random(seed)
    count, playoffs = len(teams), rules['playoffs']
    params = [form_parameters(r, k) for r in ratios]
    records = [t['record']['overall'] for t in teams]
    places = [[0]*count for _ in teams]
    seeds = [[0]*playoffs for _ in teams]
    wins_total = [0.0]*count
    means = [list(row) for row in expected]
    if current_means is not None:
        means[current-1] = current_means
    fixed_by_week = {current: fixed or [0.0]*count}
    for week, (live, remaining) in (overrides or {}).items():
        fixed_by_week[week] = live
        means[week-1] = remaining
    # Bracket positions preserve 1v4 and 2v3 rather than reseeding each round.
    order = [0, 1]
    while len(order) < playoffs:
        size = len(order)*2
        order = [v for old in order for v in (old, size-1-old)]
    for _ in range(trials):
        strengths = [max(.2, rng.gauss(m, sd)) for m, sd in params]
        wins = [r['wins'] + .5*r.get('ties', 0) for r in records]
        played = [r['wins']+r['losses']+r.get('ties', 0) for r in records]
        points = [r['pointsFor'] for r in records]

        def scores_for(week):
            live = fixed_by_week.get(week)
            return [(live[i] if live else 0) + rng.gauss(value*strengths[i], abs(value)*WEEKLY_NOISE)
                    for i, value in enumerate(means[week-1])]

        for week, pairs in pairings.items():
            scores = scores_for(week)
            for a, b in pairs:
                outcome = .5 if scores[a] == scores[b] else float(scores[a] > scores[b])
                wins[a] += outcome
                wins[b] += 1-outcome
                played[a] += 1
                played[b] += 1
            points = [p+s for p, s in zip(points, scores)]
        standing = sorted(range(count), key=lambda i: (-wins[i]/max(1, played[i]), -points[i], teams[i]['id']))
        for i in range(count):
            wins_total[i] += wins[i]
        for rank, i in enumerate(standing):
            if rank < playoffs:
                seeds[i][rank] += 1
            else:
                places[i][rank] += 1
        seed_rank = {i: rank for rank, i in enumerate(standing)}
        alive = [standing[i] for i in order]
        semifinal_losers = []
        week = rules['regular']+1
        while len(alive) > 1:
            total = [0.0]*count
            for _ in range(rules['length']):
                total = [a+b for a, b in zip(total, scores_for(week))]
                week += 1

            def advance(a, b):
                # A playoff tie advances the higher regular-season seed.
                return (a, b) if (total[a], -seed_rank[a]) >= (total[b], -seed_rank[b]) else (b, a)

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
    result = []
    for i, team in enumerate(teams):
        place_pct = [v*100/trials for v in places[i]]
        seed_pct = [v*100/trials for v in seeds[i]]
        record = records[i]
        result.append({'id': team['id'], 'name': team.get('name', 'Team'), 'abbrev': team.get('abbrev', ''),
            'record_now': [record.get(key, 0) for key in ('wins', 'losses', 'ties')],
            'points_for_now': record['pointsFor'], 'expected_wins': round(wins_total[i]/trials, 1),
            'playoff_pct': sum(seed_pct), 'title_pct': place_pct[0], 'place_pct': place_pct,
            'seed_pct': seed_pct, 'strength': {'mean': params[i][0], 'sd': params[i][1], 'weeks': len(ratios[i])}})
    return result


def playoff_conditions(payload, saved, weeks, schedule, rules, current, scoring_date, expect=None):
    """Condition completed rounds on actual scores and the live round on saved totals.

    Distribute the live round's remaining total over its remaining weeks in
    proportion to legal-lineup expectations. Live points count once, and earlier
    rounds have zero uncertainty. Weekly noise still draws separately per week.
    """
    indices = {t['id']: i for i, t in enumerate(payload['teams'])}
    count, length = len(indices), rules['length']
    def standing_key(team):
        record = team['record']['overall']
        games = record['wins']+record['losses']+record.get('ties', 0)
        return (-(record['wins']+.5*record.get('ties', 0))/max(1, games), -record['pointsFor'], team['id'])
    seeded = [t['id'] for t in sorted(payload['teams'], key=standing_key)]
    seed_rank = {tid: i for i, tid in enumerate(seeded)}
    alive = set(seeded[:rules['playoffs']])
    overrides = {}
    for matchup in range(rules['regular']+1, current):
        actual, seen = [0.0]*count, set()
        for match in payload['schedule']:
            if match['matchupPeriodId'] != matchup:
                continue
            for side in ('home', 'away'):
                entry = match.get(side, {})
                tid, points = entry.get('teamId'), entry.get('totalPoints')
                if tid in indices and isinstance(points, (int, float)) and math.isfinite(points):
                    actual[indices[tid]] = points
                    seen.add(tid)
        if not alive <= seen:
            raise ValueError('Completed playoff round scores unavailable')
        winners = set()
        for match in payload['schedule']:
            if match['matchupPeriodId'] == matchup:
                a, b = (match.get(side, {}).get('teamId') for side in ('home', 'away'))
                if a in alive and b in alive:
                    winners.add(max((a, b), key=lambda tid: (actual[indices[tid]], -seed_rank[tid])))
        if len(winners) != len(alive)//2:
            raise ValueError('Completed playoff pairings unavailable')
        alive = winners
        first = rules['regular']+(matchup-rules['regular']-1)*length+1
        for week in range(first, first+length):
            overrides[week] = (actual if week == first else [0.0]*count, [0.0]*count)
    first = rules['regular']+(current-rules['regular']-1)*length+1
    active = [week for week in range(first, first+length) if weeks[week-1][1] >= scoring_date]
    windows = [(max(scoring_date, weeks[week-1][0]), weeks[week-1][1]) for week in active]
    partial = (expect or (lambda w, c: weekly_expectations(payload, w, schedule, c)))(windows, set(range(1, len(windows)+1)))
    weights = dict(zip(active, partial))
    total = [sum(row[i] for row in partial) for i in range(count)]
    fixed, remaining = current_estimates(payload, saved, current, total)
    for week in range(first, first+length):
        means = [remaining[i]*weights.get(week, [0.0]*count)[i]/total[i] if total[i] else
                 remaining[i] if week == active[-1] else 0.0 for i in range(count)]
        overrides[week] = (fixed if week == first else [0.0]*count, means)
    return overrides


def basis_inputs(store, account, payload, schedule, rules, weeks, scoring_date, current, saved, expect,
                 playoff_expect=None, table='season_baselines'):
    """Weekly means, form and current-matchup or playoff conditioning for one basis."""
    first = current if current <= rules['regular'] else rules['regular']+(current-rules['regular']-1)*rules['length']+1
    last = first if current <= rules['regular'] else first+rules['length']-1
    expected = expect(weeks, set(range(first, last+1)))
    ratios, evidence = completed_form(store, account, payload, expected[:rules['regular']], current, table)
    fixed, remaining, overrides = None, None, None
    if current <= rules['regular']:
        remaining = expect([(scoring_date, weeks[current-1][1])], 1)[0]
        fixed, remaining = current_estimates(payload, saved, current, remaining)
    else:
        overrides = playoff_conditions(payload, saved, weeks, schedule, rules, current, scoring_date, playoff_expect)
    return expected, ratios, evidence, fixed, remaining, overrides


def simulate_modes(payload, expected, pairs, rules, current, ratios, ours, *, trials, seed, fixed, remaining, overrides):
    modes = {}
    for mode, k in MODES.items():
        teams = simulate_mode(payload['teams'], expected, pairs, rules, current, ratios, k,
                              trials=trials, seed=seed, fixed=fixed, current_means=remaining, overrides=overrides)
        favorite = max(teams, key=lambda t: t['title_pct'])
        our_team = next(t for t in teams if t['id'] == ours)
        headline = f"{favorite['name']} leads title odds ({favorite['title_pct']:.1f}%); {our_team['name']} has {our_team['playoff_pct']:.1f}% playoff odds."
        modes[mode] = {'teams': teams, 'headline': headline}
    return modes


PRIVATE_ASSUMPTIONS = [
    'Private season-v1 basis: the public basis\'s rosters, ESPN season projections, calendar, form and trials, with each scheduled game weighted by forecast_model.availability() (the matchup v2 rule).',
    'OUT/IR players follow that rule for every remaining date: ESPN injury-feed return dates when reported, an undated Personal absence misses one game, and other undated OUT keeps the default .15 per later game for the whole season. That matchup-horizon rule is unvalidated at season horizons.',
    'Players without a season projection use points per game played over the last 15 days, else the season (the public basis keeps its per-day recent rate).',
    'Completed dates treat every current player as ACTIVE; current-matchup IR occupants cannot be activated. Form uses private saved baselines when available.',
    'Provisional changed assumptions; not an improved forecast until it beats the public basis on saved pregame forecasts.'
]


def private_forecast(store, account, payload, schedule, rules, weeks, scoring_date, current, saved, pairs, ours,
                     *, trials, seed, injuries):
    """Private season-v1 modes on the shared availability rule; never published."""
    from .injury_feed import reference, reports
    as_of = scoring_date.isoformat()
    health = availability_inputs(payload, schedule, as_of, reports(injuries))
    estimated = set()
    expected, ratios, evidence, fixed, remaining, overrides = basis_inputs(
        store, account, payload, schedule, rules, weeks, scoring_date, current, saved,
        lambda w, c: private_weekly_expectations(payload, w, schedule, c, as_of=as_of, health=health, estimated=estimated),
        lambda w, c: private_weekly_expectations(payload, w, schedule, c, as_of=as_of, health=health),
        'season_private_baselines')
    modes = simulate_modes(payload, expected, pairs, rules, current, ratios, ours, trials=trials, seed=seed,
                           fixed=fixed, remaining=remaining, overrides=overrides)
    block = {'version': VERSION, 'basis': PRIVATE_BASIS, 'status': 'ok', 'as_of': as_of, 'modes': modes,
             'headline': modes['balanced']['headline'], 'form_evidence': evidence,
             'availability': availability_summary(payload, schedule, as_of, health),
             'availability_version': availability_version(),
             'injury_feed': reference(injuries) if injuries is not None else None,
             'assumptions': PRIVATE_ASSUMPTIONS}
    inputs = {'expected': expected, 'ratios': ratios, 'fixed': fixed, 'remaining': remaining,
              'overrides': overrides, 'health': {str(pid): h for pid, h in sorted(health.items())}}
    return block, inputs


def save_baselines(store, account, weeks, rules, payload, expected, scoring_date, now, table):
    # Only future weeks can receive a pregame benchmark; current or past weeks
    # are never reconstructed and labeled as saved predictions.
    with store.db:
        for week, (start, _) in enumerate(weeks[:rules['regular']], 1):
            if start <= max(scoring_date, now.date()):
                continue
            for i, team in enumerate(payload['teams']):
                store.db.execute(f'INSERT INTO {table} VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,season,matchup_id,team_id) '
                                 f'DO UPDATE SET captured_at=excluded.captured_at,expected=excluded.expected '
                                 f'WHERE excluded.captured_at > {table}.captured_at',
                                 (account['id'], account['season'], week, team['id'], now.isoformat(), expected[week-1][i]))


def forecast(store, account, payload, schedule, *, now, trials=TRIALS, seed=71, injuries=None):
    """Frozen public season-v1 modes plus private modes on the shared availability rule.

    `modes` (and history, baselines and publish) keep the public basis, which
    ignores injuries after the current matchup. `private` holds the same model
    with every game weighted by forecast_model.availability() and the as-of feed.
    """
    rules = league_rules(payload)
    current = int(payload['status']['currentMatchupPeriod'])
    if payload['seasonId'] != account['season'] or not 1 <= current <= rules['regular']+int(math.log2(rules['playoffs'])):
        raise ValueError('Season or current matchup is outside the modeled season')
    if trials < 1:
        raise ValueError('trials must be positive')
    weeks = matchup_calendar(date.fromisoformat(schedule['first']), rules['regular'], rules['length'], rules['playoffs'])
    scoring_date = date.fromisoformat(schedule['first']) + timedelta(
        days=payload['scoringPeriodId']-payload['status'].get('firstScoringPeriod', 1))
    first = current if current <= rules['regular'] else rules['regular']+(current-rules['regular']-1)*rules['length']+1
    last = first if current <= rules['regular'] else first+rules['length']-1
    if not weeks[first-1][0] <= scoring_date <= weeks[last-1][1]:
        raise ValueError('Weekly calendar conflicts with the current ESPN matchup (possible merged week)')
    estimated = set()
    pairs = regular_pairings(payload, rules['regular'], current)
    saved = store.get_preference(f"simulation:{account['id']}", {})
    expected, ratios, evidence, fixed, remaining, overrides = basis_inputs(
        store, account, payload, schedule, rules, weeks, scoring_date, current, saved,
        lambda w, c: weekly_expectations(payload, w, schedule, c, estimated))
    from . import roster_versions
    roster_version = roster_versions.observe(store, account, payload, now)
    ours = find_member_team(payload, account['swid'])['id']
    modes = simulate_modes(payload, expected, pairs, rules, current, ratios, ours, trials=trials, seed=seed,
                           fixed=fixed, remaining=remaining, overrides=overrides)
    try:
        private, private_inputs = private_forecast(store, account, payload, schedule, rules, weeks, scoring_date,
                                                   current, saved, pairs, ours, trials=trials, seed=seed, injuries=injuries)
    except Exception as error:  # The private basis must never block or alter the public one.
        logging.getLogger(__name__).warning('Private season basis unavailable: %s', type(error).__name__)
        private, private_inputs = {'version': VERSION, 'basis': PRIVATE_BASIS, 'status': 'unavailable',
                                   'error': type(error).__name__}, None
    result = {'roster_version': roster_version, 'version': VERSION, 'season': account['season'], 'matchup_id': current,
        'scoring_date': scoring_date.isoformat(), 'captured_at': now.isoformat(), 'trials': trials,
        'seed': seed, 'default_mode': 'balanced', 'our_team_id': ours,
        'weeks_remaining': max(0, rules['regular']-current+1), 'playoff_weeks': len(weeks)-rules['regular'],
        'calendar': [{'week': i, 'start': a.isoformat(), 'end': b.isoformat()} for i, (a, b) in enumerate(weeks, 1)],
        'schedule': {key: schedule[key] for key in ('source', 'captured_at', 'through')},
        'form_evidence': evidence, 'modes': modes, 'headline': modes['balanced']['headline'],
        'estimated': sorted(estimated),
        'assumptions': [
            'Uncalibrated scenarios; current rosters and ESPN season projection per game are held fixed.',
            'OUT/IR players are excluded only in the current matchup and assumed available afterwards; all current players compete for legal starts.',
            'Matchup 1 ends the first Sunday; later weeks are Monday–Sunday. All-Star merged weeks may invalidate this calendar.',
            'Current live points and remaining projections reuse saved same-matchup simulation league entries when available; otherwise remaining-date projections minus today\'s actuals approximate unplayed production.',
            'Form uses saved pregame weekly baselines when available, otherwise retrospective current-roster season-average expectations (see form_evidence).',
            'One season strength draw per team; weekly noise is 11% of expected points. Fixed live points are never resimulated.',
            'Regular ties count as half a win; seeds use win percentage then points-for. Exact playoff ties advance the higher seed; completed playoff rounds use actual scores.',
            'Roster transactions, future injuries and opponent effects are not modeled; healthy IR activation assumes roster capacity can be resolved.'
        ]}
    save_baselines(store, account, weeks, rules, payload, expected, scoring_date, now, 'season_baselines')
    if private_inputs:
        save_baselines(store, account, weeks, rules, payload, private_inputs['expected'], scoring_date, now,
                       'season_private_baselines')
    result['private'] = private
    saved_result = store.save_season_forecast(account['id'], result)
    from .saved_evidence import season_capture
    season_capture(store, account, payload, result, expected, ratios, pairs, rules, fixed, remaining,
                   overrides, MODES, WEEKLY_NOISE, STRENGTH_SD, injuries, private_inputs)
    return saved_result


def capture(*, now=None, client=None, scoreboard=None, trials=TRIALS, seed=71):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        account = store.get_account()
        client = client or EspnClient(account['espn_s2'], account['swid'], account['league_id'], account['season'])
        payload = client.get_league(['mSettings', 'mTeam', 'mRoster', 'mMatchupScore', 'mScoreboard'])
        schedule = load_schedule(store, payload, account['season'], now=now, scoreboard=scoreboard)
        from . import injury_feed
        result = forecast(store, account, payload, schedule, now=now, trials=trials, seed=seed,
                          injuries=injury_feed.capture(store.db, now))
        store.set_preference(f"season_status:{account['id']}:{account['season']}",
                             {'last_success': result['captured_at'], 'last_attempt': now.isoformat(), 'error': None})
        return result
    finally:
        store.close()


def report(store, *, now=None, max_age=REFRESH_SECONDS, basis='private'):
    """Saved season state. basis='public' is the frozen publication view (modes and
    history as before); 'private' shows the shared-availability season-v1 modes and
    series plus `forecast`: season-v2.1, or its labeled season-v1 fallback."""
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {}
    account_id, season = accounts[0]
    saved = store.get_preference(f'season:{account_id}', {})
    status = store.get_preference(f'season_status:{account_id}:{season}', {})
    status = {**status, **roster_refresh.status(store, {'id': account_id, 'season': season}, 'season')}
    try:
        age = ((now or datetime.now(timezone.utc))-datetime.fromisoformat(saved['captured_at'])).total_seconds()
    except (KeyError, TypeError, ValueError):
        age = math.inf
    from . import roster_versions
    roster_changed = roster_versions.changed(saved, roster_versions.current(store, account_id, season))
    history = store.season_history(account_id, season)
    public_history = {mode: rows for mode, rows in history.items() if not mode.startswith(PRIVATE_MODE)}
    result = {**saved, 'model': {'version':'season-v1','label':'Season model v1', 'description':'Season-long projection/form trials; separate from the health-adjusted matchup v2 model.'}, 'roster_changed': roster_changed, 'history': public_history,
            'stale': roster_changed or age > max_age or bool(status.get('error')) or saved.get('season') != season,
            'refresh': {**status, 'interval_seconds': REFRESH_SECONDS}, 'error': 'Roster membership changed; season scenario needs refresh.' if roster_changed else status.get('error')}
    if basis == 'public':
        result.pop('private', None)
        return result
    private = saved.get('private') if isinstance(saved.get('private'), dict) else {}
    result['public_basis'] = {'modes': saved.get('modes'), 'history': public_history, 'headline': saved.get('headline'),
                              'form_evidence': saved.get('form_evidence'), 'basis': PUBLIC_BASIS}
    if private.get('status') == 'ok':
        result.update(modes=private['modes'], headline=private['headline'], form_evidence=private['form_evidence'],
                      history={mode[len(PRIVATE_MODE):]: rows for mode, rows in history.items()
                               if mode.startswith(PRIVATE_MODE)},
                      model={'version': 'season-v1', 'basis': PRIVATE_BASIS, 'label': 'Season model v1 · shared availability',
                             'description': 'Season-long projection/form trials with each game weighted by the matchup v2 availability rule, including ESPN injury-feed return dates. Changed assumptions; not validated.'})
    else:
        result['model'] = {**result['model'], 'basis': PUBLIC_BASIS,
                           'description': 'Private shared-availability basis unavailable for this capture; showing the public basis.'}
    # season-v2.1 leads the private view; `modes` above stay the season-v1 comparison.
    from . import season_v2
    try:
        result['forecast'] = season_v2.promoted(store, account_id, season, saved, now or datetime.now(timezone.utc))
    except Exception as error:  # Never block the season view on the promoted forecast.
        result['forecast'] = season_v2.fallback(f'season-v2.1 unreadable ({type(error).__name__}).')
    return result


@roster_refresh.serialized
@jobs.tracked('season')
def run_once(*, now=None, force=False):
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) != 1:
            return None
        account_id, season = accounts[0]
        key = f'season_status:{account_id}:{season}'
        account = {'id': account_id, 'season': season}
        requested, token = roster_refresh.claim(store, account, 'season', now)
        if requested and not token:
            return None
        status = store.get_preference(key, {})
        if not force and not token and status.get('last_attempt') and (now-datetime.fromisoformat(status['last_attempt'])).total_seconds() < REFRESH_SECONDS:
            return None
        store.set_preference(key, {**status, 'last_attempt': now.isoformat()})
        try:
            result = capture(now=now)
            if token:
                roster_refresh.finish(store, account, 'season', token, now, success=True)
            return result
        except Exception as exc:
            if token:
                roster_refresh.finish(store, account, 'season', token, now, success=False)
            # Retain the saved forecast; exception text may contain ESPN details.
            store.set_preference(key, {**status, 'last_attempt': now.isoformat(),
                'reason': type(exc).__name__, 'error': 'Season refresh failed; retained forecast is stale. Retrying in six hours.'})
            return None
    finally:
        store.close()


def next_delay(*, now=None):
    """Schedule from the persisted attempt, including skipped runs and failures."""
    now = now or datetime.now(timezone.utc)
    store = SQLiteStore()
    try:
        accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) != 1:
            return REFRESH_SECONDS
        account_id, season = accounts[0]
        status = store.get_preference(f'season_status:{account_id}:{season}', {})
        if not status.get('last_attempt'):
            return REFRESH_SECONDS
        due = datetime.fromisoformat(status['last_attempt']) + timedelta(seconds=REFRESH_SECONDS)
        return max(60, (due-now).total_seconds() + jittered(30))
    finally:
        store.close()


def worker():
    while True:
        try:
            run_once()
        except Exception:  # includes storage/account errors outside capture's guard
            traceback.print_exc()
        try:
            delay = next_delay()
        except Exception:
            traceback.print_exc()
            delay = REFRESH_SECONDS
        wake = datetime.now(timezone.utc) + timedelta(seconds=delay)
        print(f'Season worker: next run at {wake.isoformat()} (in {delay:.0f}s)', flush=True)
        jobs.next_run('season',delay)
        time.sleep(delay)
