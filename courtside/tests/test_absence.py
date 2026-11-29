"""absence-v1: reason parsing, the shrunk prior, the official PDF reader and live records. No network."""
import json
import zlib
from datetime import datetime, timedelta, timezone

import pytest

from courtside import absence, news_watch
from courtside.storage import SQLiteStore
from nbastats import official_injury

NOW = datetime(2026, 11, 13, 20, tzinfo=timezone.utc)
MURRAY, MOBLEY, GREEN = 1, 2, 3


def tip(day, played=True):
    return (datetime.fromisoformat(f'{day}T00:30+00:00') + timedelta(days=1), 30 if played else 0, not played)


def listing(day, status, reason, team='New Orleans Pelicans'):
    return {'game_date': day, 'report_at': f'{day} 17:30:00', 'status': status, 'reason': reason, 'team': team,
            'source': 'dataverse'}


def subject(pid=MURRAY, name='Dejounte Murray', status=None, kind=None, fantasy='ACTIVE'):
    feed = {'status': status, 'type': kind, 'return_date': '2026-11-20', 'date': '2026-11-12'} if status else None
    return {'id': pid, 'name': name, 'role': 'ours', 'espn': {'fantasy_status': fantasy, 'feed': feed}}


# -- diagnosis and prior ---------------------------------------------------------------------------

@pytest.mark.parametrize('reason, expected', [
    ('Injury/Illness - Left Ankle; Sprain', ('injury', 'injury/ankle', 'injury/ankle/sprain')),
    ('Injury/Illness - Right Ankle Sprain', ('injury', 'injury/ankle', 'injury/ankle/sprain')),  # 2026-27 format
    ('Injury/Illness - Right ACL Repair / Surgery', ('injury', 'injury/knee', 'injury/knee/surgery')),
    ('Injury/Illness - Low Back; Spasms', ('injury', 'injury/back', 'injury/back/soreness')),
    ('Injury/Illness - N/A; Illness', ('illness',)),
    ('Personal Reasons', ('nonmedical', 'nonmedical/personal')),
    ('Not With Team', ('nonmedical', 'nonmedical/not_with_team')),
    ('League Suspension', ('nonmedical', 'nonmedical/suspension')),
    ('Rest - Left Knee Injury Management', ('nonmedical', 'nonmedical/rest')),
    ('G League - Two-Way', None), ('NOT YET SUBMITTED', None), ('-', None)])
def test_diagnosis_parses_both_report_formats_and_non_injury_reasons(reason, expected):
    assert absence.diagnosis(reason) == expected


def test_category_joins_a_separate_category_column():
    assert absence.diagnosis('-', 'Not With Team') == ('nonmedical', 'nonmedical/not_with_team')
    assert absence.diagnosis('Right Ankle Sprain', 'Injury/Illness') == ('injury', 'injury/ankle', 'injury/ankle/sprain')


def spell(path, gc, d):
    return {'path': path, 'gc': gc, 'back7': int(d <= 7), 'back14': int(d <= 14)}


def test_a_small_group_is_pulled_toward_its_parent():
    sprain, tear = ('injury', 'injury/ankle', 'injury/ankle/sprain'), ('injury', 'injury/ankle', 'injury/ankle/tear')
    spells = [spell(sprain, 1, 3)] * 40 + [spell(tear, 25, 60)]
    model = absence.fit(spells)
    alone = absence.predict(model, sprain)
    assert alone['median'] == 1 and alone['p14'] > .97
    one_tear = absence.predict(model, tear)
    assert one_tear['n'] == 1 and one_tear['median'] == 1  # one spell cannot outvote ten pseudo-spells
    assert 0 < one_tear['p14'] < 1 and one_tear['q75'] >= one_tear['median']
    assert absence.predict(model, ('illness',))['group'] == ''  # unseen group: the pooled root


# -- the official PDF ------------------------------------------------------------------------------

def pdf(blocks):
    text = 'q\n' + ''.join(f'BT\n0 g {x} {y} Td ' + ' '.join(f'({w}) Tj' for w in words.split()) + '\nET\n'
                           for x, y, words in blocks)
    body = zlib.compress(text.encode('latin-1'))
    return b'%%PDF-1.4\n1 0 obj<</Length %d>>stream\n' % len(body) + body + b'\nendstream\nendobj\n'


def test_official_pdf_rows_carry_date_and_team_down():
    raw = pdf([(288, 62, 'Injury Report: 11/14/26 05:30 PM'), (23, 115, 'Game Date'), (425, 115, 'Player Name'),
               (24, 136, '11/14/2026'), (200, 136, 'DEN@NOP'), (265, 136, 'Denver Nuggets'),
               (426, 136, 'Strawther, Julian'), (586, 136, 'Out'), (667, 136, 'Injury/Illness - Left Knee Sprain'),
               (265, 160, 'New Orleans Pelicans'), (426, 160, 'Murray, Dejounte'), (586, 160, 'Out'),
               (667, 160, 'Not With Team'), (426, 182, 'Missi, Yves'), (586, 182, 'Questionable'),
               (667, 182, 'G League - Two- Way')])
    report = official_injury.parse(raw)
    assert report['report_at'] == '2026-11-14T17:30'
    assert report['rows'][1] == {'game_date': '2026-11-14', 'team': 'New Orleans Pelicans',
                                 'player': 'Murray, Dejounte', 'status': 'Out', 'reason': 'Not With Team'}
    assert report['rows'][2]['reason'] == 'G League - Two-Way'  # a line-wrapped hyphen rejoined


def test_latest_url_orders_by_report_time_not_text():
    base = 'https://ak-static.cms.nba.com/referee/injury/Injury-Report_2026-11-14_'
    html = ' '.join(f'"{base}{s}.pdf"' for s in ('12_45AM', '02_00AM', '11_30AM', '01_15PM', '10_00AM'))
    assert official_injury.latest_url(html) == base + '01_15PM.pdf'


# -- live records --------------------------------------------------------------------------------------

def test_off_the_report_while_not_playing_keeps_the_last_official_reason():
    listings = [listing('2026-10-31', 'Out', 'Personal Reasons'), listing('2026-11-02', 'Out', 'Personal Reasons')]
    submitted = {'New Orleans Pelicans': '2026-11-11'}
    rec = absence.record(subject(status='Out', kind='Ankle', fantasy='OUT'), listings, submitted,
                         [tip('2026-10-28')], NOW)
    assert rec['official']['stale'] and set(rec['flags']) == {'non_injury', 'unlisted'}
    assert rec['non_injury'] == {'category': 'personal', 'source': 'official'} and rec['onset'] == '2026-10-31'
    assert absence.message(rec) == ('Courtside: absence', 'Dejounte Murray: personal reasons')


def test_same_body_part_within_30_days_after_he_played_in_between():
    listings = [listing('2026-10-25', 'Out', 'Injury/Illness - Left Hamstring Strain'),
                listing('2026-11-10', 'Out', 'Injury/Illness - Right Hamstring Tightness')]
    rec = absence.record(subject(name='Jalen Green', pid=GREEN), listings, {}, [tip('2026-10-30')], NOW)
    assert rec['diagnosis']['label'] == 'hamstring soreness' and rec['onset'] == '2026-11-10'
    assert set(rec['flags']) == {'second_absence_30d', 'repeat_body_30d'} and rec['non_injury'] is None


def test_no_record_when_nothing_says_he_is_out():
    played_since = [listing('2026-11-02', 'Out', 'Personal Reasons')]
    assert absence.record(subject(), played_since, {}, [tip('2026-11-05')], NOW) is None


def test_lottery_team_context_from_march_tiers():
    tiers = {3: {'top': .05, 'mid': .1, 'bubble': .2, 'lottery': .65}}
    rec = absence.record(subject(status='Out', kind='Toe', fantasy='OUT'), [], {}, [], NOW, tiers=tiers, team=3)
    assert rec['team_context'] == {'tier': 'lottery', 'p': .65} and rec['flags'] == ['lottery_team']


class Response:
    status = 200
    def __enter__(self): return self
    def __exit__(self, *a): return False


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    (tmp_path / 'ntfy.json').write_text(json.dumps({'server': 'https://ntfy.invalid', 'topic': 't'}))
    s = SQLiteStore()
    s.db.execute("INSERT INTO accounts VALUES('acct','ESPN',1,2027,x'00')")
    s.db.commit()
    s.set_preference('radar:acct:2027', {'roster_review': [
        {'id': MURRAY, 'name': 'Dejounte Murray', 'injury': 'OUT', 'team': 3},
        {'id': GREEN, 'name': 'Jalen Green', 'injury': 'ACTIVE', 'team': 21}]})
    s.set_preference('trade_watches', {'next_id': 2, 'watches': [
        {'id': 1, 'get': {'id': MOBLEY, 'name': 'Evan Mobley'}, 'give': {'id': 9, 'name': 'Someone'}}]})
    monkeypatch.setattr(news_watch, 'latest_feed', lambda db: ('t', {}))
    monkeypatch.setattr(absence, '_tiers', lambda store, now: {})
    yield s
    s.close()


def go(store, now, sent, *, report=None, rows=(), fail=False):
    def opener(request, timeout):
        if fail:
            raise OSError('down')
        sent.append(request.data.decode())
        return Response()

    def fetch():
        if report is None:
            raise OSError('unreachable')
        return 'https://example.invalid/r.pdf', report
    return absence.run(store, now, fetch=fetch, opener=opener, dataverse=lambda now: list(rows))


def test_run_pushes_a_non_injury_absence_once_and_targets_news_watch(store):
    report = {'report_at': '2026-11-13T17:30', 'rows': [
        {'game_date': '2026-11-13', 'team': 'New Orleans Pelicans', 'player': 'Murray, Dejounte', 'status': 'Out',
         'reason': 'Not With Team'}]}
    sent = []
    first = go(store, NOW, sent, report=report)
    assert first['absences'] == 1 and first['targeted'] == [MURRAY] and first['frozen'] == 1
    assert sent == ['Dejounte Murray: not with team']
    again = go(store, NOW + timedelta(minutes=30), sent, report=report)
    assert again['pushes'] == [] and len(sent) == 1 and again['frozen'] == 0  # once per absence, once per day
    shown = absence.display(store.db, NOW + timedelta(hours=1))[MURRAY]
    assert shown['flags'] == ['non_injury'] and shown['severity'] is None  # the prior failed its bar
    with pytest.raises(Exception):
        store.db.execute('DELETE FROM absence_runs')


def test_failed_push_retries_and_a_failed_feed_falls_back_to_saved_rows(store):
    rows = [{**listing('2026-11-12', 'Out', 'League Suspension'), 'player': 'Murray, Dejounte'}]
    sent = []
    first = go(store, NOW, sent, rows=rows, fail=True)
    assert first['feed']['error'] == 'OSError' and first['pushes'][0]['push'] == 'failed' and first['targeted'] == []
    second = go(store, NOW + timedelta(minutes=30), sent, rows=rows)
    assert sent == ['Dejounte Murray: suspension'] and second['targeted'] == [MURRAY]


def test_news_only_away_is_left_to_news_watch_push(store, monkeypatch):
    monkeypatch.setattr(news_watch, 'has_tables', lambda db: True)
    monkeypatch.setattr(news_watch, 'latest', lambda db, since=None: {MURRAY: {'status_class': 'away_from_team'}})
    sent = []
    result = go(store, NOW, sent)
    assert result['absences'] == 1 and result['pushes'] == [] and sent == []


def test_grade_after_14_days_scores_play_and_the_hidden_prior():
    rec = {'prior': {'p7': .6, 'p14': .8}, 'espn': {'return_date': '2026-11-20'}, 'non_injury': None}
    frozen = NOW.isoformat()
    assert absence.grade(frozen, rec, [tip('2026-11-19')], NOW + timedelta(days=13)) is None
    result = absence.grade(frozen, rec, [tip('2026-11-19')], NOW + timedelta(days=14))
    assert result['days'] == 6 and result['played_7'] == 1 and result['espn_return_hit'] == 1
    assert result['brier14'] == pytest.approx(.04) and result['brier7'] == pytest.approx(.16)
