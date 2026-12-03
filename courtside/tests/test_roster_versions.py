from datetime import datetime,timezone,timedelta
from copy import deepcopy
from courtside import roster_versions,trades,season,simulation
from courtside.storage import SQLiteStore

NOW=datetime(2026,10,29,12,tzinfo=timezone.utc)
ACCOUNT={'id':'fixture','season':2027,'swid':'owner','espn_s2':'fake','league_id':1}
def payload(pid=1,slot=0):return {'teams':[{'id':3,'roster':{'entries':[{'playerId':pid,'lineupSlotId':slot,'playerPoolEntry':{'player':{'id':pid}}}]}}]}

def test_roster_change_invalidates_reports_but_slot_moves_do_not(tmp_path,monkeypatch):
 monkeypatch.setenv('COURTSIDE_DATA_DIR',str(tmp_path))
 store=SQLiteStore();store.save_account(ACCOUNT)
 try:
  version=roster_versions.observe(store,ACCOUNT,payload(),NOW)
  assert roster_versions.observe(store,ACCOUNT,payload(slot=12),NOW)==version
  store.set_preference('trades:fixture:2027',{'version':trades.VERSION,'generated_at':NOW.isoformat(),'roster_version':version,'trades':[{'give':[{'id':1}]}],'player_lenses':[{'id':1,'team_id':3}]})
  store.set_preference('season:fixture',{'captured_at':NOW.isoformat(),'season':2027,'roster_version':version,'modes':{}})
  assert not trades.report(store,now=NOW)['stale']
  roster_versions.observe(store,ACCOUNT,payload(2),NOW+timedelta(seconds=1))
  report=trades.report(store,now=NOW)
  assert report['stale'] and report['roster_changed'] and not report['trades'] and not report['player_lenses']
  assert season.report(store,now=NOW)['roster_changed']
  # A slow old analysis cannot overwrite the newer membership observation.
  roster_versions.observe(store,ACCOUNT,payload(),NOW)
  assert roster_versions.current(store,'fixture',2027)['teams']['3']==[2]
 finally:store.close()

def test_counting_starters_exclude_frozen_bench_and_label_substitution():
 report={'benchmarks':{'2026-10-28':{'players':[[{'id':1,'expected':20},{'id':2,'expected':50}],[]]}},'performance':[{'date':'2026-10-28','state':'final','actual':[60,0],'games':[2,0],'average':[50,0],'baseline':[70,0],'players':[[{'id':1,'expected':99},{'id':3,'expected':30}],[]]}]}
 original=deepcopy(report)
 simulation.reconcile_expectations(report)
 day=report['performance'][0]
 assert day['counting_expected']==[50,0]
 assert day['baseline'] is None
 assert day['expectation_coverage'][0]=={'counting':2,'frozen':1,'missing_frozen':[3],'substitutions':[3]}
 assert day['delta']==[10,0]
 assert report['benchmarks']==original['benchmarks']


def test_unknown_empty_side_and_unrelated_days_do_not_invent_frozen_totals():
 report={'performance':[{'date':'2026-10-28','state':'final','actual':[10,None],'average':[None,None],'games':[0,0],'players':[[],[]]}], 'league':[{'player_benchmarks':{'2026-10-29':[[],[]]},'history':[{'date':'2026-10-28','expected':[247.3,209.2],'players':[[{'id':1,'expected':999}],[{'id':2,'expected':888}]]}]}]}
 simulation.reconcile_expectations(report)
 assert report['performance'][0]['counting_expected']==[None,None]
 assert report['performance'][0]['baseline'] is None
 assert report['league'][0]['history'][0]['expected']==[247.3,209.2]
