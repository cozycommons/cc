"""Shared Pacific-date second-night and unambiguous event-team definitions."""
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo


def pt_day(tipoff):
    return datetime.fromisoformat(tipoff.replace('Z', '+00:00')).astimezone(
        ZoneInfo('America/Los_Angeles')).date().isoformat()


def second_night(days, day, team):
    before = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    return day in days and before in days and team in days[day] and team in days[before]


def team_of(events, teams):
    seen = [set(teams[e]) for e in events if e in teams]
    if not seen:
        return None
    common = set.intersection(*seen)
    return next(iter(common)) if len(common) == 1 else None
