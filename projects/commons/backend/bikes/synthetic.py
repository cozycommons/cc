import csv
import gzip
import json
import math
import random
from datetime import date, datetime, time, timedelta

from .features import NEW_YORK, calendar_group
from .recorder import COLUMNS


def generate(con, directory, seed=792):
    rng = random.Random(seed)
    start = date(2025, 4, 1)
    first = date(2026, 6, 14)
    end = first + timedelta(days=28)
    con.execute('CREATE TABLE weather (hour TIMESTAMP, station VARCHAR, source VARCHAR, temp_c DOUBLE, '
                'precip_mm DOUBLE, snowing BOOLEAN, snow_cm DOUBLE, rush INTEGER)')
    hours = {}
    for h in range((end - start).days * 24):
        hour = datetime.combine(start, time()) + timedelta(hours=h)
        day = hour.date().toordinal()
        temp = 13 - 13 * math.cos((hour.timetuple().tm_yday - 20) / 58)
        rain = (4.0 if day % 4 == 0 else 0.8) if (day + hour.hour // 4) % 5 == 0 else 0.0
        rush = 1 if 7 <= hour.hour <= 9 else -1 if 16 <= hour.hour <= 18 else 0
        hours[hour] = (hour, 'NYC', 'obs', temp, rain, rain > 0 and temp < 0, 0.0,
                       rush if calendar_group(hour.date()) != 2 else 0)
    con.execute('''INSERT INTO weather SELECT unnest(?::JSON::TIMESTAMP[]), unnest(?::JSON::VARCHAR[]),
                unnest(?::JSON::VARCHAR[]), unnest(?::JSON::DOUBLE[]), unnest(?::JSON::DOUBLE[]),
                unnest(?::JSON::BOOLEAN[]), unnest(?::JSON::DOUBLE[]), unnest(?::JSON::INTEGER[])''',
                [json.dumps(column, default=str) for column in zip(*hours.values())])
    con.execute("""CREATE TABLE sites AS
        SELECT i, if(i < 5, 'nyc', 'jc') AS system, 's' || i AS id,
               40.73 + 0.002 * (i % 5) AS lat, if(i < 5, -73.99, -74.05) AS lng,
               8 + 2 * (i % 4) AS capacity FROM range(10) t(i)""")
    con.execute("""CREATE TABLE trips AS
        WITH demand AS (
          SELECT w.hour AS ts, s.*,
            if(hour(ts) < 6, 0.45, if(rush * if(i%2=0,1,-1) > 0, 15, 5))
               * if(precip_mm > 0, 0.42, 1) * if(temp_c < 5, 0.7, 1)
               * if(i%5=4, 0.25, 1) AS intensity
          FROM weather w CROSS JOIN sites s
          WHERE i%5 <> 4 OR ts >= TIMESTAMP '2026-04-28'
        ), rides AS (
          SELECT d.*, hash(ts, i, k) AS r FROM demand d CROSS JOIN range(24) t(k)
          WHERE hash(ts, i, k) % 24000 < intensity * 1000
        )
        SELECT r::VARCHAR AS ride_id, ts + to_minutes((hash(r) % 60)::INTEGER) AS started_at,
               started_at + INTERVAL 3 MINUTE AS ended_at,
               a.id AS start_station_id, a.id AS start_station_name, b.id AS end_station_id,
               a.lat AS start_lat, a.lng AS start_lng, b.lat AS end_lat, b.lng AS end_lng,
               a.system, year(ts) AS year, month(ts) AS month,
               if(hash(r, 1) % 100 < 35 + a.i%4*14, 'electric_bike', 'classic_bike') AS rideable_type
        FROM rides a JOIN sites b ON b.i = CASE WHEN a.i%5=4 THEN a.i-1
          WHEN hash(r, 2)%20=0 AND ts >= TIMESTAMP '2026-04-28' THEN a.i-a.i%5+4
          ELSE a.i-a.i%5+((a.i%5+1)%4) END""")
    sites = con.execute('SELECT i, id, capacity FROM sites ORDER BY i').fetchall()
    stock = [capacity // 2 for _, _, capacity in sites]
    electric = [n // 2 for n in stock]
    for d in range(28):
        day = first + timedelta(days=d)
        with gzip.open(directory / f'status-{day}.csv.gz', 'wt', newline='') as stream:
            writer = csv.writer(stream)
            writer.writerow(COLUMNS)
            for minute in range(0, 1440, 2):
                now = datetime.combine(day, time()) + timedelta(minutes=minute)
                stamp = int(now.replace(tzinfo=NEW_YORK).timestamp())
                _, _, _, _, rain, _, _, rush = hours[now.replace(minute=0)]
                for i, name, capacity in sites:
                    scale = (0.1 if now.hour < 6 else 1) * (0.42 if rain else 1) * (0.25 if i % 5 == 4 else 1)
                    flow = rush * (-1 if i % 2 else 1)
                    mix = (35 + i % 4 * 14) / 100
                    if rng.random() < scale * (5 + 10 * (flow > 0)) / 30 and stock[i]:
                        electric[i] -= int(electric[i] > 0 and (stock[i] == electric[i] or rng.random() < mix))
                        stock[i] -= 1
                    if rng.random() < scale * (5 + 10 * (flow < 0)) / 30 and stock[i] < capacity:
                        stock[i] += 1
                        electric[i] += int(rng.random() < mix)
                    if minute in (380, 806, 1190) and stock[i] in (0, capacity) and rng.random() < 0.7:
                        stock[i] = capacity // 2
                        electric[i] = int(stock[i] * mix)
                    if i == 9 and d % 5 == 0 and 480 <= minute <= 540:
                        continue
                    open_now = int(not (i == 2 and d % 6 == 0 and 960 <= minute <= 1000))
                    age = rng.randint(10, 90) + (210 if i == 6 else 0)
                    writer.writerow([stamp, stamp - age, name, stock[i], electric[i], capacity - stock[i],
                                     open_now, open_now])
