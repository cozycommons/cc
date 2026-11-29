import json
import re
from datetime import datetime, timezone

import pytest

from courtside import limbo, limbo_llm
from test_limbo import NOW, _db


@pytest.fixture(autouse=True)
def private_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))


def _answer(text, initiator=10, rest=8):
    """A well-formed model answer scoring every case in the prompt."""
    labels = [c['case'] for c in json.loads(text.split('\n\n')[-1])['cases']]
    return {'scores': [{'case': label, **{d: rest for d in limbo.DIMS}, 'initiator': initiator,
                        'rationale': 'same initiator; different contract'} for label in labels]}


def test_the_rubric_formula_squares_the_initiator_and_floors_at_one_percent():
    full = {d: 10 for d in limbo.DIMS}
    assert limbo.llm_weight(full) == 1.0
    assert limbo.llm_weight({**full, 'initiator': 5}) == 0.25
    assert limbo.llm_weight({**full, 'initiator': 0}) == limbo.WEIGHT_FLOOR
    assert limbo.llm_weight({**full, 'leverage': 0}) == round(6 / 8, 4)     # leverage carries 2 of 8


def test_the_model_never_sees_an_outcome_and_anonymized_hides_who():
    model, snaps = limbo.load_model(), limbo.load_situations()
    for c in limbo.curve_cases(model):
        anon = json.dumps(limbo.case_situation(c, snaps, 'anon'))
        named = json.dumps(limbo.case_situation(c, snaps, 'named'))
        for text in (anon, named):
            assert c['moved'] not in text and (c['returned'] or '@') not in text
            assert not re.search(r'\d{4}-\d{2}-\d{2}|\bback in \d|\bdays\b|\b\d+ games\b', text)
        assert c['display'] not in anon and snaps['cases'][limbo.case_id(c)]['team'] not in anon
        assert str(c['season']) not in anon and c['display'] in named
    assert limbo_llm.prompt().startswith('You score historical NBA')


def test_scores_are_cached_and_rescored_only_when_a_situation_changes():
    store = _db()
    limbo_llm.ensure(store.db)
    model, snaps = limbo.load_model(), limbo.load_situations()
    cases = limbo.curve_cases(model)[:5]
    sits = [limbo.case_situation(c, snaps, 'anon') for c in cases]
    seen = []
    codex = lambda text: (seen.append(text) or _answer(text), {'input_tokens': 10}, 'ok')
    target = {'initiator': 'player-initiated', 'status': 'away from team'}
    assert limbo_llm.score_batch(store.db, 'player:7', target, cases, sits, 'anon', 1, codex=codex, log=lambda _: 0) == 1
    assert limbo_llm.score_batch(store.db, 'player:7', target, cases, sits, 'anon', 1, codex=codex, log=lambda _: 0) == 0
    assert len(seen) == 1 and 'Case 01' in seen[0]
    changed = {**target, 'status': 'out short'}     # a news-watch class change rescores
    assert limbo_llm.score_batch(store.db, 'player:7', changed, cases, sits, 'anon', 1, codex=codex, log=lambda _: 0) == 1
    rows = store.db.execute('SELECT weight FROM limbo_llm_scores').fetchall()
    assert len(rows) == 10 and all(w == limbo.llm_weight({**{d: 8 for d in limbo.DIMS}, 'initiator': 10}) for (w,) in rows)


def test_a_bad_codex_answer_falls_back_to_claude_under_the_daily_cap():
    store = _db()
    limbo_llm.ensure(store.db)
    model, snaps = limbo.load_model(), limbo.load_situations()
    cases = limbo.curve_cases(model)[:3]
    sits = [limbo.case_situation(c, snaps, 'anon') for c in cases]
    bad = lambda text: ({'scores': []}, None, 'ok')
    claude = lambda text: (_answer(text), 0.40, 'ok')
    log = lambda _: 0
    limbo_llm.score_batch(store.db, 't', {'a': 1}, cases, sits, 'anon', 1, codex=bad, claude=claude, log=log)
    calls = store.db.execute('SELECT model,status FROM limbo_llm_calls ORDER BY seq').fetchall()
    assert calls == [('gpt-6.1-terra', 'invalid'), ('claude-sonnet-5-5', 'ok')]
    # $0.40 x 4 more spent today leaves less than one call's allowance under $2.00: no further Claude attempt.
    for i in range(4):
        limbo_llm.score_batch(store.db, 't', {'a': i + 2}, cases, sits, 'anon', 1, codex=bad, claude=claude, log=log)
    limbo_llm.score_batch(store.db, 't', {'a': 9}, cases, sits, 'anon', 1, codex=bad, claude=claude, log=log)
    assert store.db.execute("SELECT count(*) FROM limbo_llm_calls WHERE model LIKE 'claude%'").fetchone()[0] == 4
    assert limbo_llm.claude_spent(store.db, datetime.now(timezone.utc)) == pytest.approx(1.6)


def test_saved_scores_add_a_third_curve_that_never_takes_the_verdict():
    store = _db()
    limbo_llm.ensure(store.db)
    model, snaps = limbo.load_model(), limbo.load_situations()
    cases = limbo.curve_cases(model)
    today = NOW.astimezone(limbo.PACIFIC).date()
    record = json.loads(store.db.execute('SELECT payload FROM absence_runs').fetchone()[0])['records'][0]
    news = limbo._news(store.db, 7)
    # The fixture player has no sourced profile: give him Murray's snapshot under his name.
    model['live'] = [{**model['live'][0], 'name': record['name']}]
    targets = limbo.live_targets(store.db, record, news, model, snaps, today)
    assert targets['anon']['status'] == 'away from team' and 'player' not in targets['anon']
    for pass_ in limbo.PASSES:
        sits = [limbo.case_situation(c, snaps, pass_) for c in cases]
        for run in limbo.RUNS:
            codex = lambda text, run=run: (_answer(text, rest=7 + run), None, 'ok')
            limbo_llm.score_batch(store.db, 'player:7', targets[pass_], cases, sits, pass_, run, codex=codex,
                                  log=lambda _: 0)
    llm = limbo.llm_weights(store.db, 'player:7', targets, cases, snaps)
    assert len(llm['anon']['weights']) == len(cases) and llm['named_vs_anon']['mean_abs_diff'] == 0.0
    p = limbo.assess(record, news, {'players': [{'id': 7, 'value': 29.49}], 'replacement': {'level': 21.81}},
                     model, today, llm)
    assert p['primary'] == 'similar' and set(p['curves']) == {'pooled', 'similar', 'llm'}
    assert p['curves']['llm']['band'] and p['curves']['llm']['effective_n'] > 0
    assert 'LLM rubric weights' in p['verdict_text'] and 'llm' in p['sensitivity']
    assert all('llm_weight' in r and r['llm_rationale'] for r in p['comparison']['rows'])
    assert 'LLM rubric weights' in limbo.text({'model': {}, 'players': [p]})


def test_run_agreement_flags_an_unstable_curve():
    assert not limbo.agreement([0.1, 0.5, 0.9, 0.3], [0.12, 0.48, 0.88, 0.31])['unstable']
    assert limbo.agreement([0.1, 0.5, 0.9, 0.3], [0.9, 0.3, 0.1, 0.5])['unstable']
