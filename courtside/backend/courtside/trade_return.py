"""Trade-only recovery scenarios from a frozen historical prior and saved inputs."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from functools import lru_cache
import json
from pathlib import Path
from random import Random

from espn.lineup import BENCH_SLOT, IR_SLOT, _match_scheduled, _starting_instances, active_ir_holds, lineup_slot_counts
from . import forecast_model

VERSION = 'trade-return-v1'
MODEL_PATH = Path(__file__).with_name('trade_return_model.json')
CAP = 30
RAMP = 5
PLAY = .97


@lru_cache(maxsize=1)
def load_model():
    if not MODEL_PATH.is_file():
        return None
    return json.loads(MODEL_PATH.read_text())


def ramp_bucket(total):
    return sum(total > end for end in (2, 5, 10, 20))


def injury_distribution(model, missed, body=None):
    """Mass on total missed games, conditional on at least this many misses.

    The omitted mass covers censored/unresolved returns. An empty risk set
    stops the curve and never forces a return on the last modeled game.
    """
    if missed is None:
        return {}
    hazard = model['hazards'].get(body, model['hazards']['pooled'])
    remaining, probabilities = 1., {}
    for total in range(max(1, missed), min(len(hazard), CAP + 1)):
        if hazard[total] is None:
            break
        event = remaining * hazard[total]
        probabilities[total] = event
        remaining -= event
    return probabilities


def dated_distribution(dates, plan, as_of):
    if not plan or plan['rule'] != 'return_date':
        return {}
    index = next((i for i, day in enumerate(dates) if day >= plan['return_date']), len(dates))
    if index == len(dates):
        return {}
    rate = forecast_model.availability('OUT', dates[index], as_of, plan=plan)['p_play']
    return {index: rate, index + 1: 1 - rate}


def injury_events(model, dates, missed, body=None, plan=None, as_of=None):
    """(future schedule index, ramp bucket, mass). Each draw uses one event."""
    cohort = injury_distribution(model, missed, body)
    dated = plan and plan['rule'] == 'return_date'
    historical_share = .5 if cohort and dated else float(not dated)
    modeled = [(total - (missed or 0), ramp_bucket(total), p * historical_share)
               for total, p in cohort.items()]
    if dated:
        modeled.extend((i, ramp_bucket((missed or 0) + i), p * (1 - historical_share))
                       for i, p in dated_distribution(dates, plan, as_of).items())
    return [(i, bucket, p) for i, bucket, p in modeled if p > 0 and i < len(dates)]


def expected_games(model, events, count):
    """Exact expected FPTS multipliers for the same draws used by the lens."""
    totals = [0.] * count
    for first, bucket, probability in events:
        ramp = model['fpts_ramp'][bucket]
        states = [0.] * (RAMP + 1)
        states[1] = probability
        totals[first] += probability * ramp[0]
        for i in range(first + 1, count):
            totals[i] += PLAY * sum(weight * ratio for weight, ratio in zip(states, (*ramp, 1.)))
            for step in range(RAMP - 1, -1, -1):
                states[step + 1] += PLAY * states[step]
                states[step] *= 1 - PLAY
    return totals


def box_observations(db, account, ids, *, as_of):
    """Only settled boxes known at this capture, keyed by player and scoring date."""
    from .breakouts import utc

    games = {}
    sql = """SELECT player_id,payload FROM breakout_games
             WHERE account_id=? AND season=? AND player_id IN (SELECT value FROM json_each(?))"""
    for pid, raw in db.execute(sql, (account['id'], account['season'], json.dumps(sorted(ids)))):
        box = json.loads(raw)
        if (box.get('tipoff') and box.get('observed_at') and not box.get('unreadable')
                and utc(box['observed_at']) <= datetime.fromisoformat(as_of)):
            day = forecast_model.scoring_date(utc(box['tipoff']))
            games.setdefault(pid, {})[day] = box
    return games


def prepare(db, account, saved, schedule, reports, policy):
    """Attach private as-of inputs to a workbench snapshot, including older captures on replay."""
    from . import absence, limbo

    model = load_model()
    if not model or model['verdict'] == 'off':
        return saved
    calendar = schedule.get('days', {})
    start = date.fromisoformat(saved['start'])
    today = start - timedelta(days=1)
    march = date(saved['_season'], 3, 31)
    through = max(date.fromisoformat(saved['end']), march)
    days = [(start + timedelta(days=i)).isoformat() for i in range((through - start).days + 1)]
    if any(d not in calendar for d in days):
        return saved
    entries = {e['playerId']: e for e in saved['_entries']}
    absent = {p['id'] for p in saved['players'] if p['injury'] in forecast_model.OUT_STATUSES | {'SUSPENSION'}
              or entries[p['id']]['lineupSlotId'] == IR_SLOT}
    tables = limbo._tables(db)
    boxes = box_observations(db, account, absent, as_of=saved['captured_at']) if 'breakout_games' in tables else {}
    news = {}
    if 'news_classifications' in tables:
        for pid, raw in db.execute(
                'SELECT player_id,payload FROM news_classifications WHERE classified_at<=? '
                'AND player_id IN (SELECT value FROM json_each(?)) ORDER BY seq',
                (saved['captured_at'], json.dumps(sorted(absent)))):
            news[pid] = json.loads(raw)
    records = {}
    if 'absence_runs' in tables:
        row = db.execute('SELECT payload FROM absence_runs WHERE run_at<=? ORDER BY seq DESC LIMIT 1',
                         (saved['captured_at'],)).fetchone()
        if row:
            records = {r['id']: r for r in json.loads(row[0]).get('records', [])}
    limbo_model = limbo.load_model() or {}
    reports = {int(pid): report for pid, report in reports.items()}
    active_holds = active_ir_holds(policy.get('ir_holds'), today)
    metadata = {}
    for p in saved['players']:
        pid = p['id']
        if pid not in absent:
            continue
        player = entries[pid]['playerPoolEntry']['player']
        dates = forecast_model.team_dates(calendar, player.get('proTeamId'))
        future = [d for d in dates if days[0] <= d <= days[-1]]
        if not future:
            continue
        report = reports.get(pid) or {}
        record = records.get(pid) or {}
        last = max((d for d, b in boxes.get(pid, {}).items() if b.get('minutes', 0) > 0), default=None)
        profile = limbo.profile(limbo_model, p['name'], today)
        request = (profile or {}).get('request')
        current_request = (request and schedule.get('first', min(calendar)) <= request <= today.isoformat()
                           and (last is None or last < request))
        category = limbo.category(record, news.get(pid))
        if current_request:
            category = 'sitting'
        elif report.get('type') == 'Personal':
            category = category or 'away'
        elif p['injury'] == 'SUSPENSION' or report.get('type') == 'Suspension':
            category = category or 'suspension'
        body = None
        elapsed = None
        min_return = next((h['until'] for h in policy.get('ir_holds', [])
                           if pid in active_holds and h['id'] == pid), '')
        plan = forecast_model.return_plan('OUT', report, today, dates, full_schedule=True)
        if category:
            if category == 'sitting':
                cases = limbo.curve_cases(limbo_model) if limbo_model else []
                live = (profile if current_request else None) or {'initiator': 'player'}
                curve = limbo.fit_curve([(c['days'], c['horizon']) for c in cases],
                                        [limbo.weight(c, live) for c in cases])
            else:
                curve = limbo_model.get('curves', {}).get(category)
            onset = request if current_request else (news.get(pid) or {}).get('out_since')
            onset = onset or last or (record.get('official') or {}).get('game_date')
            basis = f'limbo-v1.1 · {category.replace("sitting", "trade request")}'
            previous, events = 0., []
            if curve and onset:
                elapsed = max(0, (today - date.fromisoformat(onset[:10])).days)
                for i, d in enumerate(future):
                    back = limbo.p_back(curve, elapsed + (date.fromisoformat(d) - today).days, elapsed)
                    if back > previous:
                        events.append((i, None, back-previous))
                    previous = back
            else:
                basis += ' · onset or curve unavailable'
            injury = False
        else:
            official = record.get('official') or {}
            reason = official.get('reason') if not official.get('stale') else None
            path = absence.diagnosis(reason or report.get('type'))
            if path and path[0] == 'injury':
                body = path[1]
            elapsed = (sum(last < d < today.isoformat() for d in dates)
                       + int(bool(boxes.get(pid, {}).get(today.isoformat(), {}).get('dnp')))
                       if last in dates else None)
            events = injury_events(model, future, elapsed, body, plan, today)
            if p['injury'] == 'ACTIVE':
                events = [(0, None, 1.)]
                basis = 'active in IR'
            elif plan and plan['rule'] == 'return_date':
                basis = ('historical + ESPN date (untested blend)' if injury_distribution(model, elapsed, body)
                         else 'ESPN date only · absence length unsupported')
            elif elapsed is None or not injury_distribution(model, elapsed, body):
                basis = 'injury · absence length unsupported'
            else:
                basis = 'historical injury curve'
            onset = last
            injury = p['injury'] in forecast_model.OUT_STATUSES
        metadata[str(pid)] = {'basis': basis, 'games_missed': elapsed if injury else None,
                              'espn_date': (plan or {}).get('return_date'), 'espn_plan': plan, 'dates': future, 'events': events,
                              'onset_anchor': onset, 'injury': injury, 'hold_until': min_return,
                              'pro_team': player.get('proTeamId')}
    players = [{**p, 'return_selectable': str(p['id']) in metadata and p.get('private_ppg') is not None
                and p.get('public_source') == 'season_projection_average'
                and p.get('disabled_reason') != 'Protected' and p['id'] not in active_holds}
               for p in saved['players']]
    return {**saved, 'players': players, '_return': {'metadata': metadata, 'days': {d: calendar[d] for d in days}}}


class Scenarios:
    """Paired legal lineups for the two rosters, using shared player-level draws."""

    DRAWS = 64

    def __init__(self, saved):
        self.saved = saved
        self.model = load_model()
        self.cards = {p['id']: p for p in saved['players']}
        self.teams = {t['id']: t for t in saved['teams']}
        self.entries = {e['playerId']: e for e in saved['_entries'] if e['playerId'] in self.cards}
        self.players = {pid: e['playerPoolEntry']['player'] for pid, e in self.entries.items()}
        self.data = saved['_return']['metadata']
        self.days = sorted(saved['_return']['days'])
        self.schedule = saved['_return']['days']
        self.last_week = self.days.index(saved['end']) + 1
        self.march_end = f"{saved['_season']}-03-31"
        self.march_days = [i for i, d in enumerate(self.days) if d <= self.march_end]
        counts = lineup_slot_counts({'settings': saved['_settings']})
        self.slots = _starting_instances(counts)
        self.active_cap = len(self.slots) + counts.get(BENCH_SLOT, 0)
        self.ir_cap = counts.get(IR_SLOT, 0)
        self.limits = {int(pos): int(n) for pos, n in
                       saved['_settings']['rosterSettings'].get('positionLimits', {}).items() if int(n) > 0}
        self.ir = {pid for pid, e in self.entries.items() if e['lineupSlotId'] == IR_SLOT}
        self.owned = {tid: frozenset(p['id'] for p in self.cards.values() if p['team_id'] == tid) for tid in self.teams}
        self.dates = {pid: [i for i, d in enumerate(self.days) if p.get('proTeamId') in self.schedule[d]]
                      for pid, p in self.players.items()}
        self.expected, self.paths = {}, {}
        self.cut_costs = {}
        self._prepare_paths()

    def _prepare_paths(self):
        as_of = date.fromisoformat(self.saved['start']) - timedelta(days=1)
        for pid, card in self.cards.items():
            value = card['private_ppg'] or 0.
            dates = self.dates[pid]
            if absence := self.data.get(str(pid)):
                events = absence['events']
                expected = expected_multipliers(self.model, events, len(dates))
                self.expected[pid] = {i: value * f for i, f in zip(dates, expected)}
                rng = Random(pid)
                order = list(range(self.DRAWS))
                rng.shuffle(order)
                samples = []
                for sample in order:
                    u = (sample + .5) / self.DRAWS
                    first, bucket = len(dates), None
                    for j, kind, mass in events:
                        u -= mass
                        if u < 0:
                            first, bucket = j, kind
                            break
                    ramp = self.model['fpts_ramp'][bucket] if bucket is not None else ()
                    played, points = 0, {}
                    for i in dates[first:]:
                        if not played or rng.random() < PLAY:
                            points[i] = value * (ramp[played] if played < len(ramp) else 1.)
                            played += 1
                    samples.append(points)
                self.paths[pid] = samples
            else:
                self.expected[pid] = {i: value * forecast_model.availability(card['injury'], self.days[i], as_of,
                                      next_game=(j == 0))['p_play'] for j, i in enumerate(dates)}

    def _lineup(self, active, i, paths=None):
        values = {pid: (paths.get(pid, self.expected[pid]) if paths else self.expected[pid]).get(i, 0.)
                  for pid in active}
        available = [{'player_id': pid, 'value': value, 'eligible_slots': self.players[pid].get('eligibleSlots', [])}
                     for pid, value in sorted(values.items(), key=lambda x: (-x[1], x[0])) if value > 0]
        return {pid: values[pid] for pid in _match_scheduled(available, self.slots)}

    def _excess(self, active):
        counts = Counter(self.players[pid].get('defaultPositionId') for pid in active)
        return max(0, len(active) - self.active_cap) + sum(max(0, counts[pos]-n) for pos, n in self.limits.items())

    def _cost(self, active, day):
        key = frozenset(active)
        if key not in self.cut_costs:
            # Same remaining calendar and legal-start engine for every candidate.
            totals = [0.] * (len(self.days) + 1)
            for i in range(len(self.days)-1, -1, -1):
                totals[i] = totals[i+1] + sum(self._lineup(key, i).values())
            self.cut_costs[key] = totals
        return self.cut_costs[key][day]

    def _cut(self, active, drops, i):
        excess = self._excess(active)
        options = [(self._excess(active - {pid}), pid) for pid in active & drops]
        if not options or min(options)[0] >= excess:
            return None
        best_excess = min(options)[0]
        return max((pid for left, pid in options if left == best_excess),
                   key=lambda pid: (self._cost(active - {pid}, i), -pid))

    def _initial(self, tid, give, get, drops):
        ours = self.owned[tid] - give
        ir = set(ours & self.ir)
        active = set(ours - ir)
        for pid in sorted(get, key=lambda p: (p not in self.ir, p)):
            if (len(ir) < self.ir_cap and self.cards[pid]['injury'] in forecast_model.OUT_STATUSES
                    and IR_SLOT in self.players[pid].get('eligibleSlots', [])):
                ir.add(pid)
            else:
                active.add(pid)
        if not give and not get and self._excess(active):
            raise ValueError(f"{self.teams[tid]['name']} exceeds the saved active roster limits")
        cuts = []
        while self._excess(active):
            cut = self._cut(active, drops, 0)
            if cut is None:
                raise ValueError(f"{self.teams[tid]['name']} has no eligible cut that makes the trade roster legal")
            active.remove(cut)
            cuts.append(self.cards[cut]['name'])
        return active, ir, cuts

    def roster(self, tid, give=frozenset(), get=frozenset(), *, drops=None):
        drops = set(self.teams[tid]['drops'] if drops is None else drops) - give
        start_active, start_ir, cuts = self._initial(tid, give, get, drops)
        absences = {pid for pid in start_active | start_ir if str(pid) in self.data}
        points, individual, starts, actions = [0.] * len(self.days), defaultdict(Counter), Counter(), defaultdict(Counter)
        for trial in range(self.DRAWS):
            paths = {pid: self.paths[pid][trial] for pid in absences}
            active, ir = set(start_active), set(start_ir)
            for i, day in enumerate(self.days):
                for pid in sorted(ir):
                    meta = self.data.get(str(pid)) or {}
                    if i not in paths.get(pid, {}) or day <= meta.get('hold_until', ''):
                        continue
                    target = active | {pid}
                    cut = None
                    if self._excess(target):
                        cut = self._cut(target, drops - {pid}, i)
                        if cut is None or self._excess(target - {cut}):
                            continue
                        target.remove(cut)
                    actions[pid][cut] += 1
                    active = target
                    ir.remove(pid)
                for pid, value in self._lineup(active, i, paths).items():
                    points[i] += value
                    if pid in absences:
                        individual[pid][i] += value
                        starts[pid] += self.days[i] <= self.march_end
        players = []
        for pid in sorted(absences):
            pts = individual[pid]
            activations = actions[pid]
            meta = self.data[str(pid)]
            players.append({'id': pid, 'name': self.cards[pid]['name'],
                **{k: meta[k] for k in ('basis', 'games_missed', 'espn_date')},
                'weekly_fpts': self._weekly([pts[i] for i in range(self.last_week)]),
                'through_march': round(sum(pts[i] for i in self.march_days)/self.DRAWS, 1),
                'starts_through_march': round(starts[pid]/self.DRAWS, 1),
                'ir': pid in start_ir, 'activation_cuts': [
                    {'name': self.cards[cut]['name'] if cut is not None else None,
                     'probability': round(n/self.DRAWS, 3)} for cut, n in activations.most_common()]})
        return {'weekly_fpts': self._weekly(points),
                'through_march': round(sum(points[i] for i in self.march_days)/self.DRAWS, 1),
                'cuts': cuts, 'players': players}

    def _weekly(self, points):
        return [round(sum(points[i:min(i+7, self.last_week)])/self.DRAWS, 1)
                for i in range(0, self.last_week, 7)]

    def header(self):
        return {'version': VERSION, 'label': ('Failed holdout, display only' if self.model['verdict'] == 'failed holdout'
                                               else 'Unproven, display only'),
                'start': self.saved['start'], 'end': self.saved['end'],
                'march_end': self.march_end}

    def board(self):
        players, unavailable = [], []
        for tid, ids in self.owned.items():
            if any(str(pid) in self.data for pid in ids):
                try:
                    result = self.roster(tid)
                except ValueError as error:
                    unavailable.append(str(error))
                    continue
                players.extend({**p, 'team_id': tid, 'team': self.teams[tid]['name'],
                                'selectable': self.cards[p['id']].get('return_selectable', False)}
                               for p in result['players'])
        return {**self.header(), 'players': sorted(players, key=lambda p: p['name']), 'unavailable': unavailable}

    def package(self, partner, give, get, *, drops=None):
        ours = self.saved['our_team_id']
        a, b = frozenset(give), frozenset(get)
        if (partner == ours or partner not in self.owned or not 1 <= len(a) == len(give) <= 3
                or not 1 <= len(b) == len(get) <= 3 or not a <= self.owned[ours] or not b <= self.owned[partner]
                or any(not (self.cards[p]['selectable'] or self.cards[p].get('return_selectable')) for p in a | b)):
            raise ValueError('Choose an eligible package with one to three players per side')
        return {**self.header(), 'teams': [
            {'id': tid, 'name': self.teams[tid]['name'], 'before': self.roster(tid),
             'after': self.roster(tid, out, inc, drops=drops if tid == ours else None)}
            for tid, out, inc in ((ours, a, b), (partner, b, a))]}


def freeze(db, account, saved):
    """Freeze the first comparable timing prediction per injury/absence anchor."""
    from .injury_feed import canonical

    model = load_model()
    start = date.fromisoformat(saved['start'])
    as_of = start - timedelta(days=1)
    end = as_of + timedelta(days=28)
    if end.isoformat() not in saved['_return']['days']:
        return
    cards = {p['id']: p for p in saved['players']}
    rows = []
    for raw_id, meta in saved['_return']['metadata'].items():
        pid = int(raw_id)
        if not meta['onset_anchor'] or not meta['events'] or cards[pid]['private_ppg'] is None:
            continue
        dates = [d for d in meta['dates'] if d <= end.isoformat()]
        if not dates:
            continue
        plan = meta['espn_plan']
        baseline = [forecast_model.availability('OUT', d, as_of, next_game=(i == 0), plan=plan)['p_play']
                    for i, d in enumerate(dates)]
        events = [(i, b, p) for i, b, p in meta['events'] if i < len(dates)]
        modeled = expected_multipliers(model, events, len(dates))
        value = cards[pid]['private_ppg']
        buckets = [(date.fromisoformat(d) - start).days // 7 for d in dates]
        payload = {'captured_at': saved['captured_at'], 'dates': dates, 'buckets': buckets,
                   'baseline': [value*x for x in baseline], 'candidate': [value*x for x in modeled],
                   'dated': bool(meta['espn_date']), 'injury': meta['injury'], 'basis': meta['basis'],
                   'start': start.isoformat(), 'end': end.isoformat(), 'pro_team': meta['pro_team']}
        rows.append((account['id'], account['season'], pid, meta['onset_anchor'], canonical(payload)))
    if rows:
        with db:
            db.execute("""CREATE TABLE IF NOT EXISTS trade_return_freezes (
                account_id TEXT, season INTEGER, player_id INTEGER, onset_anchor TEXT, payload TEXT,
                PRIMARY KEY(account_id,season,player_id,onset_anchor))""")
            db.executemany('INSERT INTO trade_return_freezes VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING', rows)


def expected_multipliers(model, events, count):
    expected = expected_games(model, [(i, b, p) for i, b, p in events if b is not None], count)
    for first, bucket, mass in events:
        if bucket is None:
            expected[first] += mass
            for i in range(first + 1, count):
                expected[i] += mass * PLAY
    return expected


def package_lines(lens):
    lines = [f"{lens['version']} · {lens['label']}"]
    if lens.get('error'):
        return lines + [lens['error']]
    for t in lens['teams']:
        before, after = t['before'], t['after']
        weekly = ', '.join(f'{a-b:+.1f}' for a, b in zip(after['weekly_fpts'], before['weekly_fpts']))
        lines.append(f"{t['name']} · weekly FPTS Δ {weekly} · through March {after['through_march']-before['through_march']:+.1f}")
        if after['cuts']:
            lines.append(f"  Trade cuts · {', '.join(after['cuts'])}")
        for label, roster in (('Before', before), ('After', after)):
            for p in roster['players']:
                lines.append(f"  {label} · {player_line(p)}")
    return lines


def player_line(p):
    cuts = ', '.join(f"{c['name'] or 'open active spot'} ({c['probability']:.0%})" for c in p['activation_cuts'])
    timing = ', '.join(f'{n:.1f}' for n in p['weekly_fpts'])
    date_hint = f" · ESPN {p['espn_date']}" if p.get('espn_date') else ''
    return (f"{p['name']} · {p['basis']}{date_hint} · weekly FPTS {timing} · "
            f"{p['through_march']:.1f} FPTS through March"
            + (f" · activation {cuts or 'unavailable in these draws'}" if p['ir'] else ''))
