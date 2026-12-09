"""Radar's cadence drops to five minutes while the app is open (owner 2026-11-27: escalate on presence)."""
from datetime import datetime, timedelta, timezone

from courtside import jobs, radar, roster_watch

NOW = datetime(2026, 11, 27, 18, tzinfo=timezone.utc)


def run_wait(monkeypatch, viewed_after):
    clock = [0.0]
    monkeypatch.setattr(jobs, 'next_run', lambda name, delay: None)
    monkeypatch.setattr(roster_watch, '_viewed_at', None)

    def sleep(seconds):
        clock[0] += seconds
        if viewed_after is not None and clock[0] >= viewed_after:
            roster_watch.viewed(NOW + timedelta(seconds=clock[0]))
    radar.wait(0.0, 900, clock=lambda: clock[0], sleep=sleep, now=lambda: NOW + timedelta(seconds=clock[0]))
    return clock[0]


def test_radar_waits_its_cadence_when_nobody_is_looking(monkeypatch):
    assert run_wait(monkeypatch, None) == 900


def test_radar_runs_five_minutes_after_the_last_capture_once_the_app_opens(monkeypatch):
    assert run_wait(monkeypatch, 60) == radar.RADAR_VIEWING_SECONDS
    assert run_wait(monkeypatch, 600) == 600        # Opened later: runs at once.


def test_a_slow_capture_still_sleeps_its_remaining_cadence(monkeypatch):
    # The worker passes the delay left after the run; a slow run must never turn it into no sleep at all.
    clock = [690.0]
    monkeypatch.setattr(jobs, 'next_run', lambda name, delay: None)
    monkeypatch.setattr(roster_watch, '_viewed_at', None)
    radar.wait(0.0, 390, clock=lambda: clock[0], sleep=lambda s: clock.__setitem__(0, clock[0] + s),
               now=lambda: NOW)
    assert clock[0] == 690 + 390
