import io
import json
from datetime import datetime,timedelta,timezone
from pathlib import Path
from types import SimpleNamespace
import plistlib
import pytest
from courtside import jobs,roster_refresh
from courtside.storage import SQLiteStore

NOW=datetime(2026,10,30,12,tzinfo=timezone.utc)
@pytest.fixture
def store(tmp_path,monkeypatch):
 monkeypatch.setenv('COURTSIDE_DATA_DIR',str(tmp_path))
 db=SQLiteStore();db.save_account({'id':'test','season':2027,'league_id':1,'swid':'fake','espn_s2':'fake'})
 yield db
 db.close()

def test_manual_allowlist_origin_and_cooldown(store,monkeypatch):
 held=[];calls=[]
 monkeypatch.setattr(jobs,'runner',lambda name:calls.append(name))
 assert jobs.same_origin('http://127.0.0.1:4178','127.0.0.1:4178')
 assert not jobs.same_origin('http://evil.test','127.0.0.1:4178')
 assert not jobs.same_origin('http://evil.test','evil.test')
 assert jobs.same_origin('https://courtside.example.ts.net:8444','courtside.example.ts.net:8444')
 assert jobs.same_origin('http://mini','mini')
 assert not jobs.same_origin('http://@mini','@mini')
 assert not jobs.same_origin('https://courtside.example.ts.net:8444','courtside.example.ts.net')
 for name in jobs.LAUNCH_JOBS:
  assert jobs.submit(store,name,now=NOW,start=held.append)[0]==400
 assert jobs.submit(store,'radar',now=NOW,start=held.append)[0]==202
 assert jobs.submit(store,'radar',now=NOW+timedelta(seconds=1),start=held.append)[0]==409
 held.pop()()
 assert calls==['radar']
 assert jobs.submit(store,'radar',now=NOW+timedelta(seconds=100),start=held.append)[0]==409
 assert jobs.submit(store,'radar',now=NOW+timedelta(seconds=121),start=held.append)[0]==202
 held.pop()()

def test_manual_capacity_and_crash_lease_are_bounded(store,monkeypatch):
 held=[];monkeypatch.setattr(jobs,'runner',lambda name:None)
 assert jobs.submit(store,'radar',now=NOW,start=held.append)[0]==202
 assert jobs.submit(store,'simulation',now=NOW,start=held.append)[0]==202
 assert jobs.submit(store,'breakouts',now=NOW,start=held.append)[0]==429
 while held:held.pop()()
 # A persisted lease survives a process loss and prevents immediate replay.
 store.set_preference('job_request:lab',{'lease_until':(NOW+timedelta(seconds=100)).isoformat()})
 assert jobs.submit(store,'lab',now=NOW,start=held.append)[0]==409

def test_journal_success_failure_skip_and_next_wake(store,monkeypatch):
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW)
 @jobs.tracked('radar')
 def success():return {'as_of':NOW.isoformat()}
 success();jobs.next_run('radar',300)
 assert store.get_preference('job:radar')['result']=='Done'
 assert store.get_preference('job:radar')['next_run']==(NOW+timedelta(seconds=300)).isoformat()
 @jobs.tracked('radar')
 def failure():raise ValueError('Decoded response exceeds size limit at https://lm-api.espn.com/x?SWID={0123ABCD-0123-ABCD-0123-0123456789AB} espn_s2=AEBsecretcookie Cookie: s2=abc '+'A'*60)
 with pytest.raises(ValueError):failure()
 saved=store.get_preference('job:radar')
 assert saved['result']=='Failed' and saved['reason'].startswith('ValueError: Decoded response exceeds size limit at <url>')
 assert not any(s in json.dumps(saved) for s in ('espn.com','0123ABCD','AEBsecret','s2=abc','A'*40)), saved['reason']
 @jobs.tracked('radar')
 def skip():return None
 skip();assert store.get_preference('job:radar')=={**store.get_preference('job:radar'),'result':'Skipped','reason':'No capture produced'}

def test_throttled_skip_and_saved_capture_error_are_named(store,monkeypatch):
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW)
 aid,year=store.db.execute('SELECT id,season FROM accounts').fetchone()
 store.set_preference(f'season_status:{aid}:{year}',{'last_attempt':(NOW-timedelta(hours=2)).isoformat()})
 @jobs.tracked('season')
 def throttled():return None
 throttled();assert store.get_preference('job:season')['reason']=='throttled'
 store.set_preference(f'trades_status:{aid}:{year}',{'last_attempt':NOW.isoformat(),'error':'Trade refresh failed. Retained trades are stale.'})
 @jobs.tracked('trades')
 def broken():return None
 broken();saved=store.get_preference('job:trades')
 assert saved['result']=='Failed' and saved['reason']=='Trade refresh failed. Retained trades are stale.'

def test_jobs_exposes_all_workers_and_existing_roster_queue_without_credentials(store):
 account={'id':'test','season':2027}
 roster_refresh.schedule(store,account,'roster-v2',NOW)
 report=jobs.report(store,now=NOW,launch=lambda name,now:{'name':name,'kind':'launchd','read_only':False})
 assert {j['name'] for j in report['jobs']}==set(jobs.READ_JOBS+jobs.LAUNCH_JOBS)
 assert report['roster_event']['jobs']['trades']['pending']
 assert report['roster_event']['jobs']['season']['pending']
 assert all(j.get('event_pending') for j in report['jobs'] if j['name'] in ('season','trades'))
 assert report['roster_event']['cooldown_seconds']==120
 assert all(not j['read_only'] for j in report['jobs'] if j['kind']=='launchd')
 assert 'espn_s2' not in json.dumps(report) and 'cookies' not in json.dumps(report)

def test_launchd_reads_only_schedule_and_exit_metadata(tmp_path):
 label='local.fantasy-lab-nightly-report'
 log=tmp_path/'nightly.log';log.write_text('private output must not be returned')
 (tmp_path/f'{label}.plist').write_bytes(plistlib.dumps({'Label':label,'StartCalendarInterval':[{'Hour':19,'Minute':45}],'StandardOutPath':str(log),'EnvironmentVariables':{'SECRET':'never expose'}}))
 inspect=lambda _:SimpleNamespace(returncode=0,stdout='state = not running\nlast exit code = 0\nSECRET = never expose')
 result=jobs.launch_status('nightly-report',NOW,agents=tmp_path,inspect=inspect)
 assert result['result']=='Done' and result['next_run']=='2026-10-30T19:45:00-07:00'
 assert result['last_run_basis'].startswith('Last log activity')
 assert 'SECRET' not in json.dumps(result) and 'private output' not in json.dumps(result)
 result=jobs.launch_status('nightly-report',NOW,agents=tmp_path,inspect=lambda _:SimpleNamespace(returncode=1,stdout=''))
 assert result['result']=='Unloaded' and result['next_run'] is None

def test_post_refresh_requires_same_origin_and_allowlisted_path(store,monkeypatch):
 from courtside.server import Handler
 def request(path,origin):
  h=Handler.__new__(Handler);h.path=path;h.headers={'Origin':origin,'Host':'127.0.0.1:4178','Content-Type':'application/json','Content-Length':'2'}
  h.rfile=io.BytesIO(b'{}');h.wfile=io.BytesIO();statuses=[]
  h.send_response=statuses.append;h.send_header=lambda *a:None;h.end_headers=lambda:None;h.send_error=lambda status,*a:statuses.append(status)
  h.do_POST();return statuses,h.wfile.getvalue()
 monkeypatch.setattr(jobs,'submit',lambda store,name:(202,{'state':'Queued','job':name}))
 assert request('/api/jobs/radar/run','http://evil.test')[0]==[403]
 assert request('/api/lineup','http://127.0.0.1:4178')[0]==[501]
 assert request('/api/jobs/auto-lineup/run','http://127.0.0.1:4178')[0]==[400]
 assert request('/api/jobs/radar/run','http://127.0.0.1:4178')[0]==[202]
 assert request('/api/jobs/refresh/run','http://127.0.0.1:4178')[0]==[202]
 assert request('/api/jobs/refresh/run','http://evil.test')[0]==[403]

@pytest.mark.parametrize('name',['trades','season'])
def test_manual_force_bypasses_age_gate_but_keeps_capture_lane(store,monkeypatch,name):
 import importlib
 module=importlib.import_module(f'courtside.{name}')
 store.set_preference(f'{name}_status:test:2027',{'last_attempt':NOW.isoformat()})
 captured=[]
 monkeypatch.setattr(module,'capture',lambda **kw:captured.append(kw) or {'captured_at':NOW.isoformat()})
 assert module.run_once(now=NOW) is None
 assert captured==[]
 assert module.run_once(now=NOW,force=True)['captured_at']==NOW.isoformat()
 assert len(captured)==1
 # Neither manual force nor journaling bypasses the existing shared expensive lane.
 assert roster_refresh._RUN_LOCK.acquire(blocking=False)
 try:assert module.run_once(now=NOW,force=True) is None
 finally:roster_refresh._RUN_LOCK.release()
 assert len(captured)==1


def test_swallowed_refresh_failure_is_not_reported_as_a_success(store,monkeypatch):
 from courtside import season
 def fail(**kwargs):raise ValueError('do not persist external detail')
 monkeypatch.setattr(season,'capture',fail)
 assert season.run_once(now=NOW,force=True) is None
 saved=store.get_preference('job:season')
 assert saved['result']=='Failed' and not saved['running']
 assert 'external detail' not in json.dumps(saved)


def test_manual_simulation_requests_force_backoff_recovery(monkeypatch):
 from courtside import simulation
 calls=[]
 monkeypatch.setattr(simulation,'run_once',lambda **kwargs:calls.append(kwargs))
 jobs.runner('simulation')
 assert calls==[{'force':True}]


def test_older_manual_completion_cannot_clear_a_new_request_lease(store,monkeypatch):
 held=[]
 def newer_request(name):
  store.set_preference('job_request:radar',{'token':'newer','lease_until':(NOW+timedelta(hours=1)).isoformat()})
 monkeypatch.setattr(jobs,'runner',newer_request)
 assert jobs.submit(store,'radar',now=NOW,start=held.append)[0]==202
 held.pop()()
 assert store.get_preference('job_request:radar')['lease_until']==(NOW+timedelta(hours=1)).isoformat()


def test_failed_telemetry_does_not_skip_capture_or_kill_worker_timer(monkeypatch,caplog):
 import sqlite3
 from courtside import simulation
 def unavailable():raise sqlite3.OperationalError('private SQLite detail')
 monkeypatch.setattr(jobs,'SQLiteStore',unavailable)
 captures=[]
 @jobs.tracked('simulation')
 def capture():captures.append(True);return {'ok':True}
 monkeypatch.setattr(simulation,'run_once',capture)
 monkeypatch.setattr(simulation,'jittered',lambda seconds:seconds)
 class StopTimer(Exception):pass
 def stop(seconds):raise StopTimer()
 monkeypatch.setattr(simulation.time,'sleep',stop)
 with pytest.raises(StopTimer):simulation.worker()
 assert captures==[True]
 assert 'OperationalError' in caplog.text and 'private SQLite detail' not in caplog.text
 assert jobs.capture_failed('simulation') is False


def test_malformed_launchd_plist_is_unverified_not_a_broken_jobs_page(tmp_path):
 (tmp_path/'local.fantasy-lab-watchdog.plist').write_bytes(b'<plist><dict>broken')
 assert jobs.launch_status('watchdog',NOW,agents=tmp_path)['result']=='Unverified'


def test_fresh_until_waits_for_the_scheduled_refresh():
    from datetime import datetime, timedelta, timezone
    from courtside.storage import SQLiteStore
    store = SQLiteStore(':memory:')
    captured = datetime(2026, 11, 3, 18, tzinfo=timezone.utc)
    assert jobs.fresh_until(store, 'radar', captured) == captured+timedelta(minutes=15)
    store.set_preference('job:radar', {'next_run': (captured+timedelta(hours=1)).isoformat()})
    assert jobs.fresh_until(store, 'radar', captured) == captured+timedelta(minutes=65)
    store.close()


@pytest.mark.parametrize('message',[
 "{'SWID': '01234567-89ab-cdef-0123-456789abcdef'}",
 'Authorization: Bearer short-secret',
 '{"espn_s2": "AEBshort"}',
 'request headers={"Cookie": "espn_s2=x; SWID={0123ABCD-0123-ABCD-0123-0123456789AB}"}',
 'failed GET https://lm-api-reads.fantasy.espn.com/apis/v3/games/fba?view=x',
])
def test_failure_reason_never_carries_credentials_or_urls(store,monkeypatch,message):
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW)
 @jobs.tracked('radar')
 def failure():raise RuntimeError(message)
 with pytest.raises(RuntimeError):failure()
 shown=json.dumps(jobs.report(store,now=NOW,launch=lambda name,now:{'name':name}))
 for secret in ('01234567-89ab','short-secret','AEBshort','0123ABCD','espn.com','Bearer'):
  assert secret not in shown


def test_hard_refresh_runs_radar_then_simulation_with_refreshed_reads(store,monkeypatch):
 from espn import reads
 seen=[]
 def step(name):
  seen.append((name,getattr(reads._refresh,'on',False),dict(store.get_preference('job:refresh'))['step']))
  @jobs.tracked(name)
  def capture():return {'as_of':NOW.isoformat()}
  capture()
 monkeypatch.setattr(jobs,'runner',lambda name:jobs.hard_refresh(sleep=pytest.fail) if name=='refresh' else step(name))
 result=jobs.runner('refresh')
 assert seen==[('radar',True,'radar'),('simulation',True,'simulation')]
 assert not getattr(reads._refresh,'on',False)
 assert result=={'steps':{'radar':'Done','simulation':'Done'},'error':None}
 saved=store.get_preference('job:refresh')
 assert saved['result']=='Done' and saved['step'] is None and saved['steps']=={'radar':'Done','simulation':'Done'}


def test_hard_refresh_waits_for_a_running_capture_and_names_missed_steps(store,monkeypatch):
 waits=[]
 def step(name):
  if name=='simulation':raise ValueError('boom')
  @jobs.tracked(name)
  def capture():return {'as_of':NOW.isoformat()}
  capture()
 monkeypatch.setattr(jobs,'runner',step)
 jobs._LOCKS['radar'].acquire()
 def sleep(seconds):
  waits.append(seconds);jobs._LOCKS['radar'].release()
 result=jobs.hard_refresh(sleep=sleep)
 assert waits==[1]
 assert result['steps']=={'radar':'Done','simulation':'Skipped'} and result['error']=='simulation skipped'
 assert store.get_preference('job:refresh')['result']=='Failed'


def test_hard_refresh_is_an_allowlisted_read_job_with_cooldown_and_budget_ceiling(store,monkeypatch):
 from espn import reads
 held=[];calls=[]
 monkeypatch.setattr(jobs,'runner',calls.append)
 assert 'refresh' in jobs.READ_JOBS and 'refresh' not in jobs.LAUNCH_JOBS
 assert jobs.submit(store,'refresh',now=NOW,start=held.append)[0]==202
 held.pop()()
 assert calls==['refresh']
 assert jobs.submit(store,'refresh',now=NOW+timedelta(seconds=119),start=held.append)[0]==409
 monkeypatch.setattr(reads.ReadGateway,'stats',lambda self:{'requests':jobs.REFRESH_CEILING})
 status,payload=jobs.submit(store,'refresh',now=NOW+timedelta(seconds=121),start=held.append)
 assert status==429 and 'budget' in payload['error'] and not held
 monkeypatch.setattr(reads.ReadGateway,'stats',lambda self:{'requests':jobs.REFRESH_CEILING-1})
 assert jobs.submit(store,'refresh',now=NOW+timedelta(seconds=122),start=held.append)[0]==202
 held.pop()()


def test_hard_refresh_imports_no_transaction_path():
 import ast
 source=Path(jobs.__file__).read_text()
 names={n.module for n in ast.walk(ast.parse(source)) if isinstance(n,ast.ImportFrom)}|{a.name for n in ast.walk(ast.parse(source)) if isinstance(n,ast.Import) for a in n.names}
 assert not {m for m in names if m and ('roster_swap' in m or 'waiver_claim' in m or 'autopilot' in m or 'lineup_apply' in m)}
 assert set(jobs.REFRESH_STEPS)<={'radar','simulation'}<=set(jobs.READ_JOBS)


def test_supervised_worker_restarts_with_bounded_backoff_and_safe_crash_record(store,monkeypatch,capsys,caplog):
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW)
 calls=[];waits=[];threads=[]
 class Thread:
  def __init__(self,**kwargs):self.options=kwargs;threads.append(self)
  def start(self):self.options['target']()
 monkeypatch.setattr(jobs.threading,'Thread',Thread)
 message='private ESPN response'
 def worker():
  calls.append(True)
  if len(calls)<=7:raise RuntimeError(message)
 thread=jobs.start_worker('simulation',worker,sleep=waits.append)
 assert thread is threads[0] and thread.options['daemon']
 assert len(calls)==8 and waits==[60,120,240,480,900,900,900]
 saved=store.get_preference('job:simulation')
 assert saved['worker_error']=='RuntimeError'
 assert saved['worker_restart_at']==(NOW+timedelta(seconds=900)).isoformat()
 assert 'simulation' in caplog.text and 'RuntimeError' in caplog.text
 stderr=capsys.readouterr().err
 assert 'worker' in stderr and message not in stderr+caplog.text+json.dumps(saved)
 shown=jobs.report(store,now=NOW,launch=lambda name,now:{'name':name})
 assert next(j for j in shown['jobs'] if j['name']=='simulation')['worker_error']=='RuntimeError'


def test_history_keeps_last_fifty_completed_runs_and_failure_reason(store,monkeypatch):
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW)
 @jobs.tracked('radar')
 def success():return {'ok':True}
 @jobs.tracked('radar')
 def failure():raise ValueError('invalid capture')
 for _ in range(51):success()
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW+timedelta(minutes=1))
 with pytest.raises(ValueError):failure()
 history=store.get_preference('job:radar')['history']
 assert len(history)==50 and history[0]['started']==NOW.isoformat()
 assert history[-1]=={'started':(NOW+timedelta(minutes=1)).isoformat(),
                      'finished':(NOW+timedelta(minutes=1)).isoformat(),
                      'result':'Failed','reason':'ValueError: invalid capture'}
 shown=jobs.report(store,now=NOW,launch=lambda name,now:{'name':name})
 assert next(j for j in shown['jobs'] if j['name']=='radar')['history']==history


def test_finished_run_retries_a_locked_journal_so_it_is_never_left_running(store,monkeypatch):
 # 2026-11-17: a lost "finished" write left trades "running" for hours; watchdog paged, deploy waited.
 import sqlite3
 monkeypatch.setattr(jobs,'utcnow',lambda:NOW)
 monkeypatch.setattr(jobs,'FINISH_RETRY_SECONDS',0)
 real,calls=jobs.SQLiteStore,[]
 def flaky():
  calls.append(1)
  if len(calls) in (2,3):raise sqlite3.OperationalError('database is locked')
  return real()
 monkeypatch.setattr(jobs,'SQLiteStore',flaky)
 @jobs.tracked('trades')
 def capture():return {'as_of':NOW.isoformat()}
 capture()
 saved=store.get_preference('job:trades')
 assert saved['running'] is False and saved['result']=='Done' and len(calls)==4
