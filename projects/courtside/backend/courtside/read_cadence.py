"""Collector cadence from the shared scoreboard, without another network read."""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from espn.reads import cached_scoreboard


def refresh_seconds(*, now=None, payload=None):
    now = now or datetime.now(timezone.utc)
    if payload is None:
        today = now.astimezone(ZoneInfo('America/New_York')).date()
        previous = cached_scoreboard(today-timedelta(days=1))
        payload = cached_scoreboard(today)
        if previous is None and now.astimezone(ZoneInfo('America/New_York')).hour < 6:
            return 300
        # Late West Coast games belong to the previous ET slate after midnight.
        if isinstance(previous, dict) and any(
                (e.get('status') or {}).get('type', {}).get('state') != 'post'
                for e in previous.get('events', [])):
            return 300
    # Missing/stale coverage stays on the conservative fast cadence.
    if not isinstance(payload, dict):
        return 300
    events = payload.get('events')
    if not isinstance(events, list):
        return 300
    if not events:
        return 3600
    delays = []
    for event in events:
        state = (event.get('status') or {}).get('type') or {}
        if state.get('state') == 'in':
            return 300
        if state.get('completed') is True and state.get('state') == 'post':
            continue
        try:
            start = datetime.fromisoformat(event['date'].replace('Z', '+00:00'))
            remaining = (start-now).total_seconds()
        except (KeyError, ValueError, TypeError):
            return 300
        if remaining <= 3600:
            return 300
        delays.append(remaining-3600)
    return max(300, min([3600, *delays]))
