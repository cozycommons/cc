import pytest
from courtside import trade_pricing, games_missed


@pytest.mark.parametrize('missing', [False, True])
def test_injury_price_check_preserves_plain_price_and_unknown(monkeypatch, missing):
    monkeypatch.setattr(games_missed, 'trade_prices', lambda *args: {1: {'share': .9}, 2: None if missing else {'share': .6}})
    row = {'give': [{'id': 1, 'name': 'Out'}], 'get': [{'id': 2, 'name': 'In', 'injury': 'DAY_TO_DAY'}]}
    result = trade_pricing.price_checks(None, row, {1: 30, 2: 35})
    assert result['our_price_gain'] == 5
    assert ('Injury history erases the price gain' in result['price_caveats']) is not missing
    assert ('injury history unknown' in result['price_caveats']) is missing
    assert 'DAY_TO_DAY incoming: In' in result['price_caveats']
