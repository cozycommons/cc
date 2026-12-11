"""Offline as-of form-v1 replay. Reads SQLite in mode=ro; prints aggregate evidence.

No network, captures, preferences, parameters or live consumers are changed.
Use --rows-out outside the repo for the private, auditable player/capture panel.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import random
import sqlite3
import sys
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import free_agent_form, market, pickup_assessment
from courtside.player_value import finite, points, utc
from espn.lineup import lineup_slot_counts

VERSION = 'free-agent-form-study-v1'
PT = ZoneInfo('America/Los_Angeles')
BASES = ('espn', 'form', 'blend50')


def day(stamp: datetime) -> str:
    return stamp.astimezone(PT).date().isoformat()


def predictions(projection: float | None, form: float | None) -> dict:
    """No fallback masquerades as an ESPN prediction or a blend."""
    return {'espn': projection, 'form': form,
            'blend50': (projection + form) / 2 if projection is not None and form is not None else None}


def history(lines: list[dict], taken: datetime, scoring: list[dict]) -> dict:
    played = []
    for g in lines:
        if (g['tip'] < taken and g['observed'] <= taken and g.get('dnp') is False
                and not g.get('unreadable')):
            value = points(g.get('stats', {}), scoring)
            if value is not None:
                played.append((g['tip'], value))
    return free_agent_form.value(sorted(played), taken)


def actual(g: dict, scoring: list[dict]) -> float | None:
    if g.get('unreadable') or not isinstance(g.get('dnp'), bool):
        return None
    return 0.0 if g['dnp'] else points(g.get('stats', {}), scoring)


def interval(values: list[float]) -> list[float]:
    values = sorted(values)
    return [round(values[int((len(values)-1)*p)], 4) for p in (.025, .975)]


def block_mean(values: list[tuple[str, float]], draws: int, seed: int) -> dict:
    """Resample whole Pacific capture days, retaining unequal block sizes and pairing."""
    if not values:
        return {'mean': None, 'ci95': None, 'n': 0, 'day_blocks': 0}
    blocks = defaultdict(list)
    for d, v in values:
        blocks[d].append(v)
    sums = [(sum(v), len(v)) for _, v in sorted(blocks.items())]
    rng, boot = random.Random(seed), []
    if len(sums) >= 2:
        for _ in range(draws):
            sample = rng.choices(sums, k=len(sums))
            boot.append(sum(s for s, _ in sample) / sum(n for _, n in sample))
    return {'mean': round(sum(v for _, v in values)/len(values), 4),
            'ci95': interval(boot) if boot else None, 'n': len(values), 'day_blocks': len(sums)}


def summarize(rows: list[dict], draws: int, seed: int) -> dict:
    result = {'n': len(rows), 'players': len({r['player_id'] for r in rows}),
              'day_blocks': len({r['day'] for r in rows}),
              'unique_player_events': len({(r['player_id'], e) for r in rows for e in r['events']}),
              'capture_days': sorted({r['day'] for r in rows}), 'basis': {}, 'paired_mae_delta_vs_espn': {}}
    for basis in BASES:
        valid = [r for r in rows if r['predictions'][basis] is not None]
        errors = [(r['day'], r['predictions'][basis] - r['actual']) for r in valid]
        result['basis'][basis] = {'mae': block_mean([(d, abs(e)) for d, e in errors], draws, seed),
                                  'bias': block_mean(errors, draws, seed)}
        if basis != 'espn':
            paired = [r for r in valid if r['predictions']['espn'] is not None]
            result['paired_mae_delta_vs_espn'][basis] = block_mean([
                (r['day'], abs(r['predictions'][basis]-r['actual']) - abs(r['predictions']['espn']-r['actual']))
                for r in paired], draws, seed)
    return result


def load(db: sqlite3.Connection, aid: str, season: int, until: datetime) -> dict:
    names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    captures, calendars, scoring, lines, schedules, radars = [], [], [], defaultdict(list), [], []
    counts = Counter()
    for table in ('free_agent_snapshots', 'add_path_plans', 'season_replays'):
        if table not in names:
            continue
        for stamp, mid, raw in db.execute(f'SELECT captured_at,matchup_id,payload FROM {table} '
                                         'WHERE account_id=? AND season=? ORDER BY captured_at', (aid, season)):
            at = utc(stamp)
            if at > until:
                continue
            x = json.loads(raw)
            counts[table] += 1
            if table == 'season_replays':
                calendars.append((at, {w['week']: w['end'] for w in x.get('calendar', [])}))
                schedule = (x.get('season_v2_inputs') or {}).get('schedule') or {}
                if schedule.get('captured_at') and utc(schedule['captured_at']) <= at:
                    schedules.append((at, schedule.get('days', {})))
                continue
            pool = x.get('pool', []) if table == 'free_agent_snapshots' else [s['add'] for s in x.get('plan', {}).get('steps', [])]
            captures.append({'at': at, 'matchup': mid, 'source': table, 'pool': pool,
                             'through': x.get('matchup_through')})
    if 'preferences' in names:
        row = db.execute('SELECT payload FROM preferences WHERE key=?', (f'radar:{aid}:{season}',)).fetchone()
        if row:
            x = json.loads(row[0])
            if x.get('as_of') and utc(x['as_of']) <= until:
                counts['radar'] += 1
                radars.append(x)
                captures.append({'at': utc(x['as_of']), 'matchup': None, 'source': 'radar',
                                 'pool': x.get('available', []),
                                 'through': (x.get('pickup_assessment') or {}).get('matchup_through')})
    for _, raw in db.execute('SELECT player_id,payload FROM breakout_forecasts WHERE account_id=? AND season=?', (aid, season)):
        x = json.loads(raw)
        if x.get('captured_at') and x.get('scoring') and utc(x['captured_at']) <= until:
            scoring.append((utc(x['captured_at']), x['scoring']))
    for pid, event, raw in db.execute('SELECT player_id,event_id,payload FROM breakout_games WHERE account_id=? AND season=?', (aid, season)):
        x = json.loads(raw)
        if not x.get('tipoff') or not x.get('observed_at'):
            counts['boxes_missing_timestamp'] += 1
            continue
        tip, observed = utc(x['tipoff']), utc(x['observed_at'])
        if observed <= until and tip < until:
            lines[pid].append({**x, 'event_id': event, 'tip': tip, 'observed': observed})
    for games in lines.values():
        games.sort(key=lambda g: (g['tip'], g['event_id']))
    # Same timestamp: use the complete saved FA pool ahead of selected plan steps.
    captures.sort(key=lambda c: (c['at'], {'free_agent_snapshots': 0, 'radar': 1, 'add_path_plans': 2}[c['source']]))
    return {'captures': captures, 'calendars': sorted(calendars), 'scoring': sorted(scoring, key=lambda s: s[0]),
            'lines': lines, 'schedules': sorted(schedules), 'radars': radars, 'source_counts': dict(counts)}


def latest(entries: list, taken: datetime):
    return next((value for stamp, value in reversed(entries) if stamp <= taken), None)


def replay(data: dict, until: datetime) -> tuple[list[dict], list[dict], dict]:
    rows, ranks, excluded = [], [], Counter()
    seen, ranked, missing_context = set(), set(), set()
    for capture in data['captures']:
        at = capture['at']
        scoring = latest(data['scoring'], at)
        if not scoring:
            excluded['capture_without_asof_scoring'] += 1
            continue
        calendar = latest(data['calendars'], at) or {}
        through = capture['through'] or calendar.get(capture['matchup'])
        rank_pool = []
        for card in capture['pool']:
            if card.get('status') != 'FREEAGENT':
                continue
            pid = card['id']
            games = data['lines'].get(pid, [])
            form = history(games, at, scoring)
            proj = card.get('projection') if finite(card.get('projection')) else None
            pred = predictions(proj, form['value'])
            context = (card.get('schedule_context') or {}).get('matchup_remaining') or {}
            count = card.get('games_remaining_matchup', context.get('games'))
            if card.get('injury') == 'ACTIVE' and type(count) is int and count > 0:
                rank_pool.append({'player_id': pid, 'predictions': {b: v*count if v is not None else None for b, v in pred.items()}})
            for horizon in ('next_game', 'rest_of_matchup'):
                key = (day(at), pid, horizon)
                if key in seen:
                    continue
                # Eligibility depends only on the saved inputs, never future outcome availability.
                if horizon == 'rest_of_matchup' and (not through or type(count) is not int or count <= 0):
                    missing_context.add(key)
                    continue
                seen.add(key)
                if form['value'] is None:
                    excluded[f'{horizon}_no_form'] += 1
                    continue
                future = [g for g in games if g['tip'] > at]
                if horizon == 'rest_of_matchup':
                    if through >= day(until):
                        excluded['rom_unfinished_matchup'] += 1
                        continue
                    future = [g for g in future if day(g['tip']) <= through]
                    if len(future) != count:
                        excluded['rom_box_count_mismatch'] += 1
                        continue
                else:
                    future = future[:1]
                if not future:
                    excluded[f'{horizon}_no_settled_outcome'] += 1
                    continue
                actuals = [actual(g, scoring) for g in future]
                if any(a is None for a in actuals):
                    excluded[f'{horizon}_incomplete_scoring'] += 1
                    continue
                # If an as-of schedule exists, do not silently hop over a missing first box.
                schedule = latest(data['schedules'], at)
                dates = card.get('season_dates') or (sorted(d for d, teams in schedule.items() if card.get('team') in teams) if schedule else [])
                # Same-day games require an exact clock not held in day-only schedules.
                next_dates = [d for d in dates if d > day(at)]
                today_resolved = day(at) not in dates or any(day(g['tip']) == day(at) and g['tip'] <= at for g in games)
                verified_next = bool(today_resolved and next_dates and day(future[0]['tip']) == next_dates[0] and day(future[0]['tip']) > day(at))
                # A game due later on the capture day counts too; an unresolved one makes today the first due date.
                first_due = day(at) if not today_resolved else (next_dates[0] if next_dates else None)
                if horizon == 'next_game' and first_due and day(future[0]['tip']) > first_due:
                    excluded['next_game_missing_first_scheduled_box'] += 1
                    continue
                rows.append({'day': day(at), 'captured_at': at.isoformat(), 'source': capture['source'],
                             'player_id': pid, 'name': card.get('name'), 'horizon': horizon,
                             'cohort': 'paired' if proj is not None else 'no_espn',
                             'predictions': {b: v*len(future) if v is not None else None for b, v in pred.items()},
                             'actual': sum(actuals), 'events': [g['event_id'] for g in future],
                             'dnp': any(g['dnp'] for g in future), 'injury': card.get('injury'),
                             'form_games': form['last5_games'], 'through': through,
                             'next_schedule_verified': verified_next})
        # Full pool only. First capture of each day, regardless of later success or actuals.
        if capture['source'] == 'free_agent_snapshots' and day(at) not in ranked:
            ranked.add(day(at))
            for cohort in ('paired', 'expanded'):
                pool = [p for p in rank_pool if p['predictions']['form'] is not None and
                        (cohort == 'expanded' or p['predictions']['espn'] is not None)]
                winners = {b: min((p for p in pool if p['predictions'][b] is not None),
                                 key=lambda p: (-p['predictions'][b], p['player_id']), default=None) for b in BASES}
                if winners['espn'] and winners['form']:
                    ranks.append({'day': day(at), 'cohort': cohort, 'pool_size': len(pool),
                                  'top': {b: p['player_id'] if p else None for b, p in winners.items()}})
    excluded['rom_missing_calendar_or_positive_count_player_days'] = len(missing_context - seen)
    return rows, ranks, dict(excluded)


def radar_ranking(saved: dict, data: dict) -> dict:
    """A full legal-start planner replay only for the retained, complete radar snapshot."""
    at = utc(saved['as_of'])
    result = {'captured_at': saved['as_of'], 'status': 'blocked', 'top': {}}
    scoring = latest(data['scoring'], at)
    days = latest(data['schedules'], at)
    slates = free_agent_form.slates(saved, days or {})
    if not scoring or slates is None:
        return {**result, 'reason': 'Missing as-of scoring or schedule'}
    roster, legacy = saved.get('roster_review', []), saved.get('market') or {}
    shrink = legacy.get('shrink')
    if not finite(shrink):
        return {**result, 'reason': 'Missing saved shrink'}
    payload = {'settings': {'rosterSettings': (saved.get('league_settings') or {}).get('rosterSettings', {})}}
    baseline = market.evaluate(roster, slates, lineup_slot_counts(payload), at, shrink=shrink)
    old = (legacy.get('baseline') or {}).get('points')
    if not finite(old) or abs(baseline['points'] - old) > .01:
        return {**result, 'reason': 'Rebuilt baseline disagrees with radar'}
    planner = saved.get('pickup_assessment') or {}
    expected = planner.get('candidates') or []
    for basis in BASES:
        pool = []
        for p in saved.get('available', []):
            form = history(data['lines'].get(p['id'], []), at, scoring)['value']
            value = predictions(p.get('projection'), form)[basis]
            # Keep ESPN for players without form; the form arm admits missing-ESPN cards.
            pool.append(dict(p, projection=p.get('projection') if value is None else value))
        run = pickup_assessment.assess_pickups(roster, pool, slates, payload, at, saved.get('rules') or {},
                                               planner.get('matchup_through'), legacy, shrink=shrink)
        if run.get('blocked_reason'):
            return {**result, 'reason': run['blocked_reason']}
        choices = run['candidates']
        signature = lambda rows: {'adds': sorted(p['id'] for p in rows[0]['adds']),
                                  'drops': sorted(p['id'] for p in rows[0]['drops'])} if rows else None
        if basis == 'espn' and (signature(choices) != signature(expected) or
                (choices and abs(choices[0]['gain'] - expected[0]['gain']) > .01)):
            return {**result, 'reason': 'Rebuilt ESPN top disagrees with saved planner'}
        result['top'][basis] = signature(choices)
    result.update(status='ok', changed={b: result['top'][b] != result['top']['espn'] for b in BASES[1:]},
                  basis='schedule-swap-v2 full rerun; all available form replaces ESPN, otherwise ESPN retained; no outcome claim')
    return result


def report(data: dict, until: datetime, draws: int = 4000, seed: int = 20261105) -> tuple[dict, list[dict]]:
    rows, ranks, exclusions = replay(data, until)
    metrics = {}
    for horizon in ('next_game', 'rest_of_matchup'):
        metrics[horizon] = {}
        for cohort in ('paired', 'no_espn'):
            selected = [r for r in rows if r['horizon'] == horizon and r['cohort'] == cohort]
            metrics[horizon][cohort] = summarize(selected, draws, seed)
        if horizon == 'next_game':
            for cohort in ('paired', 'no_espn'):
                unique = {}
                for r in rows:
                    if r['horizon'] == horizon and r['cohort'] == cohort:
                        unique.setdefault((r['player_id'], tuple(r['events'])), r)
                metrics[horizon][cohort + '_unique_event'] = summarize(list(unique.values()), draws, seed)
            for label, select in (('paired_played', lambda r: not r['dnp']),
                                  ('paired_active', lambda r: r['injury'] == 'ACTIVE'),
                                  ('paired_schedule_verified', lambda r: r['next_schedule_verified'])):
                metrics[horizon][label] = summarize([r for r in rows if r['horizon'] == horizon and r['cohort'] == 'paired' and select(r)], draws, seed)
    ranking = {}
    for cohort in ('paired', 'expanded'):
        selected = [r for r in ranks if r['cohort'] == cohort]
        ranking[cohort] = {b: block_mean([(r['day'], float(r['top'][b] != r['top']['espn'])) for r in selected], draws, seed) for b in BASES[1:]}
    result = {'version': VERSION, 'as_of': until.isoformat(), 'read_only': True,
              'bootstrap': {'draws': draws, 'seed': seed, 'block': 'Pacific capture day', 'interval': 'percentile 95%; null with fewer than two days'},
              'source_counts': data['source_counts'], 'exclusions': exclusions, 'metrics': metrics,
              'source_sha256': hashlib.sha256(json.dumps(data, sort_keys=True, default=str).encode()).hexdigest(),
              'pool_ranking': ranking, 'pool_ranking_days': ranks,
              'radar_planner_replays': [radar_ranking(r, data) for r in data['radars']],
              'definitions': {
                  'next_game': 'First recorded settled player box strictly after capture, including explicit DNP as zero. Missing boxes are unknown, not zero; a known earlier scheduled date blocks skipping. Only the schedule_verified subset certifies the next date against an as-of schedule.',
                  'rest_of_matchup': 'Saved remaining-game count times the per-game basis; only closed horizons with exactly that many complete post-capture boxes. No zero-game rows.',
                  'sampling': 'Earliest eligible capture per Pacific day/player/horizon, chosen before form or outcome checks. unique_event additionally keeps only the earliest origin for each player-game.',
                  'comparison': 'Raw season_mean-derived card projection versus form-v1 versus fixed 50/50 blend. No shrink, health probability, FA bias correction or legal-start credit in player error metrics.',
                  'bias': 'prediction minus actual; positive is overprediction',
                  'pool_ranking': 'First full FA snapshot per day; ACTIVE players with form and positive saved remaining count, ranked by mean times count, id tie-break. Paired excludes no-ESPN players; expanded allows form-only entries. Not a legal pickup planner replay.',
                  'limitations': 'Only top-100 ownership pool and cached boxes; retrospective, short, selected sample. Overlapping targets and serial player effects make day-block intervals descriptive. No promotion credit.'},
              'promotion': 'none; retrospective reconstruction is not a frozen prospective validation',
              'panel_sha256': hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest()}
    return result, rows


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    data = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))
    parser.add_argument('--db', type=Path, default=data/'courtside.sqlite3')
    parser.add_argument('--as-of', required=True, help='Timezone-aware outcome and capture cutoff')
    parser.add_argument('--bootstrap', type=int, default=4000)
    parser.add_argument('--seed', type=int, default=20261105)
    parser.add_argument('--rows-out', type=Path)
    args = parser.parse_args()
    if args.bootstrap < 100:
        parser.error('--bootstrap must be at least 100')
    if args.rows_out and args.rows_out.resolve().is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error('--rows-out must be outside the repository')
    if args.rows_out and args.rows_out.resolve() == args.db.resolve():
        parser.error('--rows-out must not replace the input database')
    until = utc(args.as_of)
    with sqlite3.connect(f'{args.db.resolve().as_uri()}?mode=ro', uri=True) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')  # One consistent read snapshot while collection continues.
        accounts = db.execute('SELECT DISTINCT account_id,season FROM free_agent_snapshots').fetchall()
        if len(accounts) != 1:
            parser.error('Exactly one saved account/season is required')
        evidence, rows = report(load(db, *accounts[0], until), until, args.bootstrap, args.seed)
    if args.rows_out:
        args.rows_out.parent.mkdir(parents=True, exist_ok=True)
        args.rows_out.write_text(json.dumps(rows, indent=2) + '\n')
        args.rows_out.chmod(0o600)
    print(json.dumps(evidence, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
