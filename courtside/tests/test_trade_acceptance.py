import pytest

from courtside import trade_acceptance as ta


def lens(pid, name, ppg, rank):
    return {'id': pid, 'name': name, 'perceived_ppg': ppg, 'market_inputs': {'total_ranking': rank}}


# Prod-shaped values from the 2026-11-06 board: Market ppg and ESPN season rank.
LENSES = [lens(1, 'Victor Wembanyama', 60.6, 2), lens(2, 'Draymond Green', 28.2, 163),
          lens(3, 'Jalen Johnson', 49.5, 40), lens(4, 'Naz Reid', 38.0, 60), lens(5, 'Julius Randle', 41.0, 45)]
LENSES += [lens(100+i, f'Bench {i}', 20.0+i, 120+i) for i in range(10)]


def piece(pid, pos='PF'):
    return {'id': pid, 'name': next(p['name'] for p in LENSES if p['id'] == pid), 'pos': pos}


def row(give, get, partner=11):
    return {'partner_team_id': partner, 'give': [piece(p) for p in give], 'get': [piece(p) for p in get]}


def test_star_premium_is_convex_so_two_lesser_players_do_not_buy_a_star():
    assert ta.star_premium(1) == pytest.approx(2.0)
    drops = [ta.star_premium(r)-ta.star_premium(r+12) for r in (1, 13, 25)]
    assert drops[0] > drops[1] > drops[2] > 0 and ta.star_premium(None) == 1.0
    context = ta.market_context(LENSES)
    by_id = {p['id']: p for p in LENSES}
    two = ta.perceived_value(by_id[3], context)+ta.perceived_value(by_id[2], context)
    assert by_id[3]['perceived_ppg']+by_id[2]['perceived_ppg'] > by_id[1]['perceived_ppg']
    assert ta.perceived_value(by_id[1], context) > 1.5*two


def test_wembanyama_for_green_and_johnson_is_a_hidden_long_shot():
    report = ta.annotate({'player_lenses': LENSES, 'partners': [{'id': 11, 'need': []}],
                          'send_out_trades': [row([2, 3], [1])], 'edge_trades': []})
    estimate = report['send_out_trades'][0]['acceptance_estimate']
    assert estimate['label'] == 'long shot' and estimate['label'] not in ta.SHOWN
    assert estimate['ratio'] < .6 and estimate['unvalidated'] and estimate['version'] == ta.VERSION
    assert estimate['summary'].startswith('They give the best player (Victor Wembanyama); needs an overpay')
    assert report['acceptance_model']['unvalidated']


def test_consolidating_down_reads_likely_and_the_bar_moves_with_need_and_activity():
    context, lenses = ta.market_context(LENSES), {p['id']: p for p in LENSES}
    likely = ta.estimate(row([3], [4]), lenses, context)
    assert likely['label'] == 'likely' and likely['summary'].startswith('They get the best player (Jalen Johnson)')
    base = ta.estimate(row([5], [3]), lenses, context)
    needy = ta.estimate(row([5], [3]), lenses, context, {'need': ['F']}, {'style': 'balanced', 'trades': 1})
    holder = ta.estimate(row([5], [3]), lenses, context, None, {'style': 'holder', 'trades': 0})
    assert needy['plausible_bar'] == pytest.approx(base['plausible_bar']-.10) and needy['fills_need'] == ['F']
    assert holder['plausible_bar'] == pytest.approx(base['plausible_bar']+.05)
    assert 'fills their F need' in needy['summary'] and 'rarely moves players' in holder['summary']


def test_an_unpriced_piece_is_not_estimated():
    lenses = {p['id']: p for p in LENSES} | {9: {'id': 9, 'name': 'X', 'perceived_ppg': None}}
    estimate = ta.estimate({'give': [{'id': 9, 'name': 'X'}], 'get': [piece(4)]}, lenses, ta.market_context(LENSES))
    assert estimate['label'] == 'unknown'


@pytest.mark.parametrize('before,after', [(69.25, 57.25), (69.25, 57.55)])
def test_profitable_luka_packages_surface_private_partner_loss(before, after):
    from courtside.trades import with_package_context

    row = {'give': [], 'get': [], 'our_private_gain': 12, 'our_price_gain': 2,
           'partner_perceived_gain': 11.92, 'partner_private_gain': -7.78,
           'acceptance_estimate': {'ratio': .45, 'label': 'long shot'}, 'edge_confirmed': True,
           'private_odds': {'partner_before': before, 'partner_after': after}}
    displayed = with_package_context({'edge_trades': [row]})['edge_trades'][0]
    assert displayed['partner_playoff_loss'] == {'basis': 'private', 'pp': round(before-after, 3)}
    assert displayed['confirmation_status'] == 'partner_odds_lower'
    assert not displayed['edge_confirmed']
    assert 'Partner market and private lineup disagree' in displayed['price_disagreement']
