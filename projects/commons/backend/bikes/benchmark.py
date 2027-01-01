from datetime import datetime
import json
from statistics import median
from time import perf_counter
import tracemalloc

from .features import NEW_YORK
from .forecast import availability, chance
from .model import EXPLORE_PATH
from .plan import plan
from .wait import Dock, load_model, nearby, options_at


# (docks, bikes, e-bikes, arrivals and departures an hour): the largest stations at rush hour.
BUSY = {'60_docks': (60, 10, 4, 40, 50), '90_docks': (90, 20, 8, 60, 80), '120_docks': (120, 20, 8, 90, 90)}
# A request must stay well under the API's other work; the exact chain took over 500 ms here.
LIMIT_MS = 100


def busy(now, v2):
    calls = {}
    if v2:
        # Rush hour turning around: the mix of arrivals and departures changes in every segment.
        dock = Dock('turning', 'turning', 40.75, -73.99, 80, True, 40, True, 8, int(now.timestamp()) - 120)
        up, down = ([100.0 if hour % 2 == odd else 50.0 for hour in range(72)] for odd in (0, 1))
        model = {'ride_mps': 3.0, 'month_factor': [1.0] * 12, 'schema_version': 2, 'stations': {}, 'arrivals': {},
                 'profiles': {'turning': {'stations': down, 'arrivals': up, 'ebike_share': 0.72}}}
        calls['v2_120_docks_turning_ebike_60m'] = lambda: chance(model, dock, 'ebike', now, 60)
    for name, (capacity, bikes, ebikes, up, down) in BUSY.items():
        dock = Dock(name, name, 40.75, -73.99, capacity - bikes, True, bikes, True, ebikes, int(now.timestamp()) - 120)
        model = {'ride_mps': 3.0, 'month_factor': [1.0] * 12, 'ebike_share': 0.72,
                 'stations': {name: [down * 100] * 48}, 'arrivals': {name: [up * 100] * 48}}
        if v2:
            model.update(schema_version=2, profiles={name: {
                'stations': [float(down)] * 72, 'arrivals': [float(up)] * 72, 'ebike_share': 0.72}})
        for need in ('bike', 'ebike', 'dock'):
            calls[f"{'v2' if v2 else 'v1'}_{name}_{need}_60m"] = (
                lambda model=model, dock=dock, need=need: chance(model, dock, need, now, 60))
        calls[f"{'v2' if v2 else 'v1'}_{name}_ebike_15_30_60m"] = (
            lambda model=model, dock=dock: availability(model, dock, 'ebike', now, [15, 30, 60]))
    return calls


def main():
    tracemalloc.start()
    start = perf_counter()
    model = load_model()
    load_ms = (perf_counter() - start) * 1000
    retained, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    stations = json.loads(EXPLORE_PATH.read_text(encoding='utf8'))['stations']
    now = datetime(2026, 7, 15, 17, tzinfo=NEW_YORK)
    docks = [Dock(s, name, lat, lng, 12, True, 8, True, 4, int(now.timestamp()) - 120)
             for s, name, lat, lng in zip(*(stations[key] for key in ('id', 'name', 'lat', 'lng')))]
    origin, destination = (40.7502, -73.9916), (40.78, -73.97)
    here = min(docks, key=lambda d: abs(d.lat - origin[0]) + abs(d.lng - origin[1]))
    print(f'{len(docks)} stations, load {load_ms:.2f} ms traced, retained {retained/2**20:.2f} MiB, '
          f'peak {peak/2**20:.2f} MiB')
    calls = {
        'forecast': lambda: chance(model, here, 'bike', now, 15),
        'forecast_ebike': lambda: chance(model, here, 'ebike', now, 15),
        'nearby': lambda: nearby(model, docks, *origin, now),
        'options_at': lambda: options_at(model, docks, here, now),
        'plan': lambda: plan(model, docks, origin, destination, now, now, True),
        'plan_ebike': lambda: plan(model, docks, origin, destination, now, now, True, ebike=True),
        **busy(now, v2=False), **busy(now, v2=True),
    }
    slow = []
    for name, call in calls.items():
        call()
        samples = []
        for _ in range(50):
            start = perf_counter()
            call()
            samples.append((perf_counter() - start) * 1000)
        tracemalloc.start()
        call()
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        print(f'{name} median {median(samples):.3f} ms, p95 {sorted(samples)[47]:.3f} ms, '
              f'peak {peak / 1024:.1f} KiB')
        if median(samples) > LIMIT_MS:
            slow.append(name)
    if slow:
        raise SystemExit(f"Over {LIMIT_MS} ms: {', '.join(slow)}")


if __name__ == '__main__':
    main()
