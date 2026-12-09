"""Collect only historic boxes/ages through the existing shared Dataverse budget.

Never opens the app database. Uses the production read gateway ledger even when
COURTSIDE_DATA_DIR is a scratch directory, so research cannot reset the budget.
Files are create-only in the existing research store. No stats.nba.com calls.
"""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import sys
from zoneinfo import ZoneInfo
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from espn.reads import LIMITS, DAILY_BUDGET, HOST_POLICIES
from espn.read_gateway import ReadGateway, GatewayError
from nbastats.dataverse import BASE, write_new


def collect(root, output):
    gateway = ReadGateway(root/'espn-reads', limits=LIMITS, daily_budget=DAILY_BUDGET,
        critical_reserve=200, host_policies=HOST_POLICIES,
        day_key=lambda ts: datetime.fromtimestamp(ts, ZoneInfo('America/Los_Angeles')).date().isoformat())
    result = dict(initial_budget=gateway.stats()['hosts']['dataverse'], files=[], failures=[])
    directory = root/'nba-stats/dataverse'
    for dataset, tag in [('player_box','espn_nba_player_boxscores'),('player_stats_advanced','nba_stats_leaguedash')]:
        # Walk back until source coverage or the shared budget stops collection.
        for year in range(2026, 1945, -1):
            paths = sorted(directory.glob(f'{dataset}_{year}@*.parquet'))
            url = f'{BASE}{tag}/{dataset}_{year}.parquet'
            try:
                if not paths:
                    body = gateway.get(url, headers={'Accept':'*/*'}, host='dataverse',
                        endpoint='dataverse', timeout=60, ttl=0, decode=lambda raw:raw, result_type='bytes')
                    if body[:4]!=b'PAR1' or body[-4:]!=b'PAR1':raise ValueError('not parquet')
                    path = directory/f'{dataset}_{year}@study-2026-11-12.parquet'
                    write_new(path,body)
                    paths = [path]
                path=paths[-1]
                result['files'].append(dict(dataset=dataset,season=year,file=path.name,
                    url=url,sha256=hashlib.sha256(path.read_bytes()).hexdigest(),bytes=path.stat().st_size))
            except GatewayError as error:
                result['failures'].append(dict(dataset=dataset,season=year,error=str(error)))
                break
    result['final_budget']=gateway.stats()['hosts']['dataverse']
    output.write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(dict(files=len(result['files']),failures=result['failures'],budget=result['final_budget'])))


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root',type=Path,default=Path.home()/'.local/share/courtside')
    p.add_argument('--output',type=Path,required=True)
    a=p.parse_args()
    collect(a.root,a.output)
