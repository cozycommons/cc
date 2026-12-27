from datetime import date, datetime
import csv
import gzip
import json

import duckdb
import pytest

from bikes.backtest import conditioned, run, training_window
from bikes.features import NEW_YORK
from bikes.metrics import availability_scores, censor_survival, paired, summarize, wait_scores
from bikes.recorder import COLUMNS
from bikes.status_history import Label, Report, Timeline, reports, windows


def row(t, bikes=0, lag=0, open_now=True):
    return Report(t, t - lag, 'a', bikes, bikes, 4 - bikes, open_now, True)


def test_point_in_time_and_gaps():
    rows = [row(1000), row(1010, 3, 10), row(1320, 2, 120), row(1360), row(3000, 1)]
    line = Timeline(rows, 5000)
    assert line.at(999) is None and line.at(1319).bikes == 0
    label = line.label(1000, 'ebike')
    assert label.availability[5] == 0 and label.passage(5) == 0
    assert label.availability[10] == 0 and label.passage(10) == 1
    assert label.wait == pytest.approx(320 / 60)
    assert label.availability[30] is None and line.at(2400) is None
    gap = line.label(1360, 'bike')
    assert gap.censor == 'gap' and gap.passage(15) == 0 and gap.passage(16) is None
    assert line.label(2400, 'bike') is None


def test_repeated_hour_weather_requires_both_hours_to_finish():
    now = datetime(2026, 11, 1, 1, 30, fold=1, tzinfo=NEW_YORK)
    model = {'weather': {'by_sky': {'rain': 0.5}, 'by_sky_heat': {}}}
    weather = {'2026-11-01T01': (12, 1, 0, 0)}
    assert conditioned(model, now, weather) is model
    assert conditioned(model, now.replace(hour=2, fold=0), weather)['live_factors']['2026-11-01T02'] == 0.5


def test_closure_and_truncation():
    line = Timeline([row(1000), row(1300, 1, open_now=False), row(1600, 1)], 1800)
    assert line.label(1000, 'bike').censor == 'closure'
    assert line.label(1000, 'bike').availability[5] is None
    assert line.label(1300, 'bike') is None
    assert line.label(1000, 'dock').availability[5] == 1
    short = Timeline([row(1000)], 1120).label(1000, 'bike')
    assert short.censor == 'truncated' and short.wait is None and short.observed_min == 2


def test_recorder_dst_and_churn(tmp_path):
    t = int(datetime(2026, 11, 1, 1, 55, tzinfo=NEW_YORK).timestamp())
    with gzip.open(tmp_path / 'status-2026-11-01.csv.gz', 'wt', newline='') as stream:
        writer = csv.writer(stream)
        writer.writerow(COLUMNS)
        writer.writerows([[t, t, 'a', 0, 0, 4, 1, 1], [t + 300, t + 290, 'a', 1, 0, 3, 1, 1],
                          [t + 600, t + 590, 'b', 1, 0, 3, 1, 1]])
    (_, lines), = windows(reports(tmp_path), [t], t + 600)
    assert datetime.fromtimestamp(t + 300, NEW_YORK).fold == 1
    assert lines['a'].label(t, 'bike').wait == 5 and lines['b'].at(t) is None


def test_scores_include_right_censoring_and_ties():
    assert training_window(date(2026, 7, 1), 30) == list(range(202506, 202513)) + list(range(202601, 202606))
    labels = [Label({}, None, 5, 'gap'), Label({}, 10, 60, None), Label({}, None, 60, None)]
    survival = censor_survival(labels)
    assert survival[10] == pytest.approx(2 / 3)
    pred = {'restricted': 30, 'p50': 20, 'p90': None, 'cdf': [0] * 61}
    metrics = summarize(wait_scores([(label, pred) for label in labels], survival))
    assert metrics['mae'] == 25 and metrics['observed_10'] == 0.5
    scores = availability_scores([(0.5, 0), (0.5, 1)])
    assert scores['brier'] == 0.25 and scores['failure_pr_auc'] == 0.5
    assert paired({}) == {}


def test_temporal_backtest_reproducible_and_future_trips_excluded(tmp_path):
    for day in range(1, 22):
        t = int(datetime(2026, 7, day, tzinfo=NEW_YORK).timestamp())
        with gzip.open(tmp_path / f'status-2026-07-{day:02d}.csv.gz', 'wt', newline='') as stream:
            writer = csv.writer(stream)
            writer.writerow(COLUMNS)
            for i in range(16):
                writer.writerow([t + i * 300, t + i * 300, 'a', i % 2, 0, 3, 1, 1])
    with duckdb.connect(config={'threads': 2}) as con:
        con.execute("""CREATE TABLE trips AS SELECT 'r' AS ride_id, 'nyc' AS system, 2026 AS year, 5 AS month,
            TIMESTAMP '2026-05-01 00:00' AS started_at, started_at + INTERVAL 3 MINUTE AS ended_at,
            'a' AS start_station_id, 'a' AS start_station_name, 'a' AS end_station_id,
            40.74 AS start_lat, -73.98 AS start_lng, 40.75 AS end_lat, -73.97 AS end_lng,
            'classic_bike' AS rideable_type""")
        con.execute('CREATE TABLE weather (hour TIMESTAMP, station VARCHAR, source VARCHAR, temp_c DOUBLE, '
                    'precip_mm DOUBLE, snowing BOOLEAN, snow_cm DOUBLE)')
        artifact = tmp_path / 'calibrated.json'
        result = run(con, tmp_path, stride=1440, folds=1, artifact_out=artifact)
        saved = json.loads(artifact.read_text())
        assert saved['eval_summary']['models'] == result['models']
        assert 'calibration' in saved and 'calibration_fit' not in saved
        assert result['days'] == 7 and result['waits'] == 14
        assert result == run(con, tmp_path, stride=1440, folds=1)
        con.execute("INSERT INTO trips SELECT * REPLACE (7 AS month, TIMESTAMP '2026-07-17' AS started_at) FROM trips")
        updated = run(con, tmp_path, stride=1440, folds=1)
        assert result['folds'][0]['digest'] == updated['folds'][0]['digest']
        assert result['models'] == updated['models']
        # Today's code serves a v1 artifact exactly as v1 did.
        old, deployed = (result['models'][name]['overall'] for name in ('v1', 'v1_deployed'))
        assert deployed['n'] > 0
        for score in ('brier', 'log_loss', 'ece'):
            assert deployed[score] == pytest.approx(old[score], abs=1e-6)
        json.dumps(result, allow_nan=False)
