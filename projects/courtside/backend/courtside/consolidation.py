"""Matched-budget legal lineups for private trade scenarios."""
from collections import Counter
from datetime import date, datetime, timedelta
from functools import lru_cache
from itertools import combinations
import json
import time

from espn.lineup import IR_SLOT, _match_scheduled, _starting_instances, lineup_slot_counts
from . import forecast_model, season_v2, stream_value, trade_pricing
from .today import SLOTS

VERSION = 'consolidation-v1'
PAIR_LIMIT = 250
HEADLINES = 5
LONG_SHOTS = 3
TRIALS = 2000
BASES = {'private': 'private_ppg', 'public': 'public_ppg', 'perceived': 'perceived_ppg'}


def dates(start, end):
    return [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]


def evidence(db, saved, account):
    """Load as-of inputs for the odds and the dated borrowed-role exception."""
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    stamp = saved['captured_at']
    day = (date.fromisoformat(saved['start']) - timedelta(days=1)).isoformat()
    replay = None
    if 'season_replays' in tables:
        rows = db.execute('SELECT payload FROM season_replays WHERE account_id=? AND season=? '
                          'AND captured_at<=? AND captured_at>=? ORDER BY captured_at DESC LIMIT 12',
                          (account['id'], account['season'], stamp, day))
        for (raw,) in rows:
            row = json.loads(raw)
            if (row.get('scoring_date') == day and (row.get('season_v2') or {}).get('v2_scaled')
                    and row.get('season_v2_inputs') and row.get('roster_version') == saved.get('roster_version')):
                replay = row
                break
    roles = {}
    if 'role_runs' in tables:
        row = db.execute('SELECT captured_at,payload FROM role_runs WHERE captured_at<=? '
                         'ORDER BY captured_at DESC LIMIT 1', (stamp,)).fetchone()
        if row and datetime.fromisoformat(stamp) - datetime.fromisoformat(row[0]) <= timedelta(hours=36):
            for player in json.loads(row[1]).get('players', []):
                pending = sorted((until, name) for name, until in (player.get('returns') or {}).items()
                                 if player.get('cause') == 'teammate out' and until
                                 and day <= until <= (date.fromisoformat(day) + timedelta(days=14)).isoformat())
                if pending:
                    until, name = pending[0]
                    roles[player['id']] = f'Borrowed role, {name} due {until}'
    return replay, roles


class Scenarios:
    def __init__(self, saved, board, schedule, replay=None, roles=None):
        self.saved = saved
        self.players = {p['id']: p for p in saved['players']}
        self.raw = {e['playerId']: e['playerPoolEntry']['player'] for e in saved['_entries']}
        self.teams = {t['id']: t for t in saved['teams']}
        self.occupants = {tid: frozenset(p['id'] for p in self.players.values()
                                       if p['team_id'] == tid) for tid in self.teams}
        ir = {e['playerId'] for e in saved['_entries'] if e['lineupSlotId'] == IR_SLOT}
        self.occupants = {tid: roster - ir for tid, roster in self.occupants.items()}
        # An OUT occupant can return to his existing active roster spot. IR routes
        # need an explicit activation and belong to trade-return-v1.
        self.ids = self.occupants
        self.ours = saved['our_team_id']
        self.partners = {p['id']: p for p in board.get('partners', [])}
        self.roles = roles or {}
        self.replay = replay
        self.start = date.fromisoformat(saved['start'])
        self.end = date.fromisoformat(saved['windows'][-1]['end'])
        self.days = dates(self.start, self.end)
        self.short = self.days[:28]
        self.schedule = schedule
        if not self.days or any(day not in schedule for day in self.days):
            raise ValueError('Complete NBA schedule through the final playoff date is unavailable.')
        counts = lineup_slot_counts({'settings': saved['_settings']})
        self.slots = _starting_instances(counts)
        self.capacity = len(self.slots) + counts.get(12, 0)
        self.caps = {int(pos): int(cap) for pos, cap in
                     saved['_settings']['rosterSettings'].get('positionLimits', {}).items() if int(cap) > 0}
        self.positions = {pid: player.get('defaultPositionId') for pid, player in self.raw.items()}
        self.replacement = saved.get('replacement') or {}
        self.repid = self.replacement.get('id')
        self.stream_end = stream_value.through(self.start, self.end).isoformat()
        self.baseline = None
        self.odds_unavailable = False
        self.lineup = lru_cache(maxsize=80000)(self._lineup)
        self.short_value = lru_cache(maxsize=12000)(self._short_value)
        self.stream = lru_cache(maxsize=12000)(self._stream)
        values = {pid: {basis: p.get(field) or 0.0 for basis, field in BASES.items()}
                  for pid, p in self.players.items()}
        if self.repid is not None:
            values[self.repid] = dict.fromkeys(BASES, self.replacement['ppg'])
        self.projection_ranks = {pid: rank for rank, pid in enumerate(
            sorted(self.players, key=lambda pid: (-values[pid]['public'], pid)), 1)}
        as_of = (self.start - timedelta(days=1)).isoformat()
        dates_by_team = {pro: sorted(forecast_model.team_dates(schedule, pro))
                         for pro in {p.get('proTeamId') for p in self.raw.values()}}
        self.slates = {basis: {} for basis in BASES}
        shrink = (saved.get('model') or {}).get('shrink', {}).get('factor', 1)
        reports = {p['id']: p.get('injury_report') for t in
                   (replay or {}).get('season_v2_inputs', {}).get('rosters', []) for p in t['players']}
        for pid, p in self.raw.items():
            team_days = dates_by_team[p.get('proTeamId')]
            injury = p.get('injuryStatus') or 'ACTIVE'
            plan = forecast_model.return_plan(injury, reports.get(pid), as_of, team_days, full_schedule=True)
            next_game = next((day for day in team_days if day >= as_of), None)
            for day in team_days:
                if day < self.days[0] or day > self.days[-1]:
                    continue
                chance = forecast_model.availability(injury, day, as_of, next_game=day == next_game, plan=plan)['p_play']
                for basis, mean in values[pid].items():
                    points = mean * shrink * chance if basis == 'private' else (
                        mean * chance if injury in ('OUT', 'INJURY_RESERVE') else mean)
                    if points > 0:
                        self.slates[basis].setdefault(day, []).append(
                            {'player_id': pid, 'eligible_slots': p.get('eligibleSlots') or [], 'value': points})
        for slates in self.slates.values():
            for rows in slates.values():
                rows.sort(key=lambda p: (-p['value'], p['player_id']))

    def _lineup(self, basis, day, roster):
        scheduled = [p for p in self.slates[basis].get(day, ()) if p['player_id'] in roster]
        assignment = _match_scheduled(scheduled, self.slots)
        return sum(p['value'] for p in scheduled if p['player_id'] in assignment), tuple(assignment.values())

    def legal(self, occupants):
        counts = Counter(self.positions[pid] for pid in occupants)
        return len(occupants) <= self.capacity and all(counts[pos] <= cap for pos, cap in self.caps.items())

    def _stream(self, roster, occupants):
        if self.repid is None or not self.legal(occupants | {self.repid}):
            return None
        augmented = roster | {self.repid}
        for day in self.short[:stream_value.DAYS]:
            if self.lineup('private', day, augmented)[0] > self.lineup('private', day, roster)[0] + 1e-8:
                return self.repid
        return None

    def line(self, basis, day, roster, stream):
        if stream is not None and day <= self.stream_end:
            roster = roster | {stream}
        return self.lineup(basis, day, roster)

    def _short_value(self, basis, roster, stream=None):
        return sum(self.line(basis, day, roster, stream)[0] for day in self.short)

    def selectable(self, pid):
        p = self.players[pid]
        if p.get('consolidation_protected'):
            return False
        return p['selectable'] or (p['team_id'] != self.ours and p.get('injury') == 'OUT'
                                   and p.get('public_source') == 'season_projection_average')

    def roster_change(self, tid, remove, add):
        roster, occupied = (self.ids[tid] - remove) | add, (self.occupants[tid] - remove) | add
        excess = max(0, len(occupied) - self.capacity)
        # Consider only incumbents with prices who are explicitly droppable.
        drops = sorted((self.ids[tid] & set(self.teams[tid]['drops'])) - remove -
                       {pid for pid in roster if self.players[pid].get('consolidation_protected') or not self.players[pid].get('public_ppg')})
        options = (frozenset(c) for c in combinations(drops, excess))
        legal = [cut for cut in options if self.legal(occupied - cut)]
        if not legal:
            return None
        if not excess:
            return roster, occupied, frozenset()
        # An early vacancy can make a valuable returner look like a free cut.
        # Choose the legal cut with the lowest lost ESPN starts through March.
        cut = min(legal, key=lambda cut: (-sum(self.lineup('public', day, roster - cut)[0] for day in self.days),
                                         tuple(sorted(cut))))
        return roster - cut, occupied - cut, cut

    def after(self, partner, give, get):
        give, get = frozenset(give), frozenset(get)
        if not (partner in self.partners and give <= self.ids[self.ours] and get <= self.ids[partner]
                and all(self.selectable(p) for p in give | get)):
            return None
        ours = self.roster_change(self.ours, give, get)
        theirs = self.roster_change(partner, get, give)
        return {self.ours: ours, partner: theirs} if ours is not None and theirs is not None else None

    def four_week(self, tid, change, basis):
        after, occupied, _ = change
        before = self.ids[tid]
        stream_before = self.stream(before, self.occupants[tid])
        stream_after = self.stream(after, occupied)
        a = self.short_value(basis, before, stream_before)
        b = self.short_value(basis, after, stream_after)
        return a, b

    def need_filled(self, partner, change):
        after, occupied, _ = change
        before = self.ids[partner]
        a = self.stream(before, self.occupants[partner])
        b = self.stream(after, occupied)
        net = Counter()
        for day in self.short:
            net.update(self.line('public', day, after, b)[1])
            net.subtract(self.line('public', day, before, a)[1])
        return {SLOTS[slot]: count for slot, count in net.items()
                if count > 0 and SLOTS[slot] in self.partners[partner].get('need', [])}

    def market_flags(self, partner, get):
        flags = []
        for pid in sorted(get):
            p = self.players[pid]
            if not trade_pricing.brand_flag(p, projection_rank=self.projection_ranks[pid]):
                continue
            reasons = []
            if p['injury'] in ('OUT', 'INJURY_RESERVE'):
                reasons.append(p['injury'])
            if self.partners[partner].get('standing', 0) > len(self.teams) - 3:
                reasons.append('Bottom-three partner')
            if pid in self.roles:
                reasons.append(self.roles[pid])
            flags.append({'id': pid, 'name': p['name'], 'sell_reasons': reasons})
        return flags

    def package(self, partner, give, get, changes=None, *, odds=True):
        changes = changes if changes is not None else self.after(partner, give, get)
        if changes is None:
            return {'version': VERSION, 'error': 'No legal priced roster for one side of this package.'}
        flags = self.market_flags(partner, get)
        rows = []
        for tid, (after, occupied, cuts) in changes.items():
            before = self.ids[tid]
            a = self.stream(before, self.occupants[tid])
            b = self.stream(after, occupied)
            values = {}
            for basis in BASES:
                x, y = self.four_week(tid, changes[tid], basis)
                values[basis] = {'before': round(x, 2), 'after': round(y, 2), 'gain': round(y - x, 2)}
            march = sum(self.line('private', day, after, b)[0] - self.line('private', day, before, a)[0]
                        for day in self.days)
            rows.append({'id': tid, 'name': self.teams[tid]['name'], 'four_week': values,
                         'through_march_gain': round(march, 2), 'cuts': [self.players[p]['name'] for p in sorted(cuts)],
                         'cut_ids': sorted(cuts),
                         'stream_before': self.replacement.get('name') if a else None,
                         'stream_after': self.replacement.get('name') if b else None,
                         'stream_fpts_before': round(self.short_value('private', before, a) - self.short_value('private', before), 2) if a else 0.0,
                         'stream_fpts_after': round(self.short_value('private', after, b) - self.short_value('private', after), 2) if b else 0.0})
        result = {'version': VERSION, 'partner_team_id': partner,
                  'give': [self.card(p) for p in sorted(give)], 'get': [self.card(p) for p in sorted(get)],
                  'teams': rows, 'need_filled': self.need_filled(partner, changes[partner]), 'brand': flags,
                  'sends': [self.wire(p) for p in sorted(give)], 'held_piece': any(self.held(p) for p in give),
                  'long_shot': any(not f['sell_reasons'] for f in flags)}
        if odds:
            self.with_odds(result, changes)
        return result

    def card(self, pid):
        p = self.players[pid]
        return {**{key: p[key] for key in ('id', 'name', 'pos')}, 'acquired': p.get('acquired')}

    def held(self, pid):
        """Drafted or traded for: a piece the partner could not have added off the wire."""
        return (self.players[pid].get('acquired') or {}).get('how') in ('draft', 'trade')

    def wire(self, pid):
        """Our piece beside the best active free agent in the market view a partner sees: ESPN blended
        toward recent box lines (market-heat-v3) on both sides. Older captures fall back to ESPN alone."""
        p = self.players[pid]
        market = self.saved.get('market_free_agent')
        if market:
            ours, free, basis = p.get('perceived_ppg'), market['market_ppg'], 'market'
            name, form = market['name'], market.get('form_ppg')
        else:
            ours, free, basis = p.get('public_ppg'), self.replacement.get('ppg'), 'espn'
            name, form = self.replacement.get('name'), None
        return {'id': pid, 'name': p['name'], 'acquired': p.get('acquired'), 'basis': basis,
                'ppg': ours, 'free_agent': name, 'free_agent_ppg': free, 'free_agent_form_ppg': form,
                'wire_level': free is not None and (ours or 0) <= free}

    def with_odds(self, row, changes):
        for t in row['teams']:
            t['odds'] = None
        if not self.replay or self.odds_unavailable:
            return
        if self.baseline is None:
            try:
                self.baseline = Odds(self.replay)
            except (ValueError, KeyError, FileNotFoundError):
                self.odds_unavailable = True
                return
        before, after = self.baseline.compare(self, changes)
        for t in row['teams']:
            t['odds'] = {k: {'before': before[t['id']][k], 'after': after[t['id']][k]}
                         for k in ('playoff_pct', 'title_pct')}


class Odds:
    """Apply weekly legal-lineup differences to common season-v2.1 score draws."""
    def __init__(self, replay):
        inputs = replay['season_v2_inputs']
        self.teams = inputs['rosters']
        self.calendar = replay['calendar']
        self.rules = inputs['rules']
        self.current = replay['matchup_id']
        self.fixed = replay['fixed']
        self.pairs = {int(k): v for k, v in inputs['pairings'].items()}
        self.trials = min(TRIALS, replay['season_v2']['trials'])
        parameters = season_v2.load_parameters()
        if not parameters.get('dispersion') or season_v2.approved_candidate(parameters['dispersion']):
            raise ValueError('Season-v2.1 parameters unavailable.')
        self.scale = parameters['dispersion']['scales']['1w' if len(self.pairs) == 1 else '2w+']
        self.draws, _ = season_v2.simulate_scores(
            {**inputs, 'pool': None, 'slot_counts': {int(k): v for k, v in inputs['slot_counts'].items()}},
            parameters, self.calendar, self.current, replay['scoring_date'], trials=self.trials,
            seed=replay['season_v2']['seed'], absence=parameters['absence'],
            out_later=forecast_model.SEASON_V2_CURRENT_PLAY['OUT_later'])
        self.days = {day: i for i, w in enumerate(self.calendar)
                     for day in dates(date.fromisoformat(w['start']), date.fromisoformat(w['end']))}

    def summarize(self, shifts):
        draws = [[values if not (shift := shifts.get((w, t['id']))) else [v + shift for v in values]
                  for t, values in zip(self.teams, week)] for w, week in enumerate(self.draws)]
        result = season_v2.summarize(self.teams, draws, self.pairs, self.rules, self.current, self.fixed,
                                     trials=self.trials, margin_scale=self.scale)
        return {t['id']: t for t in result['teams']}

    def compare(self, scenarios, changes):
        baseline, candidate = Counter(), Counter()
        for tid, (after, occupied, _) in changes.items():
            before = scenarios.ids[tid]
            a = scenarios.stream(before, scenarios.occupants[tid])
            b = scenarios.stream(after, occupied)
            for day in scenarios.days:
                old = scenarios.line('private', day, before, None)[0]
                key = (self.days[day], tid)
                baseline[key] += scenarios.line('private', day, before, a)[0] - old
                candidate[key] += scenarios.line('private', day, after, b)[0] - old
        return self.summarize(baseline), self.summarize(candidate)


def legacy_control(board):
    for key in ('edge_trades', 'trades', 'flagged_trades'):
        for row in board.get(key, []):
            if row.get('shape') == '1-for-1':
                return row['partner_team_id'], [p['id'] for p in row['give']], [p['id'] for p in row['get']]
    return None


def search(scenarios, board):
    started = time.perf_counter()
    s = scenarios
    own = s.ids[s.ours]
    outgoing = sorted(pid for pid in own if s.selectable(pid))
    counts = {}
    ranked = []
    before = s.short_value('private', own, s.stream(own, s.occupants[s.ours]))
    for tid in s.partners:
        theirs = s.ids[tid]
        incoming = sorted(pid for pid in theirs if s.selectable(pid) and s.players[pid].get('injury') != 'OUT')
        # Keep the standard active search comparable. The exact lens prices an
        # explicitly selected OUT target in an occupied active spot.
        their_before = s.short_value('public', theirs, s.stream(theirs, s.occupants[tid]))
        possible = list(combinations(outgoing, 2))
        by_shape = counts[str(tid)] = {}
        long_shots = {pid for pid in incoming if any(not f['sell_reasons'] for f in s.market_flags(tid, [pid]))}
        # The 2-for-2 shortlist uses individual legal-lineup gains, with no raw package prices.
        marginal = {}
        for a in outgoing:
            for b in incoming:
                roster = (own - {a}) | {b}
                occupied = (s.occupants[s.ours] - {a}) | {b}
                marginal[a, b] = s.short_value('private', roster, s.stream(roster, occupied)) - before
        for size in (1, 2):
            rows = [(give, get) for get in combinations(incoming, size) for give in possible]
            audit = by_shape[f'2-for-{size}'] = dict.fromkeys(
                ('generated', 'shortlist', 'our_illegal', 'our_gain', 'partner_illegal', 'partner_espn', 'retained'), 0)
            audit['generated'] = len(rows)
            if size == 2:
                def priority(package):
                    (a, b), (c, d) = package
                    return (bool(long_shots.intersection((c, d))),
                            -max(marginal[a, c] + marginal[b, d], marginal[a, d] + marginal[b, c]), package)

                rows.sort(key=priority)
                regular = [p for p in rows if not long_shots.intersection(p[1])]
                shots = [p for p in rows if long_shots.intersection(p[1])]
                rows = regular[:PAIR_LIMIT] + shots[:PAIR_LIMIT // 10]
                audit['shortlist'] = audit['generated'] - len(rows)
            for give, get in rows:
                a, b = frozenset(give), frozenset(get)
                our_change = s.roster_change(s.ours, a, b)
                if our_change is None:
                    audit['our_illegal'] += 1
                    continue
                after, occupied, _ = our_change
                gain = s.short_value('private', after, s.stream(after, occupied)) - before
                if gain <= 1e-8:
                    audit['our_gain'] += 1
                    continue
                their_change = s.roster_change(tid, b, a)
                if their_change is None:
                    audit['partner_illegal'] += 1
                    continue
                after, occupied, _ = their_change
                if s.short_value('public', after, s.stream(after, occupied)) < their_before - 1e-8:
                    audit['partner_espn'] += 1
                    continue
                audit['retained'] += 1
                changes = {s.ours: our_change, tid: their_change}
                need = s.need_filled(tid, their_change)
                a_market, b_market = s.four_week(tid, their_change, 'perceived')
                ranked.append((bool(long_shots.intersection(get)), not need, b_market < a_market - 1e-8,
                               -gain, tid, give, get, changes))
    ranked.sort(key=lambda r: r[:-1])
    headline, shots, held, form = [], [], [], []
    seen, held_seen, form_seen = set(), set(), set()
    for long_shot, _, form_loss, _, tid, give, get, changes in ranked:
        lane, limit = (shots, LONG_SHOTS) if long_shot else (headline, HEADLINES)
        target = tid, get
        lanes = [(lane, seen)] if len(lane) < limit and target not in seen else []
        # Owner 2026-11-21: partners discount pickups they could have added themselves. This lane
        # requires one drafted or traded-for piece in what we send; the headline lane is unchanged.
        if (not long_shot and len(held) < HEADLINES and target not in held_seen
                and any(s.held(pid) for pid in give)):
            lanes.append((held, held_seen))
        # Owner 2026-11-21: managers rate on sell high / buy low. This lane keeps packages the partner
        # wins on recent form (market-heat-v3 perceived points), which is how a hot-hand manager reads them.
        if not long_shot and not form_loss and len(form) < HEADLINES and target not in form_seen:
            lanes.append((form, form_seen))
        if not lanes:
            continue
        package = s.package(tid, give, get, changes)
        # Four-week points can rise while our own playoff odds fall (e.g. Durant out); never headline that.
        ours = next(t for t in package['teams'] if t['id'] == s.ours).get('odds') or {}
        playoff = ours.get('playoff_pct') or {}
        if playoff and playoff['after'] < playoff['before']:
            counts['our_odds_lower'] = counts.get('our_odds_lower', 0) + 1
            continue
        for chosen, keys in lanes:
            keys.add(target)
            chosen.append(package)
    control = legacy_control(board)
    return {'version': VERSION, 'start': s.days[0], 'end': s.days[-1], 'four_week_end': s.short[-1],
            'odds_capture': s.replay and s.replay['captured_at'],
            'rows': headline, 'long_shots': shots, 'held_rows': held, 'form_rows': form, 'filtered': counts,
            'display_removed': len(ranked) - len(headline) - len(shots),
            'control': s.package(*control) if control else None,
            'runtime_seconds': round(time.perf_counter() - started, 3)}


def load(store, account, saved, board, *, schedule=None):
    from .analytics_context import cached_schedule

    replay, roles = evidence(store.db, saved, account)
    if schedule is None:
        schedule = (replay or {}).get('season_v2_inputs', {}).get('schedule') or cached_schedule(store, account['season'])
    return Scenarios(saved, board, schedule.get('days', {}), replay, roles)


def exact(store, account, saved, board, partner, give, get):
    if ((len(give), len(get)) not in ((1, 1), (2, 1), (2, 2))
            or len(set(give)) != len(give) or len(set(get)) != len(get)):
        return None
    if board.get('generated_at') != saved['captured_at']:
        return {'version': VERSION, 'error': 'Trade board and workbench capture differ.'}
    lens = board.get('consolidation') or {}
    for row in [*lens.get('rows', []), *lens.get('long_shots', []), *lens.get('held_rows', []), *lens.get('form_rows', []),
                lens.get('control') or {}]:
        if (row.get('partner_team_id') == partner and {p['id'] for p in row['give']} == set(give)
                and {p['id'] for p in row['get']} == set(get)):
            return row
    try:
        return load(store, account, saved, board).package(partner, give, get)
    except ValueError as error:
        return {'version': VERSION, 'error': str(error)}


def freeze(db, account, scenarios, report):
    """Retain the first capture each week in the existing trade collection run."""
    ours = report['rows'][0] if report['rows'] else None
    control = report['control']
    day = scenarios.start - timedelta(days=1)
    if account['season'] != 2027 or day > date(2027, 2, 19):
        return
    db.execute('CREATE TABLE IF NOT EXISTS consolidation_freezes ('
               'account_id INTEGER, season INTEGER, week TEXT, captured_at TEXT, payload TEXT, '
               'PRIMARY KEY (account_id, season, week))')
    year, week, _ = day.isocalendar()
    db.execute('INSERT OR IGNORE INTO consolidation_freezes VALUES (?, ?, ?, ?, ?)',
               (account['id'], account['season'], f'{year}-W{week:02d}', scenarios.saved['captured_at'],
                json.dumps({'consolidation': ours, 'control': control, 'start': report['start'],
                            'four_week_end': report['four_week_end'], 'stream_end': scenarios.stream_end,
                            'odds_capture': report['odds_capture'],
                            'replacement': scenarios.replacement, 'rosters': scenarios.saved['teams'],
                            'players': {pid: {k: p.get(k) for k in ('id', 'proTeamId', 'eligibleSlots')}
                                        for pid, p in scenarios.raw.items()},
                            'settings': scenarios.saved['_settings'], 'days': {
                                day: scenarios.schedule[day] for day in scenarios.short}})))


def capital(acquired):
    """How a manager reads a piece: draft round and pick, a pickup or a trade."""
    acquired = acquired or {}
    if acquired.get('round'):
        return f"R{acquired['round']} #{acquired['pick']}"
    return {'add': 'pickup', 'draft': 'drafted', 'trade': 'traded for'}.get(acquired.get('how'), 'unknown')


def lines(row):
    if not row:
        return []
    if row.get('error'):
        return [f"{VERSION} · {row['error']}"]
    result = [f'{VERSION} · unproven · matched stream budget']
    for team in row['teams']:
        values = team['four_week']
        result.append(f"  {team['name']} · 4-week FPTS {values['private']['gain']:+.1f} Courtside, "
                      f"{values['public']['gain']:+.1f} ESPN, {values['perceived']['gain']:+.1f} perceived"
                      f" · {team['through_march_gain']:+.1f} through March")
        if team['odds']:
            result.append('    ' + ' · '.join(
                f"{label} {v['before']:.2f}% → {v['after']:.2f}%" for label, v in
                (('Playoff', team['odds']['playoff_pct']), ('Title', team['odds']['title_pct']))))
        else:
            result.append('    No matching season replay for playoff and title odds')
        result.append(f"    cuts {', '.join(team['cuts']) or 'none'} · stream "
                      f"{team['stream_before'] or 'none'} ({team['stream_fpts_before']:.1f}) → "
                      f"{team['stream_after'] or 'none'} ({team['stream_fpts_after']:.1f}) FPTS")
    result.append('  Partner need filled ' + (', '.join(f'{slot} +{n} starts' for slot, n in row['need_filled'].items()) or 'none'))
    for flag in row['brand']:
        result.append(f"  Brand star {flag['name']} · {', '.join(flag['sell_reasons']) or 'long shot'}")
    if row.get('give') and row.get('get'):
        result.append(f"  Draft capital · send {' + '.join(capital(p.get('acquired')) for p in row['give'])}"
                      f" · get {' + '.join(capital(p.get('acquired')) for p in row['get'])}")
    if row.get('give') and row.get('get'):
        partner = row['teams'][-1]['four_week']['perceived']['gain']
        result.append(f"  Market read · partner {partner:+.1f} on recent form")
    for piece in row.get('sends', []):
        when = (piece['acquired'] or {}).get('date')
        head = f"  We send {piece['name']} · {capital(piece['acquired'])}{f' {when}' if when else ''}"
        ppg, free = piece.get('ppg'), piece.get('free_agent_ppg')
        # Rows saved before 20de1651 compared with ESPN's season projection only (Wiggins at 32 while he came
        # off the bench); show no wire check from them rather than a stale or zeroed one.
        if 'basis' not in piece or not isinstance(ppg, (int, float)) or not isinstance(free, (int, float)):
            result.append(f"{head} · wire check needs a fresh board capture")
            continue
        basis = 'market' if piece['basis'] == 'market' else 'ESPN'
        result.append(f"{head} · {basis} {ppg:.1f}/g vs best free agent {piece['free_agent'] or 'none'}"
                      f" {free:.1f}/g{' · wire-level' if piece['wire_level'] else ''}")
    return result
