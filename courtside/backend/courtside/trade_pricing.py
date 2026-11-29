"""Shared unvalidated acceptance-v1 pricing for the display-only trade board and workbench."""
import math

VERSION = 'acceptance-v1'
REPLACEMENT_PERCENTILE = .20  # rostered perceived_ppg at this percentile is free on waivers
STAR_PREMIUM = 1.0            # a #1 name is worth (1 + this) times his points above replacement
STAR_SCALE = 12               # premium decays by e every 12 name-value ranks (about one round)
PLAUSIBLE = 1.0               # partner must at least break even on perceived value
LIKELY = 1.15                 # ...and clearly win to be likely
NEED_RELIEF = .05             # our piece plays a position they are short on
TRADER_RELIEF = .05           # they have made a trade this season
HOLDER_PENALTY = .05          # they rarely move anyone
SHOWN = ('likely', 'plausible')
NEED_SLOTS = {'PG': {'PG'}, 'SG': {'SG'}, 'SF': {'SF'}, 'PF': {'PF'}, 'C': {'C'},
              'G': {'PG', 'SG'}, 'F': {'SF', 'PF'}, 'UTIL': {'PG', 'SG', 'SF', 'PF', 'C'}}


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def market_context(lenses):
    """Replacement level and perceived-value ranks over every rostered player."""
    values = sorted((p['perceived_ppg'], p['id']) for p in lenses if _finite(p.get('perceived_ppg')))
    if not values:
        return {'replacement': None, 'value_rank': {}}
    replacement = values[int(REPLACEMENT_PERCENTILE*(len(values)-1))][0]
    ranked = sorted(values, key=lambda v: (-v[0], v[1]))
    return {'replacement': replacement, 'value_rank': {pid: i for i, (_, pid) in enumerate(ranked, 1)}}


def name_rank(lens, context):
    espn = (lens.get('market_inputs') or {}).get('total_ranking')
    ours = context['value_rank'].get(lens['id'])
    ranks = [r for r in (espn, ours) if _finite(r) and r >= 1]
    return sum(ranks)/len(ranks) if ranks else None


def star_premium(rank):
    return 1+STAR_PREMIUM*math.exp(-(rank-1)/STAR_SCALE) if rank is not None else 1.0


def perceived_value(lens, context):
    """Market points per game above replacement, times the star premium; None if unpriced."""
    if not lens or not _finite(lens.get('perceived_ppg')) or context['replacement'] is None:
        return None
    return max(0.0, lens['perceived_ppg']-context['replacement'])*star_premium(name_rank(lens, context))


def estimate(row, lenses, context, partner=None, manager=None):
    """Label one idea likely, plausible or long shot from the partner's side."""
    pieces = {}
    for side in ('give', 'get'):
        for p in row.get(side) or []:
            lens = lenses.get(p['id'])
            pieces[p['id']] = {'side': side, 'name': p['name'], 'pos': p.get('pos', ''),
                               'value': perceived_value(lens, context),
                               'rank': name_rank(lens, context) if lens else None}
    if not pieces or any(v['value'] is None for v in pieces.values()):
        return {'version': VERSION, 'label': 'unknown', 'unvalidated': True,
                'summary': 'No market value for a piece; acceptance not estimated'}
    # Partner receives what we give and gives what we get.
    gets = sum(v['value'] for v in pieces.values() if v['side'] == 'give')
    gives = sum(v['value'] for v in pieces.values() if v['side'] == 'get')
    ratio = gets/gives if gives > 1e-9 else math.inf if gets > 1e-9 else 1.0
    need = set((partner or {}).get('need') or [])
    fills = sorted(n for n in need if any(set(v['pos'].split('/')) & NEED_SLOTS.get(n, set())
                                          for v in pieces.values() if v['side'] == 'give'))
    style, traded = (manager or {}).get('style'), (manager or {}).get('trades') or 0
    shift = (-NEED_RELIEF if fills else 0)-(TRADER_RELIEF if traded else 0)+(
        HOLDER_PENALTY if style == 'holder' and not traded else 0)
    plausible, likely = PLAUSIBLE+shift, LIKELY+shift
    label = 'likely' if ratio >= likely else 'plausible' if ratio >= plausible else 'long shot'
    ranked = [v for v in pieces.values() if v['rank'] is not None]
    best = min(ranked, key=lambda v: (v['rank'], v['name'])) if ranked else None
    pct = 'more than double' if ratio >= 2 else f'{ratio*100:.0f}%'
    if best and best['side'] == 'get':
        words = [f"They give the best player ({best['name']}); "
                 + ('needs an overpay' if label == 'long shot' else 'they are paid enough')]
    elif best:
        words = [f"They get the best player ({best['name']})"]
    else:
        words = []
    words.append(f"they get {pct}{'' if ratio >= 2 else ' of'} the market value they give")
    if fills:
        words.append(f"fills their {'/'.join(fills)} need")
    if traded:
        words.append('has traded this season')
    elif style == 'holder':
        words.append('rarely moves players')
    summary = '; '.join(words)
    return {'version': VERSION, 'label': label, 'unvalidated': True,
            'partner_gets': round(gets, 2), 'partner_gives': round(gives, 2),
            'ratio': round(ratio, 3) if math.isfinite(ratio) else None,
            'plausible_bar': round(plausible, 3), 'likely_bar': round(likely, 3),
            'best_player': best['name'] if best else None, 'best_side': best['side'] if best else None,
            'fills_need': fills, 'manager_style': style,
            'pieces': [{'id': pid, 'side': v['side'], 'value': round(v['value'], 2)} for pid, v in pieces.items()],
            'summary': summary[0].upper()+summary[1:]}


def partner_playoff_loss(private, public=None):
    """Odds on the trade board are already percentages."""
    for basis, odds in (('private', private), ('ESPN', public)):
        if odds and all(_finite(odds.get(k)) for k in ('partner_before', 'partner_after')):
            if odds['partner_after'] < odds['partner_before']:
                return {'basis': basis, 'pp': round(odds['partner_before'] - odds['partner_after'], 3)}
    return None


def saved_odds(row):
    public = row.get('public_odds')
    if public is None and row.get('our_playoff_before') is not None:
        public = {'our_before': row['our_playoff_before'], 'our_after': row['our_playoff_after'],
                  'partner_before': row['their_playoff_before'], 'partner_after': row['their_playoff_after']}
    return {basis: odds for basis, odds in (('public', public), ('private', row.get('private_odds'))) if odds}


def disagreement(ours, our_price, partner_market, partner_private, market_ratio):
    lines = []
    if all(_finite(v) for v in (ours, our_price)) and (ours > 0) != (our_price > 0):
        lines.append('Our lineup and corrected piece price disagree')
    if all(_finite(v) for v in (partner_market, partner_private)) and (partner_market > 0) != (partner_private > 0):
        lines.append('Partner market and private lineup disagree')
    if all(_finite(v) for v in (our_price, market_ratio)) and our_price > 0 and market_ratio < 1:
        lines.append('Above our price, below even on their market price')
    return lines


def price_gain(row, prices):
    give, get = row.get('give') or [], row.get('get') or []
    dropped = (row.get('our_drop') or {}).get('id')
    if any(not _finite(prices.get(p['id'])) for p in give + get):
        return None
    return sum(prices[p['id']] for p in get if p['id'] != dropped)-sum(prices[p['id']] for p in give)


def our_prices(store, account, saved, now):
    """Read-only autopilot basis for rostered pieces, including a hypothetical incoming player."""
    from . import autopilot
    from .forecast_model import fit_shrink
    from .market import player_card
    from .roster_policy import get_policy
    from espn.lineup import scoring_items
    entries = saved['_entries']
    raw = [e['playerPoolEntry']['player'] for e in entries]
    roster = [player_card(e, account['season']) for e in entries]
    shrink = fit_shrink(store.db, account['id'], account['season'], as_of=now.isoformat())['factor']
    planned = autopilot.planner_basis(store, account, roster, [], raw, shrink, get_policy(store),
        scoring_items({'settings': saved['_settings']}), now, roster_entries=entries)
    return {c['id']: autopilot.ros_value(c, shrink) for c in planned['roster']}




def price_checks(db, row, prices, injuries=None, risks=None, march=None):
    """Display the plain, durability-adjusted and optional March piece prices.

    march-v1 (owner 2026-11-12, trade whatif only): `march` maps piece id to its weighted March term per
    game; it is added to each piece's adjusted price. None (`--march off`, the board) changes nothing."""
    from . import games_missed
    pieces = (row.get('give') or []) + (row.get('get') or [])
    if risks is None:
        risks = games_missed.trade_prices(db, pieces)
    plain = price_gain(row, prices)
    known = bool(pieces) and all(risks.get(p['id']) is not None and _finite(prices.get(p['id'])) for p in pieces)
    durable = {p['id']: prices[p['id']] * games_missed.relative_factor(risks[p['id']]) for p in pieces} if known else {}
    adjusted = price_gain(row, durable) if known else None
    injury_only = adjusted
    if known and march is not None:
        adjusted = price_gain(row, {pid: v + (march.get(pid) or 0.0) for pid, v in durable.items()})
    caveats = [] if known else ['injury history unknown']
    if known and plain is not None and plain > 0 and adjusted <= 0:
        caveats.append('March adjustment erases the price gain' if injury_only > 0
                       else 'Injury history erases the price gain')
    missing = [p['name'] for p in pieces if march is not None and march.get(p['id']) is None]
    if missing:
        caveats.append('March unknown (priced 0): ' + ', '.join(missing))
    dtd = [p['name'] for p in row.get('get') or []
           if (injuries or {}).get(p['id'], p.get('injury')) == 'DAY_TO_DAY']
    if dtd:
        caveats.append('DAY_TO_DAY incoming: ' + ', '.join(dtd))
    return {'price_caveats': caveats, 'our_price_gain': plain,
            'injury_price_gain': injury_only, 'injury_price_version': games_missed.VERSION,
            **({'march_price_gain': adjusted} if march is not None else {})}


BRAND_RANK = 24
BRAND_OWNERSHIP = 99.8


def brand_flag(lens, *, projection_rank=None):
    inputs = lens.get('market_inputs') or {}
    ownership = inputs.get('percent_owned')
    rank = projection_rank if projection_rank is not None else inputs.get('total_ranking')
    return ((_finite(rank) and rank <= BRAND_RANK)
            or (_finite(ownership) and ownership >= BRAND_OWNERSHIP))


def lineup_market(row, lenses, public, perceived, *, needs=()):
    """Display partner scoring context even when the legacy piece ratio disagrees."""
    if not all(_finite(value) for value in (public, perceived)):
        return None
    ordered = sorted((pid for pid, p in lenses.items() if _finite(p.get('public_ppg'))),
                     key=lambda pid: (-lenses[pid]['public_ppg'], pid))
    ranks = {pid: rank for rank, pid in enumerate(ordered, 1)}
    stars = [p['name'] for p in row.get('get', [])
             if brand_flag(lenses.get(p['id']) or {}, projection_rank=ranks.get(p['id']))]
    summary = f"Partner lineup {public:+.1f} ESPN, {perceived:+.1f} perceived FPTS/week"
    if stars:
        summary += ' · brand premium ' + ', '.join(stars)
    if needs:
        summary += ' · fits ' + '/'.join(needs)
    return {'version': VERSION, 'unvalidated': True, 'public_gain': public, 'perceived_gain': perceived,
            'brand': stars, 'summary': summary}
