"""limbo-events-v1: each push fires exactly once, through a fake sender. No network."""
import json
from datetime import datetime, timedelta, timezone

import pytest

from courtside import limbo_events, news_watch, out_starter
from courtside.roster_policy import set_no_timeline
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 14, 20, tzinfo=timezone.utc)  # 12:00 PT, 15:00 ET
MURRAY, NOP, PHX, IR, BE = 3907497, 3, 21, 13, 12


class Sender:
    """A fake ntfy opener: records (title, body) and answers 200, or fails when told to."""
    def __init__(self):
        self.sent, self.fail = [], False

    def __call__(self, request, timeout):
        if self.fail:
            raise OSError('down')
        self.sent.append((request.headers['Title'], request.data.decode()))
        return self

    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    out_starter.setup()
    monkeypatch.setattr(out_starter, 'teams_today', lambda _store, day: set())
    return SQLiteStore(tmp_path / 'db.sqlite3')


def card(team=NOP, slot=IR, injury='OUT'):
    return {'id': MURRAY, 'name': 'Dejounte Murray', 'team': team, 'slot': slot, 'injury': injury,
            'eligible': [0, 1, 5, BE, IR]}


def radar(murray, now=NOW):
    return {'date': '2026-11-14', 'as_of': (now - timedelta(minutes=2)).isoformat(),
            'roster_deadline': {'state': 'locked', 'deadline': (now - timedelta(hours=1)).isoformat()},
            'roster_review': [murray]}


def classify(store, status_class, summary='Away from the team after a trade request.', at=NOW):
    news_watch.init(store.db)
    payload = {'name': 'Dejounte Murray', 'role': 'ours', 'status_class': status_class, 'summary': summary,
               'expected_return': None, 'conflicts_espn': True, 'sources': [], 'confidence': 0.8,
               'espn': {'fantasy_status': 'OUT', 'feed': None}}
    with store.db:
        store.db.execute('INSERT INTO news_classifications(call_key,player_id,classified_at,payload) VALUES(?,?,?,?)',
                         ('k', MURRAY, at.isoformat(), json.dumps(payload)))


def test_a_team_change_pushes_once_with_the_clear_suggestion_and_targets_news(store, monkeypatch):
    snapshot = {'roster_review': [card()]}
    monkeypatch.setattr(out_starter, 'load', lambda _store: snapshot)
    set_no_timeline(store, MURRAY, 'Dejounte Murray', '2026-11-27')
    sender = Sender()
    assert limbo_events.run(store, NOW, opener=sender)['targeted'] == []  # First sighting is the baseline.
    snapshot['roster_review'] = [card(team=PHX)]
    first = limbo_events.run(store, NOW + timedelta(minutes=30), opener=sender)
    again = limbo_events.run(store, NOW + timedelta(minutes=60), opener=sender)
    assert first['targeted'] == [MURRAY] and again['targeted'] == [] and again['pushes'] == []
    assert sender.sent == [('Courtside: team change', 'Dejounte Murray traded to PHX (was NOP). No-timeline override '
                            'set until 2026-11-27; consider: courtside policy --clear-no-timeline "Dejounte Murray"')]
    # Suggest only: the override stays set.
    assert store.get_preference('policy', {})['no_timeline'][0]['until'] == '2026-11-27'
    shown = limbo_events.display(store.db, NOW + timedelta(hours=1))[MURRAY]
    assert shown[0]['kind'] == 'team_change' and shown[0]['to_abbrev'] == 'PHX'
    [reminder] = limbo_events.reminders(store, NOW + timedelta(hours=1))
    assert reminder['command'] == 'courtside policy --clear-no-timeline "Dejounte Murray"'


def test_a_second_source_reporting_the_same_move_does_not_push_again(store, monkeypatch):
    sender = Sender()
    limbo_events.init(store.db)
    names = {MURRAY: 'Dejounte Murray'}
    limbo_events.team_changes(store.db, {(MURRAY, 'espn_roster'): NOP, (MURRAY, 'official'): NOP}, names, NOW)
    limbo_events.team_changes(store.db, {(MURRAY, 'espn_roster'): PHX, (MURRAY, 'official'): NOP}, names, NOW)
    later = limbo_events.team_changes(store.db, {(MURRAY, 'espn_roster'): PHX, (MURRAY, 'official'): PHX}, names, NOW)
    assert later == []  # Same NOP -> PHX key.
    monkeypatch.setattr(out_starter, 'load', lambda _store: {'roster_review': [card(team=PHX)]})
    limbo_events.run(store, NOW, opener=sender)
    limbo_events.run(store, NOW, opener=sender)
    assert len(sender.sent) == 1


def test_a_failed_team_push_retries_and_then_sends_once(store, monkeypatch):
    snapshot = {'roster_review': [card()]}
    monkeypatch.setattr(out_starter, 'load', lambda _store: snapshot)
    sender = Sender()
    limbo_events.run(store, NOW, opener=sender)
    snapshot['roster_review'] = [card(team=PHX)]
    sender.fail = True
    assert limbo_events.run(store, NOW, opener=sender)['pushes'][0]['push'] == 'failed'
    sender.fail = False
    for minutes in (30, 60):
        limbo_events.run(store, NOW + timedelta(minutes=minutes), opener=sender)
    assert [title for title, _ in sender.sent] == ['Courtside: team change']


def test_official_report_names_map_to_espn_team_ids():
    assert limbo_events.official_team('New Orleans Pelicans') == NOP
    assert limbo_events.official_team('Phoenix Suns') == PHX
    assert limbo_events.official_team('LA Clippers') == limbo_events.official_team('Los Angeles Clippers') == 12
    assert limbo_events.official_team('Portland Trail Blazers') == 22 and limbo_events.official_team('') is None


@pytest.mark.parametrize('summary, hint', [
    ('Murray has been traded to the Suns for two firsts.', True),
    ('The Pelicans dealt Murray; he was acquired by Phoenix.', True),
    ('Murray wants to be traded to a contender and is away from the team.', False),
    ('Murray requested a trade and remains away from the team.', False),
    ('He will not play for New Orleans until he is traded to a contender.', False)])
def test_a_news_trade_report_is_a_shown_hint_never_a_push(store, monkeypatch, summary, hint):
    monkeypatch.setattr(out_starter, 'load', lambda _store: {'roster_review': [card()]})
    classify(store, 'away_from_team', summary)
    sender = Sender()
    result = limbo_events.run(store, NOW, opener=sender)
    assert bool(result['trade_hints']) is hint and sender.sent == []


def test_override_expiry_pushes_once_the_day_before_while_still_away(store, monkeypatch):
    monkeypatch.setattr(out_starter, 'load', lambda _store: {'roster_review': [card()]})
    set_no_timeline(store, MURRAY, 'Dejounte Murray', '2026-11-15')
    classify(store, 'away_from_team')
    sender = Sender()
    for minutes in (0, 30, 60):
        limbo_events.run(store, NOW + timedelta(minutes=minutes), opener=sender)
    assert sender.sent == [('Courtside: override ends', 'Dejounte Murray override ends tomorrow, still away.')]
    assert limbo_events.reminders(store, NOW)[0]['kind'] == 'override_expiry'
    limbo_events.run(store, NOW + timedelta(days=1), opener=sender)  # `until` is today now: nothing new.
    assert len(sender.sent) == 1


def test_no_override_reminder_when_news_says_he_is_back(store, monkeypatch):
    monkeypatch.setattr(out_starter, 'load', lambda _store: {'roster_review': [card()]})
    set_no_timeline(store, MURRAY, 'Dejounte Murray', '2026-11-15')
    classify(store, 'out_short')
    sender = Sender()
    limbo_events.run(store, NOW, opener=sender)
    assert sender.sent == [] and limbo_events.reminders(store, NOW) == []


def test_an_ir_player_espn_stops_listing_out_pushes_once_after_the_lock(store, monkeypatch):
    snapshot = {}
    monkeypatch.setattr(out_starter, 'load', lambda _store: snapshot)
    sender = Sender()
    snapshot.update(radar(card()))
    assert out_starter.run(store, NOW, opener=sender)['ir_eligibility'] == []
    for minutes in (5, 10, 15):
        snapshot.update(radar(card(injury='ACTIVE'), NOW + timedelta(minutes=minutes)))
        out_starter.run(store, NOW + timedelta(minutes=minutes), opener=sender)
    assert sender.sent == [('Courtside: IR eligibility',
                            'Dejounte Murray no longer IR-eligible (ESPN active), needs a roster decision.')]
    assert limbo_events.display(store.db, NOW + timedelta(hours=1))[MURRAY][0]['kind'] == 'ir_ineligible'


def test_day_to_day_is_ir_ineligible_and_a_second_clearance_pushes_again(store, monkeypatch):
    snapshot = {}
    monkeypatch.setattr(out_starter, 'load', lambda _store: snapshot)
    sender = Sender()
    for minutes, injury in ((0, 'DAY_TO_DAY'), (5, 'DAY_TO_DAY'), (10, 'OUT'), (15, 'ACTIVE'), (20, 'ACTIVE')):
        snapshot.update(radar(card(injury=injury), NOW + timedelta(minutes=minutes)))
        out_starter.run(store, NOW + timedelta(minutes=minutes), opener=sender)
    assert [body.split(' (')[1] for _, body in sender.sent] == ['ESPN day-to-day), needs a roster decision.',
                                                                'ESPN active), needs a roster decision.']


def test_the_ir_return_push_carries_the_eligibility_event_instead_of_a_second_push(store, monkeypatch):
    snapshot = radar(card(injury='ACTIVE'))
    snapshot['roster_deadline'] = {'state': 'open', 'deadline': (NOW + timedelta(hours=3)).isoformat()}
    monkeypatch.setattr(out_starter, 'load', lambda _store: snapshot)
    sender = Sender()
    result = out_starter.run(store, NOW, opener=sender)
    out_starter.run(store, NOW + timedelta(minutes=1), opener=sender)
    assert result['ir'][0]['push'] == 'sent' and result['ir_eligibility'] == []
    assert len(sender.sent) == 1 and sender.sent[0][0] == 'Courtside: IR player returning'
    assert 'no longer IR-eligible (ESPN active), needs a roster decision' in sender.sent[0][1]


def test_quiet_hours_and_stale_captures_defer_the_eligibility_push(store, monkeypatch):
    night = datetime(2026, 11, 15, 8, tzinfo=timezone.utc)  # 03:00 ET
    snapshot = radar(card(injury='ACTIVE'), night)
    monkeypatch.setattr(out_starter, 'load', lambda _store: snapshot)
    sender = Sender()
    assert out_starter.run(store, night, opener=sender)['ir_eligibility'][0]['push'] == 'quiet_hours'
    assert out_starter.run(store, night + timedelta(hours=2), opener=sender)['ir_eligibility'] == []  # stale
    morning = night + timedelta(hours=6)
    snapshot.update(radar(card(injury='ACTIVE'), morning))
    out_starter.run(store, morning, opener=sender)
    assert [title for title, _ in sender.sent] == ['Courtside: IR eligibility']
