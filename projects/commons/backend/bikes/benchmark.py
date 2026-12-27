from datetime import datetime
import json
from statistics import median
from time import perf_counter
import tracemalloc

from .features import NEW_YORK
from .forecast import chance
from .model import EXPLORE_PATH
from .plan import plan
from .wait import Dock, load_model, nearby, options_at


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
    }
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


if __name__ == '__main__':
    main()
