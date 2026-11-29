import pytest

from courtside.player_card import verdict


def card(owner='ours', **kw):
    base = {'owner': owner, 'luck': 0.0, 'over': 0.0, 'year': 5, 'losing_team': False, 'p_replacement': 0.8,
            'replacement': 25.0, 'market_net': 30.0}
    return {**base, **kw}


@pytest.mark.parametrize('kw,expected', [
    ({'core': True, 'over': 8.7}, 'core'),                             # a star with a market premium is not a sell
    ({'core': True, 'luck': 4.0, 'over': 8.8}, 'core'),
    ({'rotating': True}, 'stream'),                                    # an autopilot stream slot is replaced, not sold
    ({'luck': -3.7, 'over': -4.3, 'market_net': 22.0}, 'stream'),      # no trade market under replacement
    ({'luck': 4.0, 'over': 8.8}, 'hold'),                              # cold shooting: never sell low
    ({'year': 12, 'losing_team': True, 'over': -1.8}, 'hold'),         # never sell under market
    ({'over': 4.0}, 'shop'),
    ({'year': 10, 'losing_team': True}, 'shop'),
    ({'p_replacement': 0.19, 'luck': 2.3}, 'drop candidate'),
    ({'p_replacement': 0.18, 'year': 1, 'losing_team': True}, 'hold'),  # young riser on a losing team
    ({}, 'fair'),
])
def test_our_verdicts(kw, expected):
    assert verdict(card(**kw))[0] == expected


@pytest.mark.parametrize('kw,expected', [
    ({'luck': -2.0}, 'avoid'), ({'luck': 2.0}, 'buy'), ({'over': -2.0}, 'buy'),
    ({'year': 2, 'losing_team': True}, 'buy'), ({}, 'fair'),
])
def test_other_verdicts(kw, expected):
    assert verdict(card(owner='rival', **kw))[0] == expected


def test_guards_are_named_and_never_change_the_verdict():
    got, reasons = verdict(card(p_replacement=0.19, guarded=True))
    assert got == 'drop candidate' and reasons[0] == 'guarded: your call'
