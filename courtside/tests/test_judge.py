"""judge-v1 with fixture summaries, a fixture injury feed and a fake claude. No network or model calls."""
import json
import subprocess
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from courtside import injury_feed, judge, pundit_watch
from courtside.storage import SQLiteStore
from nbastats.store import StatsStore

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2026, 11, 6, 18, tzinfo=timezone.utc)
GARBAGE_YES = {'answer': 'yes', 'confidence': .8, 'evidence': 'Most of the minutes came late in a 20-point game.'}
ABSENCE = {'answer': 'yes', 'confidence': .9, 'evidence': 'Team says he is away for the birth of his child.',
           'absence_kind': 'paternity', 'start_date': '2026-11-06', 'expected_games': 2, 'source': 'team, via ESPN'}


class Fake:
    def __init__(self, output, cost=0.03, mode='ok'):
        self.output, self.cost, self.mode, self.calls = output, cost, mode, []

    def __call__(self, cmd, **kwargs):
        self.calls.append((cmd, kwargs))
        if self.mode == 'timeout':
            raise subprocess.TimeoutExpired(cmd, 1)
        output = self.output(cmd, kwargs) if callable(self.output) else self.output
        result = {'type': 'result', 'subtype': 'success', 'is_error': False, 'total_cost_usd': self.cost,
                  'structured_output': output}
        return SimpleNamespace(returncode=0, stdout=json.dumps(result) + '\n', stderr='')


def by_kind(cmd, kwargs):
    return ABSENCE if 'Does this describe' in kwargs['input'] else GARBAGE_YES


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr(pundit_watch, 'CLAUDE', '/opt/homebrew/bin/claude')
    store = SQLiteStore()
    judge.init(store.db)
    yield store
    store.close()


def box(pid_minutes, team):
    athletes = [{'athlete': {'id': str(pid), 'displayName': f'P{pid}'}, 'starter': pid % 10 <= 5 and pid % 10 > 0,
                 'stats': [str(m), '0']} if m is not None else {'athlete': {'id': str(pid)}, 'didNotPlay': True, 'stats': []}
                for pid, m in pid_minutes.items()]
    return {'team': {'id': team}, 'statistics': [{'keys': ['minutes', 'points'], 'athletes': athletes}]}


def summary(home_minutes, away_minutes, plays):
    return {'header': {'competitions': [{'status': {'type': {'completed': True}},
                                         'competitors': [{'id': '1', 'homeAway': 'home'}, {'id': '2', 'homeAway': 'away'}]}]},
            'boxscore': {'players': [box(home_minutes, '1'), box(away_minutes, '2')]}, 'plays': plays}


def play(seq, period, clock, home, away, parts=(), sub=False):
    return {'sequenceNumber': str(seq), 'type': {'text': 'Substitution' if sub else 'Shot'}, 'period': {'number': period},
            'clock': {'displayValue': clock}, 'homeScore': home, 'awayScore': away,
            'participants': [{'athlete': {'id': p}} for p in parts]}


def blowout():
    """Bench 6 checks in for 5 at the start of the 4th, home up 10, then 22 from 6:00: 6 of 6's 16 box
    minutes are garbage (ambiguous); 6 of the starters' 48 are not."""
    plays = [play(1, 1, '6:00', 2, 0, ['1']), play(2, 4, '12:00', 80, 70, ['6', '5'], sub=True),
             play(3, 4, '6:00', 92, 70, ['1']), play(4, 4, '0.0', 100, 78)]
    return summary({1: 48, 2: 48, 3: 48, 4: 48, 5: 36, 6: 16}, {11: 48, 12: 48, 13: 48, 14: 48, 15: 48}, plays)


def plain(minutes6):
    plays = [play(1, 1, '6:00', 2, 0, ['1']), play(2, 4, '0.0', 100, 98)]
    return summary({1: 48, 2: 48, 3: 48, 4: 48, 5: 48, 6: minutes6}, {11: 48, 12: 48, 13: 48, 14: 48, 15: 48}, plays)


def stats_file(tmp_path, games):
    stats = StatsStore(tmp_path / 'stats.sqlite3')
    for event, start, body in games:
        stats.save('espn', event, 'summary', body, start, {'games': [
            {'event_id': event, 'slate_date': start[:10], 'start': start, 'season_type': 2, 'home_id': '1',
             'away_id': '2', 'home_abbr': 'H', 'away_abbr': 'A', 'home_score': 0, 'away_score': 0}]})
    stats.close()
    return tmp_path / 'stats.sqlite3'


def feed(store, comment, pid=77, kind='Personal'):
    raw = {'timestamp': NOW.isoformat(), 'injuries': [{'id': '1', 'injuries': [{
        'athlete': {'displayName': 'Ann Able', 'links': [{'href': f'https://www.espn.com/nba/player/_/id/{pid}/ann-able'}]},
        'date': '2026-11-06T15:00Z', 'status': 'Out', 'shortComment': comment, 'longComment': '',
        'details': {'type': kind, 'returnDate': '2026-11-08'}}]}]}
    injury_feed.init(store.db)
    store.db.execute(f'INSERT INTO {injury_feed.TABLE} VALUES(?,?,?,?,?,?)',
                     (NOW.isoformat(), None, 'h', 'r', json.dumps({'players': {}}),
                      zlib.compress(json.dumps(raw).encode())))
    store.db.commit()


def test_run_asks_each_kind_once_and_stores_strict_answers(store, tmp_path):
    file = stats_file(tmp_path, [('e1', '2026-11-06T00:00Z', blowout())])
    feed(store, 'Able will miss two games on paternity leave.')
    fake = Fake(by_kind)
    result = judge.run(store, NOW, run=fake, stats_file=file)
    assert result['new_questions'] == {'garbage_time': 1, 'temporary_absence': 1}
    assert sorted(r['status'] for r in result['asked']) == ['done', 'done']
    cmd = fake.calls[0][0]
    assert cmd[cmd.index('--tools') + 1] == '' and '--strict-mcp-config' in cmd and '--no-chrome' in cmd
    assert cmd[cmd.index('--model') + 1] == judge.SONNET and cmd[cmd.index('--max-budget-usd') + 1] == '0.10'
    garbage_input = next(k['input'] for _, k in fake.calls if 'garbage_time' in k['input'])
    assert 'quarter_minutes' in garbage_input and 'prior_minutes' in garbage_input
    again = judge.run(store, NOW + timedelta(hours=1), run=fake, stats_file=file)
    assert again['new_questions'] == {'garbage_time': 0, 'temporary_absence': 0} and again['asked'] == []
    absence, = judge.answers(store.db, 'temporary_absence')
    assert absence['absence_kind'] == 'paternity' and absence['model'] == judge.SONNET and absence['player_id'] == 77
    assert round(judge.spent(store.db, judge.pacific_day(NOW)), 2) == 0.06


@pytest.mark.parametrize('bad', [
    {**GARBAGE_YES, 'answer': 'maybe'},
    {**GARBAGE_YES, 'confidence': 1.2},
    {**GARBAGE_YES, 'confidence': True},
    {k: v for k, v in GARBAGE_YES.items() if k != 'evidence'},
    {**GARBAGE_YES, 'extra': 1},
    {**GARBAGE_YES, 'evidence': ' '.join(['word'] * 41)},
])
def test_malformed_answers_are_rejected_not_repaired(bad):
    with pytest.raises(ValueError):
        judge.validate('garbage_time', bad, model=judge.SONNET)


@pytest.mark.parametrize('bad', [
    {**ABSENCE, 'absence_kind': 'vacation'},
    {**ABSENCE, 'start_date': 'Friday'},
    {**ABSENCE, 'start_date': '2026-13-40'},
    {**ABSENCE, 'expected_games': -1},
    {**ABSENCE, 'answer': 'no'},  # A no answer carries no absence kind.
])
def test_malformed_absence_answers_are_rejected(bad):
    with pytest.raises(ValueError):
        judge.validate('temporary_absence', bad, model=judge.SONNET)


def test_invalid_output_is_terminal_and_copied_evidence_is_withheld(store, tmp_path):
    feed(store, 'Able will miss two games on paternity leave after the birth of his child this week.')
    result = judge.run(store, NOW, run=Fake({**ABSENCE, 'absence_kind': 'vacation'}), stats_file=tmp_path / 'none')
    assert result['asked'][0]['status'] == 'invalid_output' and judge.answers(store.db) == []
    assert judge.pending(store.db, NOW) == []  # Rejected once: never re-asked.
    copied = judge.validate('temporary_absence', {**ABSENCE, 'evidence': 'miss two games on paternity leave after the birth'},
                            model=judge.SONNET, source_text='Able will miss two games on paternity leave after the birth.')
    assert copied['evidence'].startswith('Paraphrase withheld')


def test_daily_cap_stops_calls_and_timeouts_keep_the_reservation(store, tmp_path):
    feed(store, 'Able is away for personal reasons.')
    result = judge.run(store, NOW, run=Fake(ABSENCE, mode='timeout'), stats_file=tmp_path / 'none')
    assert result['asked'][0]['status'] == 'model_error'
    assert judge.spent(store.db, judge.pacific_day(NOW)) == pytest.approx(0.10)  # Unknown cost: the cap stays charged.
    feed_later = NOW + timedelta(minutes=5)
    store.db.execute(f'INSERT INTO {injury_feed.TABLE} VALUES(?,?,?,?,?,?)', (feed_later.isoformat(), None, 'h2', 'r2', '{}',
                     zlib.compress(json.dumps({'injuries': [{'id': '1', 'injuries': [{
                         'athlete': {'links': [{'href': '/nba/player/_/id/78/bo'}]}, 'shortComment': 'Bo rests.'}]}]}).encode())))
    store.db.commit()
    fake = Fake(ABSENCE)
    capped = judge.run(store, feed_later, run=fake, stats_file=tmp_path / 'none', daily_budget=0.15)
    assert capped['budget_exhausted'] and fake.calls == []


def test_opus_override_is_per_kind_and_bounded(monkeypatch):
    monkeypatch.setenv('JUDGE_MODEL_GARBAGE_TIME', judge.OPUS)
    assert judge.model_for('garbage_time') == judge.OPUS and judge.model_for('temporary_absence') == judge.SONNET
    monkeypatch.setenv('JUDGE_MODEL_GARBAGE_TIME', 'claude-fable-5-1')
    with pytest.raises(ValueError):
        judge.model_for('garbage_time')


def test_garbage_answer_scores_against_next_games_minutes(store, tmp_path):
    later = [(f'e{i}', f'2026-11-0{6 + i}T00:00Z', plain(5)) for i in range(1, 4)]  # Back to 5 minutes.
    file = stats_file(tmp_path, [('e0', '2026-11-06T00:00Z', blowout()), *later])
    assert judge.run(store, NOW, run=Fake(GARBAGE_YES), stats_file=file)['scores_settled'] == 0  # Not yet played.
    assert judge.settle(store.db, NOW + timedelta(days=4), stats_file=file) == 1
    score = judge.answers(store.db, 'garbage_time')[0]['score']
    assert score['outcome'] == 'yes' and score['judge_error'] == 0 and score['next_minutes'] == 5
    assert score['clean'] == 10 and score['full'] == 16
    card = judge.scorecard(store.db)['garbage_time']
    assert card['scored'] == 1 and card['status'] == 'unproven' and not card['beats_baseline']


def test_absence_scores_games_missed_against_the_feed_return_date():
    games = {'e1': {77: {'box_minutes': None}}, 'e2': {77: {'box_minutes': None}}, 'e3': {77: {'box_minutes': 30}},
             'e4': {77: {'box_minutes': 31}}}
    sched = {e: {'start': f'2026-11-0{5 + i}T23:00Z', 'home_id': '1', 'away_id': '2'} for i, e in enumerate(games, 1)}
    question = {'subject_id': 77, 'context': {'team_id': '1', 'note_date': '2026-11-06T15:00Z', 'feed_return_date': '2026-11-08'}}
    score = judge.score_absence(question, ABSENCE, games, sched)
    assert score['missed'] == 2 and score['judge_error'] == 0 and score['baseline'] == 2 and score['baseline_error'] == 0
    assert judge.score_absence(question, {**ABSENCE, 'answer': 'no'}, games, sched)['status'] == 'not_scored'
    assert judge.score_absence(question, ABSENCE, {'e1': games['e1']}, sched) is None  # Not settled yet.


@pytest.mark.parametrize('kind, comment, asked', [
    ('Knee', 'Able (knee) will miss two weeks.', 0),
    ('Hamstring', 'Able is on a minutes restriction in his return.', 1),
    ('Illness', 'Able is out sick.', 1), ('Undisclosed', 'Able is out.', 1), (None, 'Able is away.', 1)])
def test_absence_questions_skip_plain_body_part_injuries(store, kind, comment, asked):
    feed(store, comment, kind=kind)
    assert judge.absence_questions(store.db, NOW) == asked
