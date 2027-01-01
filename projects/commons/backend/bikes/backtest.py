import argparse
import json
import math
import tempfile
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from pathlib import Path

from . import calibration, model
from .calibration import HORIZONS
from .features import NEW_YORK, advance, holiday, hour_key, multiplier, sky, snow_history
from .forecast import availability, move, rate, refill
from .gbfs import SnapshotHistory
from .metrics import MODELS, Scorecard
from .status_history import reports, windows
from .wait import NEEDS, distance_m

DAY = timedelta(days=1)
WEEK = 7 * DAY


def midnight(day):
    return int(datetime.combine(day, time(), NEW_YORK).timestamp())


def training_window(cal_start, lag):
    eligible = cal_start - lag * DAY
    last = eligible.replace(day=1) - DAY
    return model.month_window(last.year * 100 + last.month, 12)


def train(con, window, capacities):
    model.start_aggregates(con)
    model.aggregate(con, f'SELECT * FROM trips WHERE year * 100 + month BETWEEN {window[0]} AND {window[-1]}', window)
    weather = model.observed_weather(con, *model.window_days(window))
    v2, places = model.finalize(con, window, lambda first, last: weather, capacities)
    v1 = {key: v2[key] for key in ('arrivals', 'stations', 'month_factor', 'ebike_share', 'ride_mps')}
    v1['weather'] = v2['weather']
    systems = dict(con.execute('''SELECT start_station_id, mode(system) FROM trips
        WHERE year*100+month BETWEEN ? AND ? AND started_at >= ? AND started_at < ? + 1
        GROUP BY start_station_id''', [window[0], window[-1], *model.window_days(window)]).fetchall())
    return v1, v2, places, systems


def weather_at(con, start, end):
    hours = {t[:13]: (temp, rain, snow) for t, temp, rain, snow in model.observed_weather(con, start - 4 * DAY, end)
             if None not in (temp, rain, snow)}
    return {key: (*hours[key], past) for key, past in snow_history(hours)}


def conditioned(artifact, now, weather):
    # The two fall-back hours have the same weather key. Wait until both are complete.
    last = weather.get(hour_key(advance(now, -120 if now.fold else -60)))
    if not last:
        return artifact
    factor = multiplier(artifact, *last)
    return {**artifact, 'live_factors': {hour_key(advance(now, i * 60)): factor for i in range(-1, 3)}}


def incumbent(artifact, dock, need, now):
    capacity = dock.bikes + dock.docks
    count = dock.ebikes if need == 'ebike' else dock.bikes
    share = artifact['ebike_share'] if need == 'ebike' else 1
    p = [0.0] * (capacity + 1)
    p[count] = 1.0
    predictions = {}
    until_hour = 0
    for tick in range(360):
        if tick >= until_hour:
            when = advance(now, tick / 6)
            until_hour = tick + (60 - when.minute) * 6
            up, down = [min(0.5, rate(artifact, key, dock.short_name, when) * share / 360)
                        for key in ('arrivals', 'stations')]
        p = move(p, up, down)
        if tick + 1 in (30, 60, 90, 180, 360):
            predictions[(tick + 1) // 6] = min(1, max(0, 1 - p[-1 if need == 'dock' else 0]))
    return predictions


def constant_wait(hazard):
    return {'cdf': [-math.expm1(-hazard * t) for t in range(61)],
            'restricted': -math.expm1(-60 * hazard) / hazard if hazard else 60,
            'p50': min(60, math.log(2) / hazard) if hazard else 60,
            'p90': min(60, math.log(10) / hazard) if hazard else 60}


def old_rate(v1, dock, need, now):
    share = v1['ebike_share'] if need == 'ebike' else 1
    return rate(v1, NEEDS[need][1], dock.short_name, now) * share / 60


def tags_for(v2, dock, count, now, weather, system):
    trips = v2['profiles'].get(dock.short_name, {}).get('trips', 0)
    wx = weather.get(hour_key(advance(now, -120 if now.fold else -60)))
    return (system, 'sparse' if trips < 1000 else 'busy', f'inventory/{min(count, 2)}',
            'age/3m+' if dock.report_age_s(now) >= 180 else 'age/<3m',
            'rush' if now.hour in (7, 8, 9, 16, 17, 18) else 'off_peak',
            sky(wx[1], wx[2]) if wx else 'missing_weather', 'holiday' if holiday(now.date()) else 'ordinary')


def snapshots(timelines, stamp, places):
    history = SnapshotHistory()
    for lag in (900, 300, 0):
        docks = [r.dock(places.get(s, (s, 0.0, 0.0))) for s, line in timelines.items()
                 if (r := line.at(stamp - lag))]
        snapshot = history.update(stamp - lag, docks)
    return snapshot


def recommend(card, day, stamp, now, lines, candidates, need, v1, v2):
    options = []
    for travel, (dock, chances) in zip((5, 10, 15), candidates):
        line = lines[dock.short_name]
        start = line.label(stamp, need)
        arrived = line.label(stamp + travel * 60, need) if start.availability[travel] is not None else None
        actual = None
        failed = None
        if arrived:
            failed = int(arrived.wait != 0)
            if arrived.wait is not None or arrived.observed_min >= 60:
                actual = travel + (60 if arrived.wait is None else arrived.wait)
        when = advance(now, travel)
        hazard = old_rate(v1, dock, need, when)
        deployed, wait = (refill(m, dock.short_name, need, when, dock, travel)['expected'] for m in (v1, v2))
        costs = {}
        go = {}
        for name, minutes in zip(MODELS, (60, 1 / hazard if hazard else 60, deployed, wait, wait)):
            p = chances[name][travel]
            costs[name] = travel + (1 - p) * (minutes if minutes is not None else 60)
            go[name] = getattr(dock, NEEDS[need][0]) > 0 and round(p, 3) >= 0.9
        options.append((costs, actual, failed, go))
    card.recommend(day, options)


def evaluate(directory, start, end, until, models, weather, card=None, stride=120, limit=40):
    base, upgraded, places, systems = models
    calibration_rows = []
    stop = min(midnight(end) - 1, until)
    stamps = range(midnight(start), stop - 75 * 60 + 1, stride * 60)
    rows = reports(directory, (start - DAY).isoformat(), end.isoformat())
    for stamp, lines in windows(rows, stamps, stop):
        now = datetime.fromtimestamp(stamp, NEW_YORK)
        day = now.date().isoformat()
        v1, v2 = (conditioned(m, now, weather) for m in (base, upgraded))
        active = sorted(snapshots(lines, stamp, places), key=lambda d: d.short_name)
        if len(active) > limit:
            offset = (stamp // (stride * 60) * limit) % len(active)
            active = (active[offset:] + active[:offset])[:limit]
        groups = defaultdict(list)
        for dock in active:
            station = dock.short_name
            line = lines[station]
            system = systems.get(station, 'unknown')
            for need, (attribute, *_) in NEEDS.items():
                label = line.label(stamp, need)
                if not label:
                    continue
                count = getattr(dock, attribute)
                raw = availability(v2, dock, need, now, HORIZONS)
                if card is None:
                    calibration_rows.extend((need, h, count, raw[h], y) for h, y in label.availability.items())
                    continue
                chances = {'persistence': dict.fromkeys(HORIZONS, float(count > 0)),
                           'v1': incumbent(v1, dock, need, now),
                           'v1_deployed': availability(v1, dock, need, now, HORIZONS), 'v2': raw,
                           'calibrated': {h: calibration.calibrate(v2['calibration_fit'], need, h, count, p)
                                          for h, p in raw.items()}}
                tags = tags_for(v2, dock, count, now, weather, system)
                for h, y in label.availability.items():
                    if y is not None:
                        card.record(day, tags, need, h, y, {m: p[h] for m, p in chances.items()})
                if not count:
                    predicted = refill(v2, station, need, now, dock)
                    card.waits.append((day, label, {'persistence': constant_wait(0),
                                       'v1': constant_wait(old_rate(v1, dock, need, now)),
                                       'v1_deployed': refill(v1, station, need, now, dock),
                                       'v2': predicted, 'calibrated': predicted}))
                if station in places:
                    groups[system, need].append((dock, chances))
        for (_, need), group in groups.items():
            origin = group[(stamp // 3600) % len(group)][0]
            ordered = sorted(group, key=lambda x: distance_m(origin.lat, origin.lng, x[0].lat, x[0].lng))
            nearby = [item for item in ordered if distance_m(origin.lat, origin.lng, item[0].lat, item[0].lng) < 1500]
            recommend(card, day, stamp, now, lines, nearby, need, v1, v2)
    return calibration_rows


def trip_scores(con, models, start, end, weather):
    actual = dict(con.execute('''SELECT date_trunc('hour', started_at), count(*) FROM trips
        WHERE started_at >= ? AND started_at < ? AND ride_id IS NOT NULL GROUP BY 1''', [start, end]).fetchall())
    output = {}
    for name, artifact in zip(('v1', 'v2'), models):
        predicted = []
        totals = [sum(column) for column in zip(*artifact['stations'].values())]
        pooled = {**artifact, 'stations': {'all': totals}}
        if 'profiles' in artifact:
            pooled['profiles'] = {'all': {'stations': [sum(column) for column in zip(
                *(p['stations'] for p in artifact['profiles'].values()))]}}
        for stamp in range(midnight(start), midnight(end), 3600):
            when = datetime.fromtimestamp(stamp, NEW_YORK)
            local = when.replace(tzinfo=None)
            if when.fold:
                continue
            estimate = rate(conditioned(pooled, when, weather), 'stations', 'all', when, hourly_mean=True)
            predicted.append((when.date(), estimate, actual.get(local, 0)))
        cal = [(p, y) for day, p, y in predicted if day < start + WEEK]
        holdout = [(p, y) for day, p, y in predicted if day >= start + WEEK]
        scale = sum(y for _, y in cal) / max(1, sum(p for p, _ in cal))
        output[name] = {'calibration_scale': scale, 'hours': len(holdout),
                        'mae': sum(abs(y - p) for p, y in holdout) / len(holdout),
                        'scaled_mae': sum(abs(y - scale * p) for p, y in holdout) / len(holdout)}
    return output


def run(con, directory=None, lag=30, stride=120, limit=40, folds=2, artifact_out=None):
    if directory:
        files = sorted(directory.glob('status-????-??-??.csv.gz'))
        if not files:
            raise ValueError('No recorder files')
        first, last = (date.fromisoformat(p.name[7:17]) for p in (files[0], files[-1]))
        until = max(r.recorded_at for r in reports(directory, last.isoformat()))
    else:
        first, last = con.execute('SELECT min(started_at)::DATE, max(started_at)::DATE FROM trips').fetchone()
    card = Scorecard()
    results = []
    for i in reversed(range(folds)):
        end = last + DAY - i * WEEK
        cal_start = end - 2 * WEEK
        if cal_start - WEEK < first:
            continue
        capacities = {}
        if directory:
            for row in reports(directory, (cal_start - WEEK).isoformat(), (cal_start - DAY).isoformat()):
                if row.recorded_at < midnight(cal_start) and row.bikes + row.docks:
                    capacities[row.station_id] = max(capacities.get(row.station_id, 0), row.bikes + row.docks)
        window = training_window(cal_start, lag)
        models = train(con, window, capacities)
        weather = weather_at(con, cal_start, end)
        result = {'train': window, 'calibration_start': str(cal_start), 'test_start': str(cal_start + WEEK),
                  'end_exclusive': str(end), 'digest': models[1]['source_digest'],
                  'trips': trip_scores(con, models, cal_start, end, weather)}
        if directory:
            guard = cal_start + 5 * DAY
            rows = evaluate(directory, cal_start, guard, until, models, weather, None, stride, limit)
            validation = evaluate(directory, guard, cal_start + WEEK, until, models, weather, None, stride, limit)
            models[1]['calibration_fit'] = calibration.fit(rows, validation=validation)
            result['calibration_groups'] = len(models[1]['calibration_fit'])
            evaluate(directory, cal_start + WEEK, end, until, models, weather, card, stride, limit)
        results.append(result)
    if not results:
        raise ValueError('Need at least three weeks for temporal splits')
    report = {'folds': results, **(card.report() if directory else {})}
    if artifact_out:
        trained = models[1]
        trained['calibration'] = trained.pop('calibration_fit')
        trained['eval_summary'] = {'folds': results, 'models': report['models']}
        model.write_json(artifact_out, trained)
    return report


def main():
    import duckdb

    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--synthetic-benchmark', action='store_true')
    source.add_argument('--db', type=Path)
    parser.add_argument('--recorder-dir', type=Path)
    parser.add_argument('--artifact-out', type=Path)
    parser.add_argument('--archive-lag-days', type=int, default=30)
    parser.add_argument('--stride-min', type=int, default=120)
    parser.add_argument('--stations', type=int, default=40)
    parser.add_argument('--folds', type=int, default=2)
    args = parser.parse_args()
    if args.artifact_out and (not args.db or not args.recorder_dir or args.artifact_out.exists()):
        parser.error('A new artifact path requires both --db and --recorder-dir')
    if args.archive_lag_days < 0 or min(args.stride_min, args.stations, args.folds) < 1:
        parser.error('Invalid split or sampling parameters')
    with tempfile.TemporaryDirectory() as temp, duckdb.connect(
            str(args.db) if args.db else ':memory:', read_only=bool(args.db),
            config={'threads': 2, 'memory_limit': '1GB'}) as con:
        directory = args.recorder_dir
        if args.synthetic_benchmark:
            from .synthetic import generate

            directory = Path(temp)
            generate(con, directory)
        result = run(con, directory, args.archive_lag_days, args.stride_min, args.stations, args.folds, args.artifact_out)
        print(json.dumps(result, sort_keys=True, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
