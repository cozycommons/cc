"""Review saved suggestions for display. Nothing here authorizes or changes a move."""

from datetime import date, datetime, timedelta, timezone
from math import isfinite

# Stamped on every reviewed /api/radar and /api/plan response; the app renders no move from a response without it
# (a snapshot served from before the review existed, final hill-climb review 2026-11-22).
VERSION = 'swap-display-v1'


def swap_id(step, side):
    player = step.get(side)
    return step.get(f'{side}_id') or (player.get('id') if isinstance(player, dict) else None)


def _number(value):
    return type(value) in (int, float) and isfinite(value)


class Review:
    def __init__(self, saved, drops=None, *, hold_bar=None):
        basis = (saved.get('add_plan') or {}).get('basis') or {}
        self.holds = {str(pid) for pid in basis.get('holds') or ()}
        self.hold_bar = basis.get('hold_bar') if hold_bar is None else hold_bar
        self.readd_names = set(basis.get('readd_skipped') or ())
        self.drops = {str(pid): days for pid, days in (drops or {}).items()}
        self.date = saved.get('date')
        self.cutoff = (date.fromisoformat(self.date) - timedelta(days=14)).isoformat() if self.date else None
        values = saved.get('basis_values') or {}
        self.values = (values.get('values') or {}) if values.get('source') == 'autopilot' else {}

    def held(self, step):
        drop = step.get('drop')
        return str(swap_id(step, 'drop')) in self.holds or (
            isinstance(drop, dict) and (drop.get('hold_list') or {}).get('hold'))

    def reason(self, step, *, pickup=False, ir=False):
        add = step.get('add')
        starts = step.get('credited_games')
        count = len(starts) if isinstance(starts, list) else None
        if ir:
            next_week = step.get('next_week') or {}
            gain = next_week.get('delta')
            if self.held(step) and _number(gain) and gain < 0:
                return 'Hold-list drop loses points next week'
            if _number(gain) and gain < 0:
                return 'Loses points next week'
        elif self.held(step) and count is not None and count < 2:
            return f"Hold-list drop for {count} credited start{'s' if count != 1 else ''}"

        sanity = step.get('sanity') or {}
        checks = [(sanity.get(side) or {}).get('checks') or [] for side in ('add', 'drop')]
        blocked = next((c['text'] for side in checks for c in side if c.get('level') == 'blocked'), None)
        if blocked:
            return blocked
        by_check = {c['check']: c for c in checks[0]}
        add_id = swap_id(step, 'add') or (step.get('id') if pickup else None)
        name = add.get('name') if isinstance(add, dict) else add or step.get('name')
        add_key = str(add_id)
        value = self.values.get(add_key)
        recent = (by_check.get('readd', {}).get('level') == 'caution' or name in self.readd_names
                  or (self.cutoff and any(self.cutoff <= d <= self.date
                                          for d in [*self.drops.get(add_key, ()), *(step.get('dropped') or ())])))
        if recent:
            if not _number(value):
                return 'Recent drop with no Autopilot value'
            if not _number(self.hold_bar):
                return 'Recent drop with no hold bar'
            if value < self.hold_bar:
                return 'Recent drop below the hold bar'
        price = by_check.get('price')
        if not ir and ((not price and not _number(value)) or (
                price and price.get('level') == 'caution'
                and not price.get('text', '').startswith('unproven fallback price'))):
            return 'Autopilot value missing'
        if not pickup and not ir:
            if count is None:
                return 'Credited starts unavailable'
            if count < 2:
                return f"Only {count} credited start{'s' if count != 1 else ''}"
        return None

    def row(self, step, **options):
        reason = self.reason(step, **options)
        return {**step, 'skip': {'reason': reason} if reason else None}

    def path(self, steps):
        # Each subsequent move was priced on the roster left by earlier moves.
        reviewed = []
        prior_skipped = False
        for step in steps or ():
            row = self.row(step)
            if not row['skip'] and prior_skipped:
                row['skip'] = {'reason': 'Depends on an earlier skipped move'}
            prior_skipped = prior_skipped or bool(row['skip'])
            reviewed.append(row)
        return reviewed

    def candidates(self, rows):
        return [{**r, 'path': {**(r.get('path') or {}), 'steps': self.path((r.get('path') or {}).get('steps'))}}
                for r in rows or ()]

    def backups(self, backups):
        if not backups:
            return backups
        return {**backups, 'rows': [{**row, 'steps': self.path(row['steps'])}
                                    for row in backups.get('rows') or ()]}


def for_capture(store, saved, *, hold_bar=None):
    from . import sanity

    return Review(saved, sanity.our_drops(store, saved, datetime.now(timezone.utc)), hold_bar=hold_bar)


def radar_payload(saved, review):
    """Keep saved planner inputs intact and decorate only the outgoing response."""
    result = dict(saved)
    plan = saved.get('add_plan')
    if plan and plan.get('plan'):
        result['add_plan'] = {**plan, 'plan': {**plan['plan'], 'steps': review.path(plan['plan'].get('steps'))}}
    picks = saved.get('pickup_assessment')
    if picks:
        result['pickup_assessment'] = {**picks, 'candidates': review.candidates(picks.get('candidates'))}
    result['available'] = [review.row(p, pickup=True) for p in saved.get('available') or ()]
    result['move_review'] = VERSION
    return result
