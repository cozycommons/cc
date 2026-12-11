"""value-read-v1 (courtside/value_read.py): the read rule and where each side's number comes from."""
import json

import pytest

from courtside import value_read
from tests.test_luck import NOW, _season, _store


@pytest.mark.parametrize('over,luck_part,mins,expected', [
    (1.4, 0.0, None, ('fair', None)),
    (7.0, -1.3, None, ('real', 'high')),            # Durant 11-26: luck runs the other way.
    (8.3, 4.0, None, ('part_luck', 'high')),        # Johnson: half the gap is cold shooting.
    (4.1, 3.0, None, ('luck', 'high')),             # Lillard: what is left is under 1.5.
    (-3.5, -3.7, None, ('luck', 'low')),            # Oubre: hot shooting props up our value.
    (-1.8, -0.3, None, ('real', 'low')),            # A small luck term is no explanation.
    (4.0, 0.6, (24.0, 31.0), ('minutes', 'high')),  # Minutes down 23% in the gap's direction.
    (4.0, 0.6, (36.0, 31.0), ('real', 'high')),     # Minutes up do not explain a high market.
    (5.3, None, None, ('unchecked', 'high')),       # OUT, no recent games: no luck read.
])
def test_read_rule(over, luck_part, mins, expected):
    assert value_read.read(over, luck_part, mins) == expected


def _league(source='autopilot'):
    db = _store(_season(1, 8) + _season(2, 4))
    radar = {'as_of': NOW.isoformat(), 'basis_values': {'source': source, 'values': {'1': 30.0, '3': 18.0}},
             'roster_review': [{'id': 1, 'name': 'Hot Hand', 'perceived_ppg': 26.0}],
             'available': [{'id': 3, 'name': 'Wire Guy', 'on_team': 0, 'perceived_ppg': 25.0}]}
    board = {'generated_at': NOW.isoformat(), 'our_prices': {'1': 99.0, '2': 20.0},
             'player_lenses': [{'id': 2, 'team_id': 2, 'perceived_ppg': 31.0, 'public_ppg': 33.0}]}
    db.execute("INSERT INTO preferences VALUES('radar:a:2027', ?)", (json.dumps(radar),))
    db.execute("INSERT INTO preferences VALUES('trades:a:2027', ?)", (json.dumps(board),))
    return db


def test_rivals_ours_and_free_agents_each_read_from_their_saved_source():
    result = value_read.build(_league(), NOW)
    rows = {r['name']: r for r in result['rows']}
    assert set(rows) == {'Hot Hand', 'Cold Hand', 'Wire Guy'}
    # Radar's autopilot value beats the trade board's for our player; rivals take the board's price.
    assert (rows['Hot Hand']['ours'], rows['Hot Hand']['market']) == (30.0, 26.0)
    assert (rows['Cold Hand']['owner'], rows['Cold Hand']['ours'], rows['Cold Hand']['market']) == ('Them', 20.0, 31.0)
    assert rows['Wire Guy']['owner'] == 'free agent' and rows['Wire Guy']['luck_part'] is None
    # Our hot shooter's value falls on luck-neutral lines; the rival's cold shooter's rises.
    assert rows['Hot Hand']['luck_part'] < 0 < rows['Cold Hand']['luck_part']
    assert rows['Cold Hand']['neutral_ours'] == pytest.approx(20.0 + rows['Cold Hand']['luck_part'], abs=.05)
    assert [r['name'] for r in value_read.select(result, who='rivals')] == ['Cold Hand']
    shown = value_read.text(result, who='all')
    assert 'unproven, display only' in shown and 'Cold Hand' in shown


def test_an_espn_fallback_basis_is_no_read():
    result = value_read.build(_league(source='espn'), NOW)
    assert result['status'] == 'unavailable' and result['rows'] == []
