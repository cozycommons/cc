from dataclasses import replace
from datetime import date
import json
from pathlib import Path

from courtside import vacated


def scenario(name):
    raw = json.loads((Path(__file__).with_name('fixtures') / 'vacated' / f'{name}.json').read_text())
    boxes = [vacated.Game(date.fromisoformat(d), {
        int(pid): vacated.Box(raw['roster'][pid], m) for pid, m in played.items()})
        for d, played in raw['boxes']]
    feed = {int(pid): vacated.Absence(r['name'], r['out'],
                                    date.fromisoformat(r['return_date']) if r['return_date'] else None)
            for pid, r in raw['feed'].items()}
    return (raw['pid'], [(date.fromisoformat(d), m) for d, m in raw['lines']], boxes,
            {int(pid): frozenset(p) for pid, p in raw['positions'].items()},
            feed, {int(pid): m for pid, m in raw['priors'].items()}, date.fromisoformat(raw['as_of']))


def test_bassey_guard_absences_do_not_explain_center_minutes():
    row = vacated.attribute(*scenario('bassey'))
    assert row.state == 'rotation'
    assert not any(s.name in ('Stephen Curry', 'Brandon Williams') for s in row.sources)
    assert row.ends.date is None
    assert [s.name for s in row.standing] == ['Kristaps Porzingis']


def test_bamba_borrow_ended_when_hayes_played():
    row = vacated.attribute(*scenario('bamba'))
    assert [s.name for s in row.sources] == ['Jaxson Hayes']
    assert row.state == 'ended'
    assert row.ends.basis == 'played'
    assert row.ends.date <= date(2026, 11, 21)


def test_caruso_status_cannot_move_mara_end():
    pid, lines, boxes, positions, feed, priors, day = scenario('mara')
    caruso = next(p for p, r in feed.items() if r.name == 'Alex Caruso')
    before = vacated.attribute(pid, lines, boxes, positions, feed, priors, day)
    feed[caruso] = replace(feed[caruso], out=False, return_date=None)
    after = vacated.attribute(pid, lines, boxes, positions, feed, priors, day)
    assert before.state == 'rotation'
    assert before.ends == after.ends
    assert before.ends.date is None


def test_bryant_one_short_handed_game_never_creates_a_date():
    row = vacated.attribute(*scenario('bryant'))
    assert row.gain == 5.3
    assert row.state == 'spot' and row.ends.date is None
    assert {s.name for s in row.sources} >= {'Jarrett Allen', 'Evan Mobley', 'James Harden', 'Donovan Mitchell'}


def test_majority_end_waits_past_first_return_and_exactly_half():
    early, late = date(2026, 11, 24), date(2026, 11, 30)
    sources = (vacated.Source(1, 'One', .4, 1, 'injury', early, 4, 'ESPN'),
               vacated.Source(2, 'Two', .4, 1, 'injury', late, 4, 'ESPN'))
    dates = {s.id: vacated.End(s.return_date, s.basis) for s in sources}
    assert vacated.majority_end(sources, dates).date == late
    assert vacated.majority_end(sources, {1: dates[1]}).date is None
