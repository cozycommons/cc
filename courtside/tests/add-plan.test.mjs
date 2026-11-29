import test from 'node:test'
import assert from 'node:assert/strict'
import {streamingTeamLine,streamingOdds,leagueStreaming,rivalSpotsLine,rivalSpotsDays} from '../frontend/streaming-view.js'
import {planView,planSide} from '../frontend/plan-view.js'

test('our habit line reads the expected adds apart from the adds left',()=>{
  const habit={points:5.86,forecast_basis:'trailing habits',future_adds:.5,remaining_gain_per_add:11.714,gain_samples:7,gain_basis:'lineups',cap:6,used:4}
  assert.equal(streamingTeamLine(habit,'Us'),'Us +5.9 · trailing habits ≈0.5 more adds × 11.7 pts (7 samples) · 2 of 6 adds left')
  assert.equal(streamingTeamLine({...habit,points:45.38,forecast_basis:'current plan',planned_adds:2},'Us'),'Us +45.4 · current plan, 2 adds · 2 of 6 adds left')
  assert.equal(streamingTeamLine({points:0,forecast_basis:'trailing habits',future_adds:0,cap:6,used:3},'Them'),'Them 0.0 · trailing habits, no more adds · 3 of 6 adds left')
  assert.match(streamingTeamLine({points:null,future_adds:null},'Them'),/adds left \?$/)
})

test('streaming odds need an estimate; League cards read ours from the top level',()=>{
  assert.deepEqual(streamingOdds({status:'estimate',chance:48}),['48%','52%'])
  assert.equal(streamingOdds({status:'unavailable',chance:null}),null)
  const data={streaming:{chance:48,league:{'6-7':{chance:16}}}}
  assert.equal(leagueStreaming(data,{ours:true,key:'9-3'}).chance,48)
  assert.equal(leagueStreaming(data,{ours:false,key:'6-7'}).chance,16)
  assert.equal(leagueStreaming(data,{ours:false,key:'1-2'}),null)
})

const day=(date,points,starts)=>({date,points,credited_starts:starts})
const radar={date:'2026-11-06',as_of:'2026-11-06T14:20:00Z',fresh_until:'2026-11-06T14:35:00Z',
  available:[{id:2,name:'Mikel Brown Jr.',team:17,projection:24,private_ppg:23.6}],
  add_plan:{matchup_through:'2026-11-08',budget:{cap:6,used:4,remaining:2},label:'PRIVATE SHADOW',
    baseline:{days:[day('2026-11-06',222,8),day('2026-11-07',200.33,7),day('2026-11-08',174.66,6)]},
    plan:{gain:45.38,days:[day('2026-11-06',222,8),day('2026-11-07',221.34,8),day('2026-11-08',199.03,7)],
      steps:[{effective_date:'2026-11-07',add:{id:2,name:'Mikel Brown Jr.',team:17},drop:{id:1,name:"De'Andre Hunter",team:23},gain:21.01},
        {effective_date:'2026-11-08',add:{id:4,name:'Malik Monk',team:23},drop:{id:3,name:'Jared McCain',team:25},gain:24.24}]}}}
const sim={schedule:{'2026-11-06':[23,25],'2026-11-07':[17,25],'2026-11-08':[17,23]}}

test('plan steps count both players games from the swap day and the plan gain per day',()=>{
  const v=planView(radar,sim,Date.parse('2026-11-06T14:30:00Z'))
  assert.equal(v.reason,null);assert.equal(v.stale,false);assert.equal(v.budget.remaining,2)
  const [brown,monk]=v.steps
  assert.equal(brown.addGames,2);assert.equal(brown.dropGames,1)
  assert.deepEqual(brown.days.map(d=>[d.date,d.add,d.drop,d.startsGained,d.pointsGained]),[['2026-11-07',true,false,1,21.01],['2026-11-08',true,true,1,24.37]])
  assert.equal(monk.days.length,1);assert.equal(monk.addGames,1)
  // A day missing from the cached schedule is unknown, never a night off.
  assert.equal(planView(radar,{schedule:{}}).steps[0].addGames,null)
  assert.equal(planView(radar,sim,Date.parse('2026-11-06T15:00:00Z')).stale,true)
  assert.equal(planView({...radar,add_plan:{...radar.add_plan,blocked_reason:'Lock passed'}},sim).reason,'Lock passed')
  assert.equal(planView({date:'2026-11-06'},sim).reason,'Add plan not captured')
})

test('a step side merges the radar card and keeps only takes from the eye test',()=>{
  const recent=[10,20,30,40,50,60].map((fpts,i)=>({date:`2026-11-0${i}`,fpts,minutes:20+i}))
  const eye={recent_fpts:{2:recent},players:{2:{minutes_trend:{minutes:23,espn_minutes:30,points:20,baseline:24},line:{total:220},takes:[{creator:'Small Guy',published_at:'2026-11-05T00:00:00Z',stance:'add',label:'ahead',reason:'starting'}]}}}
  const v=planSide(radar.add_plan.plan.steps[0].add,{radar,simulation:sim,eye})
  assert.equal(v.player.private_ppg,23.6)
  assert.deepEqual(v.last5,{games:5,fpts:40,minutes:23})
  assert.equal(v.takes.length,1);assert.match(v.takes[0],/add \(ahead\)/)
  assert.match(v.trend,/^Minutes trend 23/)
})
test('plan steps count back-to-back second nights per side; unknown days stay unknown',async()=>{
 const {secondNight}=await import('../frontend/plan-view.js')
 const sim={schedule:{'2026-11-06':[1,2],'2026-11-07':[1,2]},back_to_back:{'2026-11-07':[1]}}
 assert.equal(secondNight(sim,1,'2026-11-07'),true);assert.equal(secondNight(sim,2,'2026-11-07'),false);assert.equal(secondNight(sim,1,'2026-11-06'),null)
 const radar={date:'2026-11-06',as_of:'2026-11-06T17:00:00Z',add_plan:{budget:{},baseline:{days:[]},plan:{gain:5,days:[{date:'2026-11-06',credited_starts:8,points:1},{date:'2026-11-07',credited_starts:8,points:1}],
  steps:[{effective_date:'2026-11-06',add:{id:1,name:'A',team:1},drop:{id:2,name:'B',team:2},gain:5}]}}}
 const s=planView(radar,sim,Date.parse('2026-11-06T17:01:00Z')).steps[0]
 assert.equal(s.addB2b,1);assert.equal(s.dropB2b,0);assert.equal(s.days[1].addSecond,true)
})
test('a plan built for another roster shows the replanning line instead of its steps',async()=>{
 const {rosterChanged,REPLANNING}=await import('../frontend/plan-view.js')
 assert.equal(REPLANNING,'Roster changed, replanning')
 assert.equal(rosterChanged([1,2,3],[3,2,1]),false)
 assert.equal(rosterChanged([1,2,3],[1,2,4]),true)
 assert.equal(rosterChanged([1,2,3],[1,2]),true)
 assert.equal(rosterChanged(['1',2],[2,1]),false)
 // Unknown on either side (an old payload, no watcher read yet) is no evidence of a change.
 assert.equal(rosterChanged(undefined,[1]),false)
 assert.equal(rosterChanged([1],null),false)
})

test('rival spots read as one line and one bar per remaining day',()=>{
  const t={name:'Team 7',points:13.7,expected_adds:0.95,cap_left:1,next_turnover:{player:'Egor Demin'},
    days:[{date:'2026-11-13',empty_starts:6,p_first_add:.64,expected_points:3.5},{date:'2026-11-14',empty_starts:7,p_first_add:.23,expected_points:7}]}
  assert.equal(rivalSpotsLine(t),'Team 7 +13.7 · ≈1 of 1 adds left · next out Egor Demin')
  assert.deepEqual(rivalSpotsDays(t).map(d=>d.pct),[50,100])
  assert.match(rivalSpotsLine({name:'X',points:null}),/X \? · adds left \?$/)
})
