import test from 'node:test'
import assert from 'node:assert/strict'
import {addsValue,activityDays,managerRows,availabilityLabel,blunderRows,waiverView,offerRows,countdown,pickupRole,pickupView,guardedWarnings,denyRows,basisLabel} from '../frontend/radar-view.js'
// Clocks read in the viewer's zone; pin one off Pacific so the PT hints show on any machine.
process.env.TZ='America/New_York'

test('Radar falls back to labeled legacy market when either shadow is blocked',()=>{
 const market={candidates:[{gain:10}]},pickup={version:'schedule-swap-v2',candidates:[]}
 for(const block of [{status:'blocked',blocked_reason:'Counter unverified'},{status:'shadow',blocked_reason:'Counter unverified'},{status:'blocked'}]){
  for(const key of ['add_plan','pickup_assessment']){
   const view=pickupView({market,pickup_assessment:pickup,[key]:block})
   assert.equal(view.watch,market);assert.equal(view.shadow,false)
   assert.match(view.blockedReason,/Counter unverified|Planner unavailable/)
   assert.match(view.label,/Legacy market/);assert.match(view.label,/Owner yes/)
  }
 }
 assert.equal(pickupView({market,pickup_assessment:pickup}).watch,pickup)
 assert.match(addsValue({remaining_matchup:7,used_matchup:0,cap:7,counter_basis:'inferred zero: season totals reconcile'}).title,/inferred zero/)
})
const now=Date.parse('2026-10-30T15:00:00Z')
test('adds remaining shows the verified cap or says unverified with the last verified date',()=>{
 assert.deepEqual(addsValue({remaining_matchup:4,cap:7,used_matchup:3,source:'ESPN rate'},'2026-10-30T15:00:00Z'),{value:'4 left',title:'3 of 7 used · ESPN rate'})
 const unverified=addsValue({remaining_matchup:null,cap:null,used_matchup:3,counter_verified:true,last_verified:'2026-10-21T15:15:11+00:00'},'2026-10-30T15:00:00Z')
 assert.equal(unverified.value,'3 used');assert.match(unverified.title,/Cap unverified · last verified 2026-10-21/)
 assert.equal(addsValue({counter_verified:false},'2026-10-30T15:00:00Z').value,'?')
 assert.equal(addsValue(null).value,'?')
})
test('activity timeline skips lineup-only and future rows, groups by Pacific day, newest first',()=>{
 const events=[{id:'a',date:now-3600000,actions:[{kind:'ADD',team_id:1,team:'A',player_id:10,player:'Ten',position:5},{kind:'DROP',team_id:1,team:'A',player_id:11,player:'Eleven',position:1}]},
  {id:'b',date:now-86400000*2,actions:[{kind:'WAIVER ADD',team_id:2,team:'B',player_id:12,player:'Twelve'}]},
  {id:'c',date:now-60000,lineup_only:true,actions:[{kind:'LINEUP',team_id:1}]},
  {id:'d',date:now+3600000*5,actions:[{kind:'ADD',team_id:1,team:'A',player_id:13,player:'Future'}]}]
 const days=activityDays(events,[{id:1,name:'Alpha',manager_first:'Al'}],now)
 assert.equal(days.length,2);assert.equal(days[0].date,'2026-10-30');assert.equal(days[0].rows[0].team.manager_first,'Al')
 assert.deepEqual(days[0].rows[0].adds.map(p=>p.pos),['C']);assert.equal(days[0].rows[0].drops[0].injury,null)
 assert.equal(days[1].rows[0].waiver,true);assert.equal(days[1].rows[0].team.name,'B')
 assert.equal(activityDays(undefined,undefined,now).length,0)
})
test('manager rows flag ours, label style and keep unknown positions explicit',()=>{
 const rows=managerRows({our_team:3,managers:[{id:3,style:'streamer',positions_chased:['C'],positions_known:4},{id:4,style:'holder',positions_chased:[],positions_known:0}]})
 assert.equal(rows[0].ours,true);assert.equal(rows[0].styleLabel,'Streamer');assert.equal(rows[0].chased,'C')
 assert.equal(rows[1].chased,'?');assert.equal(rows[1].styleLabel,'Holder')
})
test('blunder rows block on missing captures and label availability from the clear time',()=>{
 assert.match(blunderRows(null,now).reason,/Waiting/);assert.match(blunderRows({as_of:'x'},now).reason,/not captured/)
 assert.equal(blunderRows({blunders:{blocked_reason:'No droppable unprotected roster slot captured',rows:[]}},now).reason,'No droppable unprotected roster slot captured')
 const view=blunderRows({blunders:{worst:{id:1,name:'Worst'},window_days:7,rows:[{player:{id:2},dropped_at:now-7200000,first_seen:new Date(now-7200000+300000).toISOString(),availability:{state:'waivers',clears_at:'2026-11-01T16:00:00+00:00'},assessment:{blocked_reason:'On waivers'}}]}},now)
 assert.equal(view.reason,null);assert.equal(view.rows[0].since,'2h ago');assert.equal(view.rows[0].delay,5)
 assert.equal(view.rows[0].availabilityLabel.label,'Clears 2d 1h')
 assert.equal(availabilityLabel({state:'free_agent'}).label,'FA now');assert.equal(availabilityLabel({state:'waivers',clears_at:null}).label,'Waivers')
 assert.equal(availabilityLabel({state:'waivers',clears_at:'2026-10-30T14:00:00Z'},now).label,'Cleared')
})
test('waiver clock surfaces priority, next processing and per-player clears without inventing values',()=>{
 const view=waiverView({waivers:{players:[{id:1,clears_at:'2026-11-01T16:00:00+00:00'},{id:2,clears_at:null}],next_process:'2026-11-01T16:00:00+00:00',process_days:['SUNDAY'],process_hour:8,waiver_hours:24,our_priority:null,priority_basis:'Waiver priority not in capture'}},now)
 assert.equal(view.players[0].clearsIn,'2d 1h');assert.equal(view.players[1].clearsIn,null)
 assert.equal(view.nextProcess.value,'2d 1h');assert.match(view.nextProcess.title,/^Sun 11:00 AM \(8:00 AM PT\) · /);assert.equal(view.priority.value,'?')
 assert.match(waiverView({},now).reason,/not captured/);assert.equal(countdown('bad'),null);assert.equal(countdown(new Date(now-1).toISOString(),now),'passed')
})
test('offers drop expired rows, label verdicts and keep missing gains blocked',()=>{
 const rows=offerRows({incoming_offers:[{id:'a',verdict:'accept-worthy',expires_at:now+3600000,private_gain:4,partner_public_gain:-2,our_playoff_before:40,our_playoff_after:42},{id:'b',verdict:'decline',expires_at:now-1},{id:'c',verdict:'counter',expires_at:null}]},now)
 assert.deepEqual(rows.map(o=>o.id),['a','c']);assert.equal(rows[0].verdictLabel,'Accept');assert.equal(rows[0].expiresIn,'1h 0m')
 assert.deepEqual(rows[0].odds,[{lens:'Courtside',before:40,after:42}]);assert.equal(rows[0].oddsForecast,'Season v1');assert.equal(offerRows({incoming_offers:[{id:'d',odds_forecast:{label:'Season v2.1'}}]},now)[0].oddsForecast,'Season v2.1');assert.equal(rows[1].ours,null);assert.equal(rows[1].verdictLabel,'Counter')
})
test('pickup role facts flag only openings and dependence with explicit unavailable fallback',()=>{
 const context={status:'opening',game_date:'2026-11-01',positions:[{position:'PG',rank:2}],
  fetched_at:{depth:'2026-11-01T12:00Z',injuries:'2026-11-01T12:30Z'},
  games:[{date:'2026-11-01',ahead:[{id:1,name:'Stephen Curry',short_name:'S. Curry',status:'out',directly_ahead:true}]}]}
 const role=pickupRole({role_context:context})
 assert.equal(role.label,'#2 PG · S. Curry out');assert.equal(role.flag,'Opening')
 assert.match(role.title,/Evidence only; no projection boost/);assert.match(role.title,/injuries 2026-11-01T12:30Z/)
 const dependent={...context,status:'role_dependent',positions:[{position:'SF',rank:2}],games:[{date:'2026-11-01',ahead:[{id:2,short_name:'Z. Williams',status:'questionable',directly_ahead:true}]}]}
 assert.equal(pickupRole({role_context:dependent}).label,'Role depends on Z. Williams')
 assert.equal(pickupRole({role_context:dependent}).flag,'Role depends')
 assert.equal(pickupRole({role_context:{...context,status:'stable'}}).flag,null)
 assert.equal(pickupRole({role_context:{...context,status:'unknown'}}).flag,null)
 assert.match(pickupRole({}).label,/unavailable/)
})
test('pickup role summary selects the next game and leaves fetched strings as text',()=>{
 const context={status:'role_dependent',game_date:'2026-11-02',positions:[{position:'PG',rank:2}],
  games:[{date:'2026-11-01',ahead:[{id:1,name:'Curry',status:'out',directly_ahead:true}]},
   {date:'2026-11-02',ahead:[{id:1,name:'<script>untrusted</script>',status:'may_return',directly_ahead:true}]}]}
 assert.equal(pickupRole({role_context:context}).label,'Role depends on <script>untrusted</script>')
})

test('Guarded holds warn only at a level and never as a move',()=>{
 const row=(gap,level)=>({player:{id:1,name:'Jared McCain'},value:20,add:{id:2,name:'Free Agent'},add_value:20+gap,gap,level})
 const data={guarded_holds:{consider:10,strong:15,basis:'Basis.',rows:[row(9.99,null),row(10,'consider'),row(15,'strong')]}}
 const out=guardedWarnings(data)
 assert.deepEqual(out.map(w=>[w.text,w.strong]),[['Consider: Free Agent over Jared McCain, +10.0/game',false],['Consider: Free Agent over Jared McCain, +15.0/game',true]])
 assert.deepEqual(guardedWarnings({}),[])
})

test('Moves names the owner denylist and which values the planners ranked on',()=>{
 assert.deepEqual(denyRows({denylist:[{id:3,name:'Zach Edey',reason:'minutes fake',until:'2026-11-09'},{id:4,name:null,reason:'no'}]}).map(r=>[r.text,r.title]),
  [['Zach Edey until 2026-11-09','minutes fake'],['Player #4','no']])
 assert.deepEqual(denyRows({}),[])
 assert.equal(basisLabel({basis:{source:'autopilot',fa_bias:'ok',fa_bias_applied:2.1,minutes_trend:'ok'}}),'Autopilot values · FA −2.1 · minutes ok')
 assert.equal(basisLabel({basis:{source:'espn'}}),'ESPN values · autopilot basis unavailable')
 assert.equal(basisLabel({}),'ESPN values')
 assert.equal(pickupView({pickup_assessment:{version:'schedule-swap-v2.2',candidates:[]}}).shadow,true)
})
