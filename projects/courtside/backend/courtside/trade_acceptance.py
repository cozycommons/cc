"""Would the partner say yes? A display-only acceptance estimate for saved trade ideas.

acceptance-v1 prices each piece the way a league manager sees it, from public market
signals only: the Market lens per-game value (perceived_ppg) above a replacement level,
times a convex star premium on name value. Name value is the mean of ESPN's season rank
and the player's perceived-value rank among rostered players, so a hot start alone is
not a star. Two lesser players therefore do not add up to one star.

The balance is what the partner gets over what they give. The bar it must clear moves a
little for the partner's measured need and trade activity. Unvalidated: no saved offer
outcomes calibrate it. Home shows it as market context for every idea. The shared pure
pricing lives in `trade_pricing.py`; this report wrapper is read by `server.py`.
"""
from .trade_pricing import (VERSION, REPLACEMENT_PERCENTILE, STAR_PREMIUM, STAR_SCALE,  # noqa: F401 (re-exported)
    PLAUSIBLE, LIKELY, NEED_RELIEF, TRADER_RELIEF, HOLDER_PENALTY, SHOWN,
    _finite, market_context, name_rank, star_premium, perceived_value, estimate, lineup_market)

CHIPS = 3
def annotate(report, managers=()):
    """Add `acceptance_estimate` to every saved board row; the saved snapshot is unchanged."""
    lenses = {p['id']: p for p in report.get('player_lenses') or []}
    context = market_context(lenses.values())
    partners = {p['id']: p for p in report.get('partners') or []}
    by_team = {m['id']: m for m in managers or []}
    result = dict(report)
    if not lenses:
        return result
    for key in ('edge_trades', 'send_out_trades'):
        result[key] = [{**row, 'acceptance_estimate': row.get('acceptance_estimate') or estimate(
            row, lenses, context, partners.get(row.get('partner_team_id')), by_team.get(row.get('partner_team_id')))}
            for row in report.get(key) or []]
        for row in result[key]:
            market = lineup_market(row, lenses, row.get('partner_public_gain'), row.get('partner_perceived_gain'),
                                   needs=row['acceptance_estimate'].get('fills_need', ()))
            if market:
                row['partner_market'] = market
                row['acceptance_estimate'] = {**row['acceptance_estimate'], 'summary': market['summary']}
                row['price_disagreement'] = [message for message in row.get('price_disagreement', [])
                                             if message != 'Above our price, below even on their market price']
    result['acceptance_model'] = {
        'version': VERSION, 'unvalidated': True, 'shown': list(SHOWN),
        'replacement_ppg': round(context['replacement'], 2) if context['replacement'] is not None else None,
        'description': 'Unvalidated estimate. Partner value per piece is Market points per game above the '
                       f'{REPLACEMENT_PERCENTILE:.0%} rostered level, times 1 + {STAR_PREMIUM:g}·exp(-(rank-1)/{STAR_SCALE}) '
                       'on name rank (mean of ESPN season rank and Market value rank). Plausible needs the '
                       f'partner to get at least {PLAUSIBLE:g}× what they give, likely {LIKELY:g}×; '
                       f'−{NEED_RELIEF:g} when our piece fills their need, −{TRADER_RELIEF:g} if they have traded, '
                       f'+{HOLDER_PENALTY:g} for a holder who has not.'}
    return result


def report(store, saved):
    """The trades report with estimates, using radar's saved manager profiles when present."""
    from . import pundit_sentiment, radar
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    managers = (store.get_preference(radar.key({'id': accounts[0][0], 'season': accounts[0][1]}), {})
                .get('managers') if len(accounts) == 1 else None)
    result = annotate(saved, managers or ())
    # Decorate the displayed lenses after pricing and shortlist selection.
    if result.get('player_lenses'):
        sentiment = pundit_sentiment.report(store.db)
        result['player_lenses'] = [{**p, 'pundit_sentiment': sentiment[p['id']]} if p['id'] in sentiment else p
                                  for p in result['player_lenses']]
    return result
