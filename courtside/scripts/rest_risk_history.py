"""Offline import of saved parquet into the display-only rest-risk history table. No network."""
import argparse
from collections import defaultdict
import csv
from datetime import date, timedelta
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside.rest_risk_model import name_key
from courtside.forecast_model import ACTIVE_PLAY, DTD_PLAY


def query(sql):
    result = subprocess.run(['duckdb', '-no-agent', '-csv', '-c', sql], check=True, capture_output=True, text=True)
    return list(csv.DictReader(io.StringIO(result.stdout)))


def build(root):
    path = str(root).replace("'", "''")
    boxes = query(f"SELECT DISTINCT season,game_date,team_id,athlete_id,athlete_display_name,coalesce(minutes,0) AS minutes FROM read_parquet('{path}/player_box_202[2345]@*.parquet') WHERE season_type=2 ORDER BY season,game_date")
    ages = {(int(r['season']), name_key(r['player_name'])): float(r['age']) for r in query(f"SELECT season,player_name,max(age) age FROM read_parquet('{path}/player_stats_advanced_202[2345]@*.parquet') GROUP BY ALL") if r['age']}
    # Official reports use NBA IDs, boxes ESPN IDs. Join normalized, unambiguous names instead.
    reports = query(f"""SELECT DISTINCT cast(game_date as varchar) AS day, report_player_name AS name,
        current_status AS status,reason,cast(report_datetime as varchar) AS stamp
        FROM read_parquet('{path}/injury_report_202[234567]@*.parquet')
        WHERE report_player_name IS NOT NULL ORDER BY stamp""")
    feed = defaultdict(list)
    for r in reports:
        feed[name_key(r['name'])].append(r)
    teams, players = defaultdict(set), defaultdict(dict)
    names = {}
    for b in boxes:
        s, team, pid = int(b['season']), int(b['team_id']), int(b['athlete_id'])
        teams[s, team].add(b['game_date'])
        players[s, team, pid][b['game_date']] = float(b['minutes'])
        names[pid] = b['athlete_display_name']
    rows, absence, reproduction = [], defaultdict(lambda: [0, 0]), defaultdict(lambda: [0, 0])
    for (s, team, pid), games in players.items():
        after = sorted(d for d in teams[s, team] if d > max(games))
        end = after[0] if after else max(games)
        days = sorted(d for d in teams[s, team] if min(games) <= d <= end)
        mean = sum(m for m in games.values() if m > 0)/max(1, sum(m > 0 for m in games.values()))
        played_minutes, misses, returned = [], 0, None
        key = name_key(names[pid])
        rf = feed[key]
        j, rest_dates, latest = 0, [], None
        for i, day in enumerate(days):
            dt = date.fromisoformat(day)
            # Reports strictly before midnight of game day, never the post-tip final report.
            while j < len(rf) and rf[j]['stamp'][:10] < day:
                latest = rf[j]
                if any(word in latest['reason'].lower() for word in ('rest', 'injury management')):
                    rest_dates.append(date.fromisoformat(latest['stamp'][:10]))
                j += 1
            mins = games.get(day, 0)
            if mean >= 20 and day <= max(games):
                absence[s][0] += 1
                absence[s][1] += int(mins == 0)
            prev = days[i-1] if i else None
            second = (dt-timedelta(days=1)).isoformat() in teams[s, team]
            first = (dt+timedelta(days=1)).isoformat() in teams[s, team]
            night = 'second' if second else 'first' if first else 'other'
            if second and games.get(prev, 0) >= 28:
                for group in (str(s), names[pid]):
                    reproduction[group][0] += 1
                    reproduction[group][1] += int(mins == 0)
            if mins > 0 and misses >= 3:
                # The return itself is not knowable before tip; activate on subsequent games.
                new_return = dt
            else:
                new_return = None
            role_min = sum(played_minutes[-5:])/len(played_minutes[-5:]) if played_minutes else None
            age = ages.get((s, key))
            terms = []
            if latest and latest['day'] == day and latest['status'] in ('Questionable', 'Doubtful'):
                terms.append('DAY_TO_DAY')
            if any(0 <= (dt-x).days <= 14 for x in rest_dates):
                terms.append('Rest')
            if returned and (dt-returned).days <= 7:
                terms.append('returned_7d')
            # Rest panel is conditional on playing the preceding team game, as in v1.
            if prev and games.get(prev, 0) > 0:
                rows.append(dict(pid=pid,name=names[pid],season=s,day=day,night=night,played=int(mins>0),
                    cell=['unknown' if age is None else 'under 30' if age<30 else '30-31' if age<32 else '32+',
                          'unknown' if role_min is None else '<20' if role_min<20 else '20-30' if role_min<30 else '30+'],
                    terms=terms,missing_history=[] if rf else ['DAY_TO_DAY','Rest'],live=0. if latest and latest['day']==day and latest['status']=='Out' else DTD_PLAY if 'DAY_TO_DAY' in terms else ACTIVE_PLAY))
            if mins > 0:
                played_minutes.append(mins)
                misses = 0
                if new_return:
                    returned = new_return
            else:
                misses += 1
    return rows, {s: dict(n=n,sat=sat,rate=sat/n) for s,(n,sat) in absence.items()}, {k:dict(n=n,sat=sat,rate=sat/n) for k,(n,sat) in reproduction.items()}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source',type=Path,required=True)
    p.add_argument('--db',type=Path,required=True,help='destination SQLite copy, never the production database')
    a=p.parse_args()
    if a.db.resolve() == (Path.home()/'.local/share/courtside/courtside.sqlite3').resolve():
        p.error('use a backup copy; production import is a separate owner operation')
    rows,absence,reproduction=build(a.source)
    with sqlite3.connect(a.db) as db:
        db.execute('CREATE TABLE IF NOT EXISTS rest_risk_history (season INTEGER, payload TEXT)')
        db.execute('DELETE FROM rest_risk_history')
        db.executemany('INSERT INTO rest_risk_history VALUES (?,?)',[(r['season'],json.dumps(r)) for r in rows])
        db.execute('CREATE TABLE IF NOT EXISTS rest_risk_history_summary (payload TEXT)')
        db.execute('DELETE FROM rest_risk_history_summary')
        db.execute('INSERT INTO rest_risk_history_summary VALUES (?)',(json.dumps(dict(absence=absence,reproduction=reproduction)),))
    print(json.dumps(dict(rows=len(rows),absence=absence,reproduction={k:v for k,v in reproduction.items() if k in ('2022','2023','2024','2025','Zion Williamson','Kawhi Leonard','Joel Embiid','Damian Lillard','Kevin Durant','Dejounte Murray','Bam Adebayo','OG Anunoby')}),indent=2))

if __name__=='__main__':
    main()
