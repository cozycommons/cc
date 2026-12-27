"""Plan a Citi Bike trip: which station to start from and which to end at.

Each start and end pair costs the walk to the start, the ride between them, and
the walk from the end, plus each end's refill wait weighted by the chance it is
empty (start) or full (end) when you get there (forecast.py). The pair with the
lowest expected door-to-door minutes wins. Departures more than an hour away have
no useful live counts, so their chances are null and only the timing is planned.
"""
from .features import advance
from .forecast import HORIZON_MIN, availability, chance
from .wait import MENTION_BELOW, WALK_MPS, distance_m, duration, minutes, odds, refill_cost, refill_wait

CANDIDATES = 4
REACH_M = 1000


def candidates(docks, lat, lng, serving):
    # Conservative latitude and longitude bounds across the NYC service area.
    local = [(distance_m(lat, lng, d.lat, d.lng), d) for d in docks
             if abs(lat - d.lat) <= REACH_M / 110000 and abs(lng - d.lng) <= REACH_M / 80000 and serving(d)]
    near = sorted((pair for pair in local if pair[0] <= REACH_M), key=lambda pair: pair[0])
    if near:
        return near[:CANDIDATES]
    closest = min(((distance_m(lat, lng, d.lat, d.lng), d) for d in docks if serving(d)),
                  key=lambda pair: pair[0], default=None)
    return [closest] if closest else []


def leg(model, dock, need, arrive, ahead, p):
    wait = refill_wait(model, dock, need, arrive, ahead)
    risk = (0.5 if p is None else 1 - p) * refill_cost(wait)
    return p, wait, risk


def plan(model, docks, origin, destination, now, depart, live, ebike=False):
    """Best start and end stations from origin to destination, leaving at `depart`."""
    need = 'ebike' if ebike else 'bike'
    lead = (depart.timestamp() - now.timestamp()) / 60 if now.tzinfo else (depart - now).total_seconds() / 60
    options = []
    starts = []
    # Stations that stopped reporting are left out: their counts may be hours old.
    for start_gap, start in candidates(docks, *origin, lambda d: d.renting and not d.stale(now)):
        walk_to = start_gap / WALK_MPS / 60
        at_start = advance(depart, walk_to)
        ahead = lead + walk_to
        p = chance(model, start, need, now, ahead) if live and ahead <= HORIZON_MIN else None
        pickup = leg(model, start, need, at_start, ahead, p) if live else (None, None, 0.0)
        starts.append((start, walk_to, pickup))
    for end_gap, end in candidates(docks, *destination, lambda d: d.returning and not d.stale(now)):
        walk_from = end_gap / WALK_MPS / 60
        routes = []
        for start, walk_to, pickup in starts:
            if end is start:
                continue
            ride = distance_m(start.lat, start.lng, end.lat, end.lng) / model['ride_mps'] / 60
            ahead = lead + walk_to + pickup[2] + ride
            routes.append((ahead, start, walk_to, ride, pickup))
        odds_at = availability(model, end, 'dock', now, [r[0] for r in routes]) if live else {}
        for ahead, start, walk_to, ride, (p_bike, bike_wait, bike_risk) in routes:
            p_dock, dock_wait, dock_risk = (leg(model, end, 'dock', advance(now, ahead), ahead, odds_at[ahead])
                                            if live else (None, None, 0.0))
            options.append({
                'start': station_summary(start, walk_to, p_bike, bike_wait, need),
                'end': station_summary(end, walk_from, p_dock, dock_wait, 'dock'),
                'ride_min': round(ride, 1),
                'minutes': round(walk_to + ride + walk_from, 1),
                'expected_min': round(walk_to + ride + walk_from + bike_risk + dock_risk, 1),
            })
    options.sort(key=lambda o: o['expected_min'])
    walk_only = distance_m(*origin, *destination) / WALK_MPS / 60
    best = options[0] if options else None
    return {
        'depart': depart.isoformat(timespec='minutes'), 'live': live, 'need': need,
        'walk_only_min': round(walk_only, 1), 'best': best, 'alternatives': options[1:3],
        'message': plan_message(best, walk_only),
    }


def station_summary(dock, walk, p, wait, need):
    return {
        'station': dock.name, 'station_id': dock.short_name, 'lat': dock.lat, 'lng': dock.lng,
        'walk_min': round(walk, 1), 'bikes': dock.bikes, 'ebikes': dock.ebikes, 'open_docks': dock.docks,
        'chance': None if p is None else round(p, 3),
        'wait_if_missing_min': None if wait is None else round(wait, 1),
        'need': need,
    }


def plan_message(best, walk_only):
    if best is None:
        return 'No Citi Bike stations near both ends of this trip.'
    start, end = best['start'], best['end']

    def leg_odds(leg, noun):
        if leg['chance'] is None or leg['chance'] >= MENTION_BELOW:
            return ''
        return f" (odds of {noun}: {odds(leg['chance'])})"
    bike = 'an e-bike' if start['need'] == 'ebike' else 'a bike'
    message = (f"Walk {minutes(start['walk_min'])} to {start['station']}{leg_odds(start, bike)}, "
               f"ride {minutes(best['ride_min'])} to {end['station']}{leg_odds(end, 'a dock')}, "
               f"then walk {minutes(end['walk_min'])}. About {minutes(best['expected_min'])}")
    if walk_only <= best['expected_min']:
        return message + f'. Walking the whole way is {duration(walk_only)}, so walk.'
    return message + f'; walking is {duration(walk_only)}.'
