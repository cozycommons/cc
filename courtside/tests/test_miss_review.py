import sqlite3
from datetime import datetime, timezone

from courtside import miss_review, pundit_watch

NOW = datetime(2026, 11, 30, 16, tzinfo=timezone.utc)
PAYLOAD = {'as_of': NOW.isoformat(), 'graded': 40, 'edges': [],
           'calls': [{'id': 0, 'player': 'A', 'creator': 'X', 'stance': 'add', 'band': '0-2d', 'signed_minutes': -6.0},
                     {'id': 1, 'player': 'B', 'creator': 'Y', 'stance': 'add', 'band': '0-2d', 'signed_minutes': 5.0}]}
OUTPUT = {'summary': 'Bench guards called up on one hot game fade.', 'hypotheses': [
    {'name': 'One Game Spike!', 'kind': 'new_claim', 'what': 'calls after a single big game miss', 'extract': 'games cited',
     'grade': 'minutes over 4 days', 'evidence': [0, 7], 'direction': 'lower'},
    {'name': 'uncited', 'kind': 'extraction_fix', 'what': 'x', 'extract': 'y', 'grade': 'z', 'evidence': [9],
     'direction': 'raise'}]}


class Store:
    def __init__(self):
        self.db = sqlite3.connect(':memory:')


def test_one_capped_review_a_week_keeps_only_cited_hypotheses(monkeypatch):
    calls = []
    monkeypatch.setattr(miss_review, 'inputs', lambda db, now: PAYLOAD)
    monkeypatch.setattr(pundit_watch, 'run_model', lambda payload, **kw: calls.append(kw) or (OUTPUT, 0.31, 'ok'))
    store = Store()
    assert miss_review.run(store, NOW, ask_models=False)['status'] == 'skipped: no model calls'
    first = miss_review.run(store, NOW)
    assert first == {'version': miss_review.VERSION, 'status': 'done', 'hypotheses': 1, 'cost_usd': 0.31}
    assert calls[0]['budget'] == miss_review.CALL_BUDGET_USD and calls[0]['model'] == miss_review.MODEL
    assert miss_review.run(store, NOW)['status'] == 'done this week' and len(calls) == 1
    shown = miss_review.latest(store.db)
    [h] = shown['hypotheses']
    assert h['name'] == 'onegamespike' and h['evidence'] == [0]  # id 7 is not in the input
    assert h['cited'] == [{'player': 'A', 'creator': 'X', 'stance': 'add', 'band': '0-2d', 'signed_minutes': -6.0}]


def test_failures_stop_after_the_weekly_attempt_cap(monkeypatch):
    monkeypatch.setattr(miss_review, 'inputs', lambda db, now: PAYLOAD)
    monkeypatch.setattr(pundit_watch, 'run_model', lambda payload, **kw: (None, 0.05, 'model-error'))
    store = Store()
    assert [miss_review.run(store, NOW)['status'] for _ in range(3)] == ['failed', 'failed', 'attempts used']
    assert miss_review.latest(store.db) is None
